// Per-run COST CAP + RUNAWAY protection. Competitive report (wave 1-#2): 63 budget-overrun
// incidents, a single retry loop costing thousands of dollars, sub-agent fan-out bypassing the budget.
// `budget.ts` enforces the ORGANIZATION-scoped (long-term) quota; this file enforces the RUN-scoped (single
// run) cap — the TWO COMPLEMENT each other, neither replaces the other. FULLY OPT-IN: if `limits` is
// not provided (undefined/unset fields), no check runs → existing tests/behavior are preserved AS-IS.
//
// WHERE THE COUNTS LIVE: the store. A model step's answer moves the run's counters and its request's totals
// (`request_totals`, keyed by the request's root run) once, in its own transaction; a windowed call's ending does the
// same (B4 S4). A sub-agent or a network member runs under the request's root, so its spend lands on the same totals:
// the budget reads them (`storeSpend`) and counts nothing itself — no seeding scan, no journal counter, no sub-run list.
// A call's maxToolCalls seat is its own row's (`takeSeat`: `seat_state` and `request_totals.seats`), its maxConcurrency
// slot the store's (`takeSlot`); the loop chain is the run row's `loop_*` columns, moved by a compare-and-set at every
// outcome (design §8). A crash and a resume replay the same rows: what was counted stays counted, once.
//
// TWO DIFFERENT THROW PATHS (BECAUSE OF the AI SDK's tool-execute error-swallowing behavior — see NOTE):
// Model-step limits (maxTokens/maxCostUsd): thrown directly AFTER doGenerate in durable-model.ts —
//    a model-call error TRULY rejects generateText (unlike a tool error, it isn't swallowed).
// Tool-step limits (maxToolCalls/loop): the AI SDK's `executeTools` swallows EVERY error thrown from
//    tool.execute and turns it into a 'tool-error' content part (so the model can self-correct) — that's
//    why, instead of THROWING here, a SENTINEL (the SAME pattern as guard.ts's `__gnl_suspend`) is
// RETURNED: `checkToolGate` returns the block info WITHOUT the tool ever RUNNING (nothing written to
//    the journal); run.ts's composeStopWhen detects this like a suspend and stops the loop, and
//    runDurableInner converts the sentinel into a real error and throws it IMMEDIATELY AFTER generateText
//    returns normally (BEFORE memory/recordRunUsage). Because nothing was written to the journal, a
//    blocked call is re-evaluated FROM SCRATCH on the NEXT attempt once the limit is RAISED (replay
//    regenerates the same toolCallId) — no approval is REQUIRED (DIFFERENT from guard's require-approval).
import { usageAndCostFromModelValue, modelRecordFacts, type RunCostOptions } from './cost.js';
import { effectivePricingTable } from './pricing.js';
import type { JournalReader } from './journal.js';
import type { SemanticDupConfig } from './semantic-dup.js';
import { scopeOf } from './store-scope.js';
import { StorePortMissingError } from './store/errors.js';
import type { LoopChain } from './store/tool-calls/types.js';

/** Per-run runaway protection (opt-in): fields that aren't provided are not enforced. */
export interface RunLimits {
  /**
   * If the cumulative USD cost EXCEEDS (>) this value, the run stops.
   *
   * HONEST BOUND (audit C1): this is checked AFTER a model step is fully journaled — it stops the run
   * BEFORE the NEXT step, it does NOT cap a SINGLE step's spend. One step whose output balloons can land
   * ABOVE this ceiling (and is billed) before the run halts (observed: a $-cap crossed mid-step). It
   * bounds the RUNAWAY (the loop can't keep spending), not the exact total. To bound a single step, pass a
   * provider-side `max_tokens`/`max_completion_tokens` through the model.
   */
  maxCostUsd?: number;
  /**
   * If the cumulative total tokens (input+output+cached) EXCEED (>) this value, the run stops.
   *
   * HONEST BOUND (audit C1): same per-step granularity as `maxCostUsd` — checked AFTER the step is
   * journaled, so a single step can OVERSHOOT this value (observed: a 900 cap stopped at 1521 real
   * tokens). It stops the run before the next step; it is not a hard single-step ceiling.
   */
  maxTokens?: number;
  /** If the count of tool-call ATTEMPTS REACHES (>=) this number, the NEXT call is blocked. Counts every
   *  successful tool call PLUS every FAILED SIDE-EFFECT call (audit C3: a side-effect tool that executed
   *  its effect then threw counts — a failed READ-ONLY tool does not). Denied/suspended/reflected (never
   *  executed) do not count. */
  maxToolCalls?: number;
  /**
   * How many tool calls may EXECUTE at the same time in this request — the agent's own and every
   * sub-agent's under it. A call over the cap waits for a slot (it is not refused) before it claims
   * its record, so a long wait cannot be mistaken for a crash. A delegation takes no slot (its child's
   * calls do): one that did would deadlock a cap of 1 on its own child. Default: no cap.
   */
  maxConcurrency?: number;
  /**
   * Loop detection (opt-in, a separate field — OFF if not provided): if the same tool + same argsHash
   * ran SUCCESSFULLY `maxRepeats` times in a row, the NEXT identical repeat is blocked WITHOUT RUNNING.
   *
   * `onRepeat` (default `'block'` — existing behavior byte-for-byte unchanged):
   * `'block'`: the repeat is stopped via the ToolLoopDetectedError sentinel (the run ends).
   * `'reflect'`: ONE "reconsider" nudge is returned to the model AS THE TOOL RESULT instead (the
   *    call is NOT executed, the run CONTINUES — the model can reuse the previous result or take a
   *    different action). If the model IGNORES the nudge and repeats with IDENTICAL arguments again,
   *    it falls back to the hard block (warn once → then stop; insistence is never auto-trusted for
   *    a side-effecting repeat).
   *
   * HONEST BOUNDS of 'reflect' (why it is still safe to enable):
   * Efficacy is MODEL-dependent: the runtime GUARANTEES the nudge is delivered (journaled,
   *    replay-identical) and that an identical repeat afterwards hard-blocks — it cannot guarantee
   *    the model USES the nudge well. Worst case ≡ 'block' plus one model step; best case the run
   *    recovers instead of dying. The duplicate-execution surface is IDENTICAL to 'block' in both cases.
   * The detector (both modes) only sees CONSECUTIVE identical calls; a run oscillating between
   *    different calls is real work to it. Pair 'reflect' with `maxToolCalls`/`maxCostUsd` so a
   *    nudge→other-call→repeat oscillation stays bounded (defense in depth, not an alternative).
   */
  loopDetection?: { maxRepeats?: number; onRepeat?: 'block' | 'reflect' };
  /**
   * What to do when a SIDE-EFFECT tool (H7 signal —
   * `tool.sideEffect ?? tool.idempotent !== true`, i.e. everything not explicitly marked safe) in
   * DEFAULT 'call' mode is about to EXECUTE AGAIN with arguments identical to an earlier SUCCESSFUL
   * call of the same run. This is the exact window `idempotency: 'args'` closes when the developer
   * remembers to set it — this guard is the runtime's answer for when they FORGET (the journal knows
   * a duplicate is happening; staying silent would be complicity).
   *
   * DEFAULT `'suspend'` since 0.10 (H7 spirit: the safety net must not depend on remembering to opt
   * in): the call waits for a person — the run suspends and the duplicate lands in the approvals flow —
   * and the question names BOTH exits (repeats harmless → `idempotent: true`; must never duplicate →
   * `idempotencyKey` + `idempotencyWindow`). Before 0.10 the default was `'warn'`, which ran it again.
   * `'off'`: no detection (and no marker bookkeeping).
   * `'warn'`: execute + console warning per occurrence (the default before 0.10).
   * `'reflect'`: ONE reconsider nudge to the model (same contract as loopDetection's reflect —
   *    journaled 'reflected' record, replay-identical); an identical repeat after the nudge → block.
   * `'block'`: stop via the DuplicateSideEffectError sentinel (nothing written — same contract
   *    as the loop block: re-evaluated from scratch if the config is relaxed).
   * `'suspend'`: write a suspended record with the standard `__gnl_suspend` shape → the run
   *    suspends and the duplicate lands in the Approvals flow (a HUMAN decides the ambiguous case) —
   *    the default;
   *    an approval for that toolCallId executes it exactly once.
   *
   * HONEST BOUNDS: (1) detection is per-run and builds from LIVE successes (a run started before
   * this feature has no markers for its old successes); (2) SAME-STEP parallel identical duplicates
   * (the documented duplicate-toolCallId pattern) run before either succeeds — `idempotency: 'args'`'s claim/poll ladder is the
   * correct tool there, this guard covers the cross-step window; (3) 'warn' proves nothing was
   * prevented — it is the adoption ramp toward the stricter modes, not the destination.
   *
   * FAZ-3 object form — `{ action, scope, ttlMs }`:
   * `scope: 'thread'` widens the marker to THE CONVERSATION (key `xthr:<threadId>:dup-…`, taintScope
   *    Precedent): "this thread already fired that exact effect YESTERDAY, in another run" is caught,
   *    Which the per-run marker is structurally blind to. Pair it with `action: 'suspend'` for the
   *    Chat story — the ambiguous repeat becomes an approval question carrying `firstToolCallId`, so
   *    The UI can show the FIRST result next to the question (an uninformed approval is not an
   *    Approval). Requires threadId (loud warn + run-scope fallback without one).
   * `ttlMs` (optional) expires the marker: past it, an identical call is NOT treated as a duplicate.
   * EXPIRY IS A READ-SIDE FILTER, NOT DELETION — and the difference matters if you reached for this
   * field as a retention control. An expired record stops being CONSIDERED; it stays in the journal,
   * including the semantic record's canonical sentence, which is built from your identity values.
   * Measured: `ttlMs: 1` left both the dup marker and the semantic record in place. Erasure is
   * `purgeThread` / `purgeResource` / `purgeOrganization`; `sweepThreads` reports what no age-based
   * sweep can reach (`orphanThreadState`).
   *    DEFAULT IS NO TTL — deliberately (heyet İhtilaf F): a false positive costs one extra approval
   *    Question, a false negative fires the effect twice; the marker lives as long as the thread and
   *    Dies with it (`purgeThread` sweeps `xthr:<threadId>:`).
   * Plain-string form ≡ `{ action, scope: 'run' }` — every existing caller byte-for-byte unchanged.
   *
   * FAZ-6 `semantic` bloğu — anlamsal mükerrer-aday kapısı (yalnız `action:'suspend'` +
   * `scope:'thread'` ile geçerli, aksi CONFIG ANINDA throw): geçmiş side-effect işleri embedding
   * benzerliğiyle ADAY olarak bulur, karar her zaman deterministik alan eşitliği + insan onayıdır.
   * Skor tek başına asla suspend tetiklemez; modele hiçbir şey bildirilmez (kalıcı kural); embedder
   * erişilemezse davranış bugünkü davranıştır (fail-open, best-effort). Çift opt-in: bu blok +
   * aracın kendi `semanticIdentity` beyanı — ikisi de yoksa katman hiç çalışmaz. Maliyet: korumalı
   * Çağrı başına ~1 embed (mutlu yolda cache'li), fatura embed closure'ının sahibinindir.
   *
   * FAZ-7 (v2) — kimlik alanları EŞLEŞMEYEN adaylar için iki opsiyonel basamak:
   *
   *   `rules`  Deterministik kural merdiveni (saf veri, opt-in). Rakam DEĞERİ ve yazım
   *            normalizasyonu iki kaydı eşitleyebilir → soru; kapalı-küme ayırıcılar (beden
   *            merdiveni, kısa-kod farkı) adayı düşürür → bugünkü davranış. TAMAMI ALGORİTMA:
   *            bakılacak liste, güncellenecek sözlük YOK — `rules: true` konfigürasyonun tamamıdır.
   *            (Kullanıcı sözlüğü sınıfı vardı; güvenlik tavanı fallthrough değeriyle aynı olduğu
   *            için hiçbir sonucu değiştiremiyordu ve ölçümde katkısı sıfırdı — KALDIRILDI.)
   *            Bedava ve journal'lanabilir. Bkz. semantic-rules.ts.
   *   `judge`  Merdivenin "gri" dediği artık için yargıç closure'ı. KALİFİKASYON SERTİFİKASI
   *            zorunludur (@gnldev/semantic-qualify): ölçümde bir model parafrazların %43'ünü,
   *            başka bir model %100'ünü doğru bildi — sınavsız yargıç kurulu görünen ama olmayan
   *            bir katmandır, o yüzden eksik/zayıf sertifika CONFIG ANINDA throw eder.
   *
   * NEREDE İŞE YARAR (ölçüldü, 144 turluk gerçek konuşma trafiği): iyi bir araç modeli kimliği ZATEN
   * kanonikleştiriyor — "şu televizyondan bir tane daha" → `sku:'TV-42'`, yani önceki çağrıyla birebir
   * aynı; tam-hash katmanı yakalıyor ve semantik basamaklara sıra gelmiyor (o koşumda merdiven hiç
   * eşleşmedi, yargıç 12 çağrıda hiç soru sordurmadı). Bu iki basamak, modelin metni OLDUĞU GİBİ
   * geçirdiği kimlik alanlarında kazanır: bilet konusu, müşteri/şirket adı, serbest açıklama. Kendi
   * `scan.grayCalls` sayacınız sıfıra yakın kalıyorsa cevabınız odur.
   *
   * BEYANDAN ÖNCE ŞEMA: o koşumdaki yanlış alarmların tamamının tek sebebi vardı — farklı depolara
   * verilen iki sipariş aynı göründü, çünkü `createOrder` şemasında depo alanı YOKTU. İşi ayıran
   * bilgi araç çağrısına girmiyorsa hiçbir beyan onu ayıramaz; `semanticIdentity.keys` ikinci sorudur,
   * birincisi aracın girdi şemasının farkı taşıyıp taşımadığıdır.
   *
   * Yargıç da skor gibi KARAR VERMEZ: 'same' cevabı yalnız insana soru sordurur, 'different' ve her
   * başarısızlık (timeout/bütçe/parse) bugünkü davranıştır ve journal'a yazılır — sessiz dal yoktur.
   * MALİYET SÖZLEŞMESİ: yargıç YALNIZ gri bantta çağrılır ve run başına `maxCallsPerRun` (varsayılan
   * 10) slotla sınırlıdır — ÖLÇÜLDÜ: gerçek konuşma trafiğinde korumalı çağrı başına 0.10 yargıç
   * çağrısı (126 araç turunda 12 çağrı), yani varsayılan bir bütçe değil patolojik thread'e karşı
   * emniyet supabıdır. Açmadan önce kendi üst sınırınızı telemetriniz verir: Studio /semantic-guard'ın
   * `scan.grayCalls` alanı — gri artık üreten ÇAĞRI sayısı (aday sayısı değil: bir çağrıda birden çok
   * aday olabilir ama yargıç çağrı başına en fazla bir kez konuşur, o yüzden birim çağrıdır ve alan
   * yargıç açık/kapalı fark etmeksizin aynı şeyi sayar). İki tuzak: `droppedIdentity` ikinci
   * bir teklif DEĞİLDİR (aynı adayları öbür yandan sayar, toplanırsa çift sayım olur) ve `rules`
   * açılınca ANLAMI kayar (ayırıcı düşüşleri `droppedByRule`'a geçer), yani yükseltme öncesi/sonrası
   * taban çizgileri kıyaslanamaz.
   */
  sideEffectDuplicates?:
    | 'off' | 'warn' | 'reflect' | 'block' | 'suspend'
    | { action: 'off' | 'warn' | 'reflect' | 'block' | 'suspend' | 'skip'; scope?: 'run' | 'thread'; ttlMs?: number; semantic?: SemanticDupConfig }
    /**
     * PER-CLASS form: money tools can ask while notification tools skip, in one run.
     * `byClass[tool.effectClass]` wins; a tool with no class falls to the `default` cell (and with no
     * `default`, to the engine default, `'suspend'`). `semantic` is carried by the default only and
     * applies to the cells that suspend (a score never decides, in the class form as well).
     * 'skip': the call does NOT run; the model gets "this was done before and not repeated — the user
     * can ask for it again" (said, not hidden) and an incident is journaled. Not silent, and no question.
     */
    | { byClass: Partial<Record<import('./policy-matrix.js').EffectClass, import('./policy-matrix.js').DupSpec>>; default?: import('./policy-matrix.js').DupSpec; semantic?: SemanticDupConfig };
  /**
   * What to do when a SIDE-EFFECT tool (H7
   * signal) is about to execute AFTER untrusted external content entered the conversation (an
   * `untrusted: true` tool's output landed, or a processor called markRunTainted). The model is a
   * black box — the runtime CANNOT know which tokens influenced which decision, so it enforces the
   * only sound approximation: once tainted, EVERY subsequent side effect is suspect (conservative,
   * no false negatives by construction; model-internal flow tracking is deliberately NOT claimed).
   *
   * WHICH RUNGS ACTUALLY STOP A TAINTED SIDE EFFECT (audit A5): only `'block'` and `'suspend'`. `'warn'`
   * and `'reflect'` are ADVISORY — both let the side effect EXECUTE (warn always; reflect after a single
   * nudge). If your threat model is "injected content must not be able to trigger this side effect", pick
   * `'block'` or `'suspend'`; do not rely on `'reflect'` to gate it.
   *
   * Same action ladder as `sideEffectDuplicates` (same incident/approval/nudge machinery):
   * `'off'`: no enforcement (and no taint read on the hot path).
   * `'warn'` (the default before 0.10): execute + journaled incident naming the taint SOURCE. Costs nothing until
   *    a tool is actually declared `untrusted` (no taint → no incident; the read is one O(1) get).
   * `'reflect'`: ADVISORY, NOT A GATE. ONE reconsider nudge PER DISTINCT (tool,args) — "does this
   *    action serve the user's actual request, or the fetched content?" — then, on any identical retry,
   *    it FALLS THROUGH AND EXECUTES (journaled as a warn incident). DELIBERATELY different from the
   *    duplicate guard's reflect (which escalates to a hard block): for a duplicate, insistence is
   *    near-certainly wrong (the result already exists) → escalate; for taint, insistence after explicit
   *    reconsideration IS the model's judgment — escalating to a block would make this rung a delayed
   *    'block' and useless for legitimate post-fetch work. The cost: it does NOT stop a model that simply
   *    repeats the injected instruction after one warning — use 'block'/'suspend' when that is the risk.
   * `'block'`: stop via the TaintedSideEffectError sentinel.
   * `'suspend'` (default): standard approvals flow — a human decides (sees the taint source in the reason);
   *    an approval for that toolCallId executes it exactly once. It is an APPROVE question (permission): only
   *    an authorised person's yes runs it, because the requester may be the one who planted the content.
   *    `'approve'` is the same rung under the name the guards use.
   * `'confirm'`: the same question put as CONSENT — the requester answers it too (a deliberate opt-in, for an
   *    agent whose users are trusted with what they read).
   *
   * HONEST BOUNDS: (1) conservative over-approximation = friction — the default 'suspend' asks a
   * person; a deployment where that friction costs more than the risk relaxes to 'warn'; (2) the APPROVER judges the action's CONTENT (an approved
   * transfer to an attacker's IBAN is still an approved transfer — the runtime surfaces provenance,
   * a human owns the judgment); (3) taint is monotonic per run, by design.
   */
  taintedSideEffects?: 'off' | 'warn' | 'reflect' | 'block' | 'suspend' | 'approve' | 'confirm';
  /**
   * (opt-in, DEFAULT `'run'`): how far a taint mark REACHES. `'run'` (or unset) is exactly
   * today's behavior — taint lives and dies with the runId. `'thread'` additionally propagates it
   * across runs that share a `threadId` (the multi-turn memory shape): when an untrusted tool taints
   * a run that HAS a threadId, a thread-scoped key (`thread:<threadId>:taint`, first-wins) is claimed
   * too, and every LATER run on that thread inherits the taint at run start (source `'inherited'`,
   * original provenance carried) BEFORE any tool executes — so `taintedSideEffects` gates turn-2's
   * side effects even though turn-1's injection arrived via memory recall with a fresh runId.
   *
   * WHY OPT-IN: thread taint is MONOTONIC AND UNBOUNDED — one untrusted fetch marks the thread for
   * every future turn (there is no expiry in this phase), which is the sound-but-maximal reading of
   * "recalled content may carry the injection". For long-lived assistant threads that is real
   * friction; for high-risk pipelines (payments, infra) it is the correct default. Pair with
   * `'suspend'` so a human clears the flagged turns.
   *
   * HONEST BOUNDS: (1) requires a `threadId` on the runs — no threadId, nothing to propagate;
   * (2) a processor calling `markRunTainted` directly (3-arg form) marks only the RUN — pass
   * `{ threadId }` as the 4th argument to reach the thread; (3) by DEFAULT the thread mark is
   * persistent even after the tainted messages were pruned/summarized out of recall — the opt-in
   * `taintLifetime: 'content-window'` (taint phase 3, below) models exactly that content-lifetime
   * nuance and lets the taint expire once the poisoned content leaves everything the model sees.
   */
  taintScope?: 'run' | 'thread';
  /**
   * TAINT PHASE 3 (opt-in, DEFAULT `'persistent'`): how LONG a THREAD taint keeps gating. Only
   * meaningful together with `taintScope: 'thread'` — with any other scope this option is a NO-OP
   * (there is no thread carry to expire; the per-run mark always lives and dies with its run).
   *
   * `'persistent'` (or unset) is exactly the phase-1 behavior: the thread mark is monotonic and
   * never expires. `'content-window'` refines it with the content-lifetime insight: the injection
   * danger only exists while the poisoned content is still VISIBLE to the model. Memory is a sliding
   * window (`recentN`) — once the tainting messages have scrolled out of what `getMessages`/
   * `loadContext` returns AND are not recalled back AND are not hiding in working memory, the taint
   * can safely expire. Mechanics: messages appended by a DIRECTLY-tainted run (source 'tool'/
   * 'processor' — not 'inherited') are content-hashed into a thread provenance record
   * (`thread:<id>:taintProv`, taint.ts); at every later run start the inherit step checks whether any
   * provenance hash is present in the messages ACTUALLY loaded for THIS run (recent + recalled — so
   * semantic recall re-surfacing an old poisoned message REVIVES the taint) or whether working memory
   * is non-empty. Absent everywhere → the thread taint is treated as EXPIRED for this run (the thread
   * key itself is kept LATENT, not cleared — a later recall can still revive it).
   *
   * HONEST BOUNDS (all fail toward OVER-gating, never early expiry, except (4)):
   *  (1) WORKING MEMORY is checked conservatively — ANY non-empty WM keeps the taint (we cannot tell
   *      whether the poison was summarized into it). Resource-scoped WM (`@gnldev/memory` `scope:
   *      'resource'`) is read via `getWorkingMemory(threadId)` and may be missed — pair OM/resource-WM
   *      setups with `'persistent'` if that matters to you.
   *  (2) memory-SYNTHESIZED content: any system-role message in the loaded window (the OM
   *      observations shape) keeps the taint — summaries cannot be hash-attributed.
   *  (3) no provenance record (the tainting run had no memory attached, or pre-phase-3 taint) →
   *      never expires (persistent fallback).
   *  (4) TRANSITIVE ECHOES are NOT tracked: messages of runs that only INHERITED taint are not
   *      stamped (stamping them would re-extend the window every turn and the taint could never
   *      expire). If the model copied the injected instruction into its own reply during a tainted
   *      turn, that echo expires with the window like any other message — the deliberate trade that
   *      makes expiry possible at all.
   *  (5) provenance matching requires the Memory implementation to return appended messages
   *      structurally unchanged (JSON round-trip is fine; a transforming adapter or a history-
   *      rewriting input processor breaks the match — combine those with `'persistent'`).
   */
  taintLifetime?: 'persistent' | 'content-window';
  /**
   * C4 (opt-in escape hatch, DEFAULT false/undefined): maxCostUsd/maxTokens/maxToolCalls/loopDetection
   * can ONLY be enforced on a journal that implements `readRun` (all first-party adapters do; a
   * hand-written `Journal` with only get/put/putIfAbsent does NOT). When such a journal is used with
   * limits configured, the DEFAULT is to fail OPEN with a LOUD one-time `console.warn` naming exactly
   * which protections are silently disabled. Set `strict: true` to instead THROW at the enforcement
   * point — turning a silent non-enforcement into a hard, visible failure. Does NOT change behavior on
   * journals that already have `readRun` (limits enforce normally regardless of this flag).
   */
  strict?: boolean;
}

/** `maxSteps` is the step bound (an agent's `maxSteps`, `runDurable({ maxSteps })`, or the default), not a field of `RunLimits`. */
export type RunLimitKind = 'maxCostUsd' | 'maxTokens' | 'maxToolCalls' | 'maxSteps';

/**
 * The per-run cost/quota cap was exceeded. At the moment it's thrown, the journal is ALWAYS consistent
 * (the step/tool call that caused the breach is FULLY written — NO half-step, or for tool-step limits
 * NOTHING was written at all); only the CONTINUATION of the run stops. If `limits` is raised and the
 * SAME runId is resumed, it continues from where it left off.
 */
export class RunLimitExceededError extends Error {
  constructor(
    message: string,
    public readonly detail: { kind: RunLimitKind; value: number; limit: number },
  ) {
    super(message);
    this.name = 'RunLimitExceededError';
  }
}

/**
 * The same tool + same argsHash ran SUCCESSFULLY `maxRepeats` times in a row — a loop was detected.
 * The count is derived from the SUCCESSFUL tool records in the journal (replay-safe); this is thrown
 * WITHOUT WRITING ANYTHING to the journal (the tool never RAN) → the journal always stays consistent.
 */
export class ToolLoopDetectedError extends Error {
  constructor(
    message: string,
    public readonly detail: { toolName: string; argsHash: string; repeats: number; maxRepeats: number },
  ) {
    super(message);
    this.name = 'ToolLoopDetectedError';
  }
}

/**
 * A side-effect tool was about to EXECUTE AGAIN with arguments identical to an earlier
 * successful call of the same run, and the policy stopped it. Thrown via the same sentinel path as
 * ToolLoopDetectedError (nothing written for the blocked call → journal stays consistent; relaxing
 * the policy and resuming re-evaluates from scratch).
 */
export class DuplicateSideEffectError extends Error {
  constructor(
    message: string,
    public readonly detail: { toolName: string; argsHash: string; firstToolCallId: string; toolCallId: string },
  ) {
    super(message);
    this.name = 'DuplicateSideEffectError';
  }
}

/**
 * A
 * side-effect tool was about to execute after untrusted content entered the conversation, and the
 * policy stopped it. Same sentinel path/consistency contract as DuplicateSideEffectError.
 */
export class TaintedSideEffectError extends Error {
  constructor(
    message: string,
    public readonly detail: { toolName: string; toolCallId: string; taintSource: { toolCallId: string; toolName: string } },
  ) {
    super(message);
    this.name = 'TaintedSideEffectError';
  }
}

/** The store's loop chain of a run (the run row's `loop_*` columns), read with no write; the empty chain for a run the store does not hold. */
async function readLoopChain(journal: unknown, runId: string): Promise<LoopChain> {
  const s = await scopeOf(journal, 'checkToolGate');
  return (await s.store.toolCalls.readLoopChain({ ...s.at, runId })) ?? { lastTool: null, lastArgsHash: null, repeats: 0, reflected: false };
}

/**
 * A model step whose provider reported NO token usage (no `usage` at all, or one whose counts are all
 * empty — what an upstream that omits it hands over). Such a step adds 0 tokens and $0 whatever it
 * really cost, so `maxTokens` and `maxCostUsd` read green precisely when they are doing nothing — and
 * a price table does not change that (it multiplies the tokens that were never reported).
 */
function usageReported(u: { totalTokens: number; inputTokens: number; outputTokens: number } | undefined): boolean {
  return !!u && (u.totalTokens > 0 || u.inputTokens > 0 || u.outputTokens > 0);
}
function noteNoUsage(value: unknown, u: { totalTokens: number; inputTokens: number; outputTokens: number; modelId: string } | undefined, noUsage?: Set<string>): void {
  if (!noUsage) return;
  if (usageReported(u)) return;
  const f = modelRecordFacts(value);
  noUsage.add(u?.modelId ?? f.modelId ?? f.configuredModelId ?? 'unknown');
}

/**
 * The spend the store counted for the request (`request_totals`, every run of the request, moved by each model step's
 * answer), else the run's own counters when the store keeps no total for that request. Zero for a journal with no port.
 */
async function storeSpend(journal: unknown, runId: string, requestRunId: string): Promise<{ totalTokens: number; costUsd: number }> {
  let s;
  // A CONTRACT, not a swallow (lead ruling, PL75d exception): a port-less journal keeps no store spend to add (its own counters still count). Other failures throw.
  try { s = await scopeOf(journal, 'enforceStepLimits'); } catch (e) { if (e instanceof StorePortMissingError) return { totalTokens: 0, costUsd: 0 }; throw e; }
  const c = await s.store.toolCalls.readCounters({ ...s.at, runId, requestRootId: requestRunId });
  const from = c.request ?? c.run;
  return from ? { totalTokens: from.totalTokens, costUsd: Number(from.costUsd) } : { totalTokens: 0, costUsd: 0 };
}

/**
 * Called AFTER a model step is SUCCESSFULLY journaled (durable-model.ts, both on a fresh call and on a
 * REPLAY hit — checking on replay too guarantees that when the SAME runId is called repeatedly WITHOUT
 * the limit CHANGING, it re-throws IMMEDIATELY at the SAME point, never leaking extra progress):
 * computes cumulative usage (own + sub-agents) via O(1)/targeted reads; throws IF `limits.maxTokens`/
 * `maxCostUsd` is exceeded. Since the step is ALREADY written to the journal, throwing here does NOT
 * corrupt the journal.
 */
/**
 * C4: limits are configured but the store cannot enforce them (no `readRun`). Returns the list of
 * configured protections that are therefore disabled — empty if nothing enforceable is configured.
 */
function unenforceableProtections(limits: RunLimits): string[] {
  const p: string[] = [];
  if (limits.maxCostUsd != null) p.push('maxCostUsd');
  if (limits.maxTokens != null) p.push('maxTokens');
  if (limits.maxToolCalls != null) p.push('maxToolCalls');
  if (limits.loopDetection?.maxRepeats != null && limits.loopDetection.maxRepeats > 0) p.push('loopDetection');
  return p;
}

// C4: warn ONCE per store (same pattern as journal.ts's claimFallbackWarned) — a fail-open on a
// readRun-less journal must be LOUD but not spam every step/tool call.
const limitsFailOpenWarned = new WeakSet<object>();
/** Once per store, like the warnings above: a run makes many steps and each would repeat the line. */
const usageMissingWarned = new WeakSet<object>();

/**
 * C4 enforcement-point guard: called where a limit CANNOT be enforced because the journal lacks
 * `readRun`. If nothing enforceable is configured → no-op (return false, caller fails open as before).
 * Otherwise: `strict: true` → THROW (a configured protection that cannot fire is a hard error); default
 * → a LOUD one-time `console.warn` naming exactly which protections are disabled, then return true so
 * the caller fails open (unchanged behavior).
 */
function reportUnenforceableLimits(store: object, limits: RunLimits): void {
  const disabled = unenforceableProtections(limits);
  if (disabled.length === 0) return; // nothing this reader would enforce is configured
  if (limits.strict) {
    throw new Error(
      `@gnldev/durable: run limits (${disabled.join(', ')}) are configured with \`strict: true\`, but this ` +
        'journal does not implement `readRun` — they CANNOT be enforced. Use a journal that implements ' +
        '`readRun` (all first-party adapters do), or remove `strict` to fail open with a warning instead.',
    );
  }
  if (!limitsFailOpenWarned.has(store)) {
    limitsFailOpenWarned.add(store);
    console.warn(
      `@gnldev/durable: run limits (${disabled.join(', ')}) are configured but this journal does not implement ` +
        '`readRun` — these protections are SILENTLY NOT ENFORCED (the run is NOT capped). Use a journal that ' +
        'implements `readRun` (all first-party adapters do), or set `limits.strict: true` to fail loudly instead.',
    );
  }
}

export async function enforceStepLimits(
  reader: JournalReader,
  runId: string,
  limits: RunLimits | undefined,
  opts: RunCostOptions = {},
  // The request the run belongs to (run-identity.ts requestOf): its budget is measured there.
  requestRunId: string = runId,
  // 'after' a step: the budget is exceeded when spend went PAST it. 'before' a new step: when nothing is
  // left (spend REACHED it) — the next step can only go past. Checked only after, a parent and its
  // sub-agents each spent one more step on a budget a sibling had already used up (measured: 90 tokens
  // on a 60-token budget through sub-agents, 75 directly).
  when: 'after' | 'before' = 'after',
  // The model step this attempt has just recorded on the store (durable-model.ts): its spend is the store's counters'
  // (moved in the answer's own transaction), its usage and price are read here for the warnings below.
  stepRecord?: unknown,
): Promise<void> {
  if (!limits || (limits.maxCostUsd == null && limits.maxTokens == null)) return;
  if (typeof reader.readRun !== 'function') { reportUnenforceableLimits(reader, limits); return; } // fail-open (or throw under strict)
  const store = reader as object;

  // Resolve the price table ONCE, here, and thread it down — the ceiling is the one place a stale or
  // missing price does real damage, and it was the one place that could not be corrected without a
  // release. The unpriced-model warning below already tells operators to "supply prices via the
  // `pricing` option or the journal's __pricing__ document"; the second half of that sentence was not
  // true, because nothing read the document. Resolved once per enforcement rather than per step: this
  // runs on every model step, and the document is a single point-read.
  if (!opts.pricing) opts = { ...opts, pricing: await effectivePricingTable(reader as never) };

  const unpriced = new Set<string>();
  const noUsage = new Set<string>();
  if (stepRecord !== undefined) {
    const u = usageAndCostFromModelValue(stepRecord, opts);
    if (u && !u.priced && usageReported(u)) unpriced.add(u.modelId);
    noteNoUsage(stepRecord, u, noUsage);
  }

  // The spend is the store's: a model step's answer moved the run's counters and its request's totals, once, in its
  // own transaction (a windowed call's ending too, B4 S4).
  const { totalTokens, costUsd } = await storeSpend(reader, runId, requestRunId);

  if (limits.maxTokens != null && (when === 'before' ? totalTokens >= limits.maxTokens : totalTokens > limits.maxTokens)) {
    throw new RunLimitExceededError(
      `@gnldev/durable: run '${runId}' exceeded the maxTokens limit (${limits.maxTokens}) with ${totalTokens} tokens`,
      { kind: 'maxTokens', value: totalTokens, limit: limits.maxTokens },
    );
  }
  // A $ ceiling over a run whose model has no price is not a ceiling. costUsd is 0 for those steps
  // because nothing could price them, so `costUsd > maxCostUsd` stays false no matter how much the
  // run actually spends -- the guard reads as green precisely when it is doing nothing. Same shape
  // as the readRun-less case above, so it takes the same route: loud under `strict`, warn otherwise.
  // The other way a ceiling does nothing, and the one a price table cannot fix: the provider never said
  // how much a step used. Measured on NVIDIA (`usage` empty on the response): neither ceiling can fire.
  if (noUsage.size > 0) {
    const which = [limits.maxTokens != null ? 'maxTokens' : '', limits.maxCostUsd != null ? 'maxCostUsd' : ''].filter(Boolean).join(' and ');
    const names = [...noUsage].join(', ');
    if (limits.strict) {
      throw new Error(
        `@gnldev/durable: run '${runId}' sets ${which}, but ${names} reported no token usage — ` +
          'there is nothing to count, so the ceiling CANNOT be enforced (adding a price does not help). ' +
          'Use a provider/setting that returns usage (for a streamed OpenAI-compatible endpoint: ' +
          '`createOpenAICompatible({ includeUsage: true })`), or remove `strict` to fail open with a warning.',
      );
    }
    if (!usageMissingWarned.has(store)) {
      usageMissingWarned.add(store);
      console.warn(
        `@gnldev/durable: ${which} is set but ${names} reported no token usage — there is nothing to ` +
          'count, so the ceiling is NOT capping this run (a pricing entry would not change that: the ' +
          'provider must report usage; for a streamed OpenAI-compatible endpoint, ' +
          '`createOpenAICompatible({ includeUsage: true })`). Set `limits.strict: true` to fail loudly instead.',
      );
    }
  }
  if (limits.maxCostUsd != null && unpriced.size > 0) {
    const names = [...unpriced].join(', ');
    if (limits.strict) {
      throw new Error(
        `@gnldev/durable: run '${runId}' sets maxCostUsd, but no pricing entry exists for ${names} — ` +
          'those steps count as $0, so the ceiling CANNOT be enforced. Supply prices via the `pricing` ' +
          'option or the store\'s pricing document (`gnl pricing set`, Studio\'s Pricing page), or remove `strict` to fail open with a warning.',
      );
    }
    if (!limitsFailOpenWarned.has(store)) {
      limitsFailOpenWarned.add(store);
      console.warn(
        `@gnldev/durable: maxCostUsd is set but ${names} has no pricing entry — those steps are counted ` +
          'as $0, so the ceiling is NOT capping this run. Supply prices via the `pricing` option or the ' +
          'store\'s pricing document (`gnl pricing set`, Studio\'s Pricing page), or set `limits.strict: true` to fail loudly instead.',
      );
    }
  }
  if (limits.maxCostUsd != null && (when === 'before' ? costUsd >= limits.maxCostUsd : costUsd > limits.maxCostUsd)) {
    throw new RunLimitExceededError(
      `@gnldev/durable: run '${runId}' exceeded the maxCostUsd limit ($${limits.maxCostUsd}) at $${costUsd.toFixed(4)}`,
      { kind: 'maxCostUsd', value: costUsd, limit: limits.maxCostUsd },
    );
  }
}

/** `checkToolGate`'s decision — durable-tool.ts wraps 'loop'/'maxToolCalls' in the stop sentinel and
 * RETURNS it (doesn't throw); 'reflect' is NOT a stop: durable-tool.ts journals a 'reflected' terminal
 *  record and returns the nudge to the model as the tool result (the run continues). */
export interface ToolGateBreach {
  kind: 'loop' | 'maxToolCalls' | 'reflect';
  message: string;
  detail: Record<string, unknown>;
}

/**
 * Called BEFORE a tool call TRULY RUNS (durable-tool.ts, BEFORE the atomic claim). Combines loop
 * detection AND maxToolCalls in ONE place (both mean "this call must not run at all"): NOTHING is
 * WRITTEN to the journal → a blocked call is re-evaluated FROM SCRATCH on the NEXT attempt (if the
 * limit is raised/on replay) (deterministic, approval NOT REQUIRED).
 *
 * Because it's PROSPECTIVE (before execute), it cannot know this call's OWN outcome — it only READS the
 * state; the state UPDATE (succeeded counter/loop chain/fan-out candidates) is done via
 * `recordToolOutcome` at the moment durable-tool.ts writes the tool's OUTCOME (see the file-top description).
 *
 * Loop: IF the chain's rolling counter MATCHES the queried `toolName`+`hash`, `consecutiveRepeats` is
 *   used (otherwise 0) — MATHEMATICALLY IDENTICAL to counting consecutive successes backward from the
 * END of the run's SUCCESSFUL calls (the store's rule `nextChain`). Blocked if the prior
 *   consecutive repeat count REACHED (>=) `maxRepeats`.
 * maxToolCalls: blocked if the total tool-call ATTEMPTS (own + sub-agents/fan-out) REACHED (>=)
 *   `maxToolCalls` — attempts = successful calls + FAILED SIDE-EFFECT calls (audit C3), NOT failed
 *   read-only ones (the new call's total would exceed it).
 */
export async function checkToolGate(
  reader: JournalReader,
  runId: string,
  toolName: string,
  hash: string,
  limits: RunLimits | undefined,
  // The request the run belongs to (run-identity.ts requestOf): a sub-agent's limits are the REQUEST's,
  // measured at its root — the parent's calls, every sibling's and this run's — as for the agent run directly.
  requestRunId: string = runId,
): Promise<ToolGateBreach | undefined> {
  if (!limits) return undefined;
  if (typeof reader.readRun !== 'function') { reportUnenforceableLimits(reader, limits); return undefined; } // fail-open (or throw under strict)

  const maxRepeats = limits.loopDetection?.maxRepeats;
  const needsState = (maxRepeats != null && maxRepeats > 0) || limits.maxToolCalls != null;
  if (!needsState) return undefined; // if only maxTokens/maxCostUsd are set, the tool-gate does NOTHING at all (SAME as old behavior)


  if (maxRepeats != null && maxRepeats > 0) {
    // The store's loop chain, read with no write (the run row's `loop_*` columns).
    const chain = await readLoopChain(reader, runId);
    const priorRepeats = chain.lastTool === toolName && chain.lastArgsHash === hash ? chain.repeats : 0;
    if (priorRepeats >= maxRepeats) {
      // At the threshold the model first gets ONE
      // "reconsider" nudge (kind 'reflect' — the run continues); ONLY an identical repeat AFTER the nudge
      // (chain.reflected — set via recordToolOutcome) falls through to the hard block.
      // Note the reflected flag only matters while the chain MATCHES this tool+hash — a different call
      // resets the whole chain (flag included) in the store's rule (`nextChain`).
      if (limits.loopDetection?.onRepeat === 'reflect' && !chain.reflected) {
        // MODEL-FACING text (enters the conversation as a nudge → goes to the provider): deliberately
        // NEUTRAL — no framework name/branding (user traffic shouldn't fingerprint the underlying stack).
        // Operator-facing messages (console/incident/error) can stay branded.
        return {
          kind: 'reflect',
          message:
            `'${toolName}' already ran ${priorRepeats} times in a row with identical arguments — ` +
            `this call was NOT executed; reconsider before repeating it`,
          detail: { toolName, argsHash: hash, repeats: priorRepeats, maxRepeats },
        };
      }
      const ignoredNudge = chain.reflected === true;
      return {
        kind: 'loop',
        message:
          `@gnldev/durable: '${toolName}' ran ${priorRepeats} times in a row with the same arguments ` +
          `(maxRepeats=${maxRepeats})${ignoredNudge ? ' and repeated identically even after a reconsider nudge' : ''} ` +
          `— loop detected, this call was NOT EXECUTED`,
        detail: { toolName, argsHash: hash, repeats: priorRepeats, maxRepeats, ...(ignoredNudge ? { reflected: true } : {}) },
      };
    }
  }

  if (limits.maxToolCalls != null) {
    // Every call is counted on the store's `request_totals` (a call-mode row's ending, a window row's ending, B4 S2, S4),
    // the same place its seat is held: one count, one ceiling, whichever modes a request mixes.
    const s = await scopeOf(reader, 'checkToolGate');
    const succeededToolCalls = (await s.store.toolCalls.readCounters({ ...s.at, runId, requestRootId: requestRunId })).request?.succeededToolCalls ?? 0;
    if (succeededToolCalls >= limits.maxToolCalls) {
      return {
        kind: 'maxToolCalls',
        message:
          `@gnldev/durable: run '${runId}' reached the maxToolCalls limit (${limits.maxToolCalls}) ` +
          `(${succeededToolCalls}) — the new tool call was NOT EXECUTED`,
        detail: { kind: 'maxToolCalls', value: succeededToolCalls, limit: limits.maxToolCalls },
      };
    }
  }
  return undefined;
}
