// HERMES v1 — onay-kapılı öneri/öğrenme katmanı (suggestions).
//
// WHAT THIS IS: after a run completes, a learning pass MAY propose a `memory-lesson` — a short,
// generalizable rule plus the MANDATORY mechanism sentence ("why it works"). A proposal is never
// applied by itself: it sits as a `suggestions` row until a human approves it, and only then becomes a
// lesson (`person_records`/`ext_records` namespace `lesson`) that future runs inject into the system prompt. Hermes-Agent's loop, with the
// autonomy removed and the approval gate made structural.
//
// THE TWO SWITCHES (binding design decision): `generate` (may the system PROPOSE?) and `apply`
// (may APPROVED lessons be injected?) are independent. Approved lessons OUTLIVE the switches —
// turning `apply` off stops injection but deletes nothing.
//
// EVIDENCE DISCIPLINE (binding, from the "5 veri izledi — yanıltır mı?" round):
//   1. Evidence DIVERSITY at birth: repeats from the same user/thread/day count as ONE effective
//      evidence. The approval surface sees both raw and effective counts plus a same-source warning.
//   2. UNDER-INFLUENCE stamping: a run that had lesson L injected cannot contribute evidence to the
//      suggestion L came from — the rule must not cite its own shadow. Such entries are stored but
//      stamped `tainted` and excluded from every effective count, including promotion.
//
// PROMOTION (optional, pluggable-by-config): the org-promotion code path exists ONLY when the
// `promotion` block is present — no block, no cross-user leak, structurally. v1 ships the single
// named strategy 'on-approval' (one cheap scan at each personal-lesson approval); 'batch'/'both'
// are reserved and REFUSED at config time. Threshold: N = max(minUsers, ceil(activeUsers·ratio)).
// An org suggestion is itself just a suggestion row — it too waits for a human (triple opt-in).
//
// DETERMINISM CONTRACT with the run engine: the injected lesson block is FROZEN per runId in
// `run_details.lessons` (first-wins — even when EMPTY). A retry of the same runId always
// composes the same system prompt, so strictInput's raw-input fingerprint cannot be broken by a
// lesson approved between attempt and retry. purgeRun sweeps the provenance with the run.
//
// Best-effort applies to the LEARNING pass: a model/store hiccup there loses one proposal, never
// a run. Generation is memoized AT-MOST-ONCE per runId (claim BEFORE the model call — a crash may
// lose a proposal; it can never double-propose noise). INJECTION is deliberately the opposite —
// fail-CLOSED: prepareInjection throwing aborts the run BEFORE anything is journaled (a safe,
// retryable refusal), because the alternative — silently injecting an empty block when the freeze
// could not be read or written — would poison the runId's fingerprint contract on retry.
import { generateText } from 'ai';
import { randomUUID } from 'node:crypto';
import { resolveModel } from './model-router.js';
import { argsHash } from './hash.js';
import { cosine, decodeVec, embedCached } from './semantic-dup.js';
import type { Journal } from './journal.js';
import type { ModelInput } from './types.js';
import { refuseSuggestionsNames } from './option-names.js';
import { scopeOf } from './store-scope.js';
import { portOfGiven } from './store/link.js';
import { StorePortMissingError } from './store/errors.js';
import type { SuggestionMemo } from './store/system/types.js';

export interface SuggestionsConfig {
  /** May the system PROPOSE lessons after completed runs? Requires `model`. */
  generate: boolean;
  /** May APPROVED lessons be injected into future runs' system prompts? */
  apply: boolean;
  /** The learning-pass model ('provider/model' spec or an AI SDK model object). REQUIRED when `generate`. */
  model?: ModelInput;
  /** SAME signature as the semantic layer's embed — one closure can serve both. Optional: without it,
   *  similar-lesson merge and promotion clustering fall back to exact normalized-text equality. */
  embed?: (texts: string[]) => Promise<number[][]>;
  /** REQUIRED with `embed` — vectors from different models are never compared (semantic-layer rule). */
  embedModelId?: string;
  /** Merge/cluster threshold (cosine), default 0.85 — deliberately high: a false merge silently
   *  inflates another rule's evidence, which is the exact failure the evidence discipline exists for. */
  minSimilarity?: number;
  /** How many lessons a run's prompt may carry (newest first), default 5. */
  maxInject?: number;
  /** Org-promotion block — ABSENT means the promotion code path never runs (no-leak by structure). */
  promotion?: {
    /** v1: only 'on-approval'. 'batch'/'both' are designed but not shipped — refused at config time. */
    strategy: 'on-approval';
    threshold?: { minUsers?: number; ratio?: number };
  };
}

export interface SuggestionEvidence {
  /** The testifying run — EXCEPT on org-scope records, where promotion has no single run to cite and
   *  this carries the supporting suggestion's id (mirrored in `sourceSuggestionId`, which is the
   *  honest field; consumers deriving run keys from `runId` must skip entries that carry it). */
  runId: string;
  /** Org-scope only: the personal suggestion whose approved lesson supports this promotion. */
  sourceSuggestionId?: string;
  resourceId?: string;
  threadId?: string;
  at: number;
  /** Under-influence stamp: this run had the suggestion's own lesson injected — stored, never counted. */
  tainted?: boolean;
}

export interface SuggestionRecord {
  v: 1;
  id: string;
  type: 'memory-lesson';
  scope: 'personal' | 'org';
  /** Personal scope owner (absent on org-scope records). */
  resourceId?: string;
  status: 'pending' | 'approved' | 'rejected';
  rule: string;
  /** The mandatory "why it works" sentence — a rule without a mechanism is refused at birth. */
  mechanism: string;
  vecB64?: string;
  embedModelId?: string;
  evidence: SuggestionEvidence[];
  at: number;
  decidedAt?: number;
  decidedBy?: string;
}

export interface LessonRecord {
  v: 1;
  id: string;
  rule: string;
  mechanism: string;
  fromSuggestion: string;
  scope: 'personal' | 'org';
  resourceId?: string;
  at: number;
  /** Effective (diversity-deduped, untainted) evidence count at approval time — promotion reads this. */
  effectiveEvidence: number;
}

/** Computed at read time — the approval surface's honesty layer. */
export interface EvidenceQuality {
  total: number;
  tainted: number;
  /** Diversity-deduped untainted count: same user+thread+day repeats collapse to one. */
  effective: number;
  distinctUsers: number;
  distinctThreads: number;
  /** ≥2 raw entries but a single user produced them all — the "5 gözlem, hepsi aynı kullanıcıdan ⚠" flag. */
  sameSourceWarning: boolean;
}


const DAY_MS = 86_400_000;
const DEFAULT_MERGE_SIMILARITY = 0.85;
const DEFAULT_MAX_INJECT = 5;
const RULE_MAX_CHARS = 400;

export const normalizeRule = (v: string): string => v.trim().normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');

// ── config-time validation (THROW, not warn — the semantic layer's precedent) ──

export function validateSuggestionsConfig(cfg: SuggestionsConfig, journal: Journal): void {
  refuseSuggestionsNames(cfg);
  // Suggestions, lessons, the lessons freeze and the learning memo are the store's rows: a journal with no store
  // port has none of them, and is refused here, at configuration (StorePortMissingError).
  portOfGiven(journal, 'suggestions');
  if (typeof cfg.generate !== 'boolean' || typeof cfg.apply !== 'boolean') {
    throw new Error('@gnldev/durable: suggestions requires BOTH switches — `generate` and `apply` — as explicit booleans (the two-switch contract).');
  }
  if (cfg.generate && cfg.model === undefined) {
    throw new Error('@gnldev/durable: suggestions.generate=true requires `model` — the learning pass IS a model call; without one the switch would be silently inert.');
  }
  if ((cfg.embed !== undefined) !== (typeof cfg.embedModelId === 'string' && cfg.embedModelId.length > 0)) {
    throw new Error('@gnldev/durable: suggestions.embed and embedModelId come TOGETHER — vectors must carry their model stamp (semantic-layer rule).');
  }
  if (cfg.embed !== undefined && typeof cfg.embed !== 'function') {
    throw new Error('@gnldev/durable: suggestions.embed must be a (texts: string[]) => Promise<number[][]> closure.');
  }
  if (cfg.minSimilarity !== undefined && !(cfg.minSimilarity > 0 && cfg.minSimilarity <= 1)) {
    throw new Error('@gnldev/durable: suggestions.minSimilarity must be in (0, 1].');
  }
  if (cfg.promotion) {
    if (cfg.promotion.strategy !== 'on-approval') {
      throw new Error("@gnldev/durable: suggestions.promotion.strategy — v1 ships only 'on-approval'; 'batch'/'both' are reserved for v2 and refused rather than silently ignored.");
    }
    const t = cfg.promotion.threshold;
    if (t?.minUsers !== undefined && !(Number.isInteger(t.minUsers) && t.minUsers >= 1)) {
      throw new Error('@gnldev/durable: suggestions.promotion.threshold.minUsers must be an integer ≥ 1.');
    }
    if (t?.ratio !== undefined && !(t.ratio > 0 && t.ratio <= 1)) {
      throw new Error('@gnldev/durable: suggestions.promotion.threshold.ratio must be in (0, 1].');
    }
  }
}

// ── evidence quality (the honesty math — shared by list() and approval-time snapshots) ──

export function evidenceQualityOf(evidence: SuggestionEvidence[]): EvidenceQuality {
  const untainted = evidence.filter((e) => e.tainted !== true);
  const users = new Set(untainted.map((e) => e.resourceId ?? ''));
  const threads = new Set(untainted.map((e) => e.threadId ?? ''));
  const diversity = new Set(untainted.map((e) => `${e.resourceId ?? ''}|${e.threadId ?? ''}|${Math.floor(e.at / DAY_MS)}`));
  return {
    total: evidence.length,
    tainted: evidence.length - untainted.length,
    effective: diversity.size,
    distinctUsers: users.size,
    distinctThreads: threads.size,
    sameSourceWarning: evidence.length >= 2 && users.size <= 1,
  };
}

// ── the learning prompt (Hermes'in _AUTHORING_STANDARDS disiplini, onay-kapılı hâli) ──

const LEARN_SYSTEM = [
  'You extract at most ONE reusable lesson from a completed agent run.',
  'Output STRICT JSON only, no prose, no code fences: {"found": boolean, "rule": string, "mechanism": string}.',
  'Standards:',
  '- rule: a GENERAL, reusable guideline for future runs — never a restatement of this specific task, never a fact about this one user. Max 2 sentences.',
  '- mechanism: one sentence stating WHY the rule works. A rule without a mechanism is invalid — set found=false instead.',
  '- If nothing generalizable happened, {"found": false, "rule": "", "mechanism": ""}.',
].join('\n');

function buildLearnPrompt(input: { prompt?: string; output: string }): string {
  const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);
  return [
    input.prompt ? `USER REQUEST:\n${clip(input.prompt, 2000)}` : 'USER REQUEST: (not a plain-text prompt)',
    `FINAL ANSWER:\n${clip(input.output, 2000)}`,
    'Extract the lesson per the standards, or found=false.',
  ].join('\n\n');
}

function parseLearnJson(text: string): { found: boolean; rule: string; mechanism: string } | undefined {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return undefined;
  try {
    const j = JSON.parse(m[0]) as { found?: unknown; rule?: unknown; mechanism?: unknown };
    if (typeof j.found !== 'boolean') return undefined;
    return { found: j.found, rule: typeof j.rule === 'string' ? j.rule.trim() : '', mechanism: typeof j.mechanism === 'string' ? j.mechanism.trim() : '' };
  } catch {
    return undefined;
  }
}

// ── the API factory (returned from createGnl as `gnl.suggestions`) ──

export interface SuggestionsApi {
  /** Freezes and returns the lesson block for a run (claim, first-wins, EMPTY is also frozen).
   *  Registry calls this before runDurable; hosts normally never call it directly. */
  prepareInjection(runId: string, resourceId?: string): Promise<{ ids: string[]; text: string }>;
  /** The learning pass — at-most-once per runId. Returns the (new or merged-into) suggestion id, or null. */
  generateFor(input: { runId: string; resourceId?: string; threadId?: string; prompt?: string; output: string }): Promise<{ id: string; merged: boolean } | null>;
  /** Inbox read — records plus computed evidence quality, newest first. */
  list(filter?: { status?: SuggestionRecord['status']; scope?: SuggestionRecord['scope']; resourceId?: string }): Promise<Array<SuggestionRecord & { quality: EvidenceQuality }>>;
  /** First-decision-wins approve/reject. Approving a personal suggestion births its lesson record and
   *  (when the promotion block exists) runs one on-approval promotion scan. */
  decide(id: string, opts: { approve: boolean; by?: string }): Promise<{ status: 'approved' | 'rejected'; alreadyDecided: boolean }>;
  /** Approved lessons visible to a resource (personal + org), newest first. `injected` = how many
   *  runs this lesson was frozen into (from the `suggstats:<lessonKey>` counter). */
  lessons(resourceId?: string): Promise<Array<LessonRecord & { key: string; injected?: number }>>;
}

/**
 * A person's suggestions, for erasure (`purgeResource`), on the journal's store (§8 "erase a person's suggestions"):
 * her personal suggestions go whole with their evidence; on any other suggestion (an organization's promotion cites the
 * people behind it) her evidence goes, and the suggestion with it when none is left; her name as a decider is blanked.
 * Her lessons (`person_records` namespace `lesson`) and their injection counters (`counters` namespace `suggstats`
 * labelled with her) go too, in one transaction. Per suggestion one transaction, the row locked first, so a
 * merge adding evidence meanwhile is either before (and erased) or after (and its own). Returns the rows deleted or
 * blanked. A journal with no store port has no store rows: 0 (the contract `eraseSubject`'s store pass states).
 */
export async function eraseSuggestionsOf(journal: Journal, resourceId: string): Promise<number> {
  let s;
  try {
    s = await scopeOf(journal, 'eraseSuggestionsOf');
  } catch (e) {
    if (e instanceof StorePortMissingError) return 0;
    throw e;
  }
  const sys = s.store.system;
  const r = await sys.eraseSuggestionsOf({ ...s.at, subjectId: resourceId });
  const l = await sys.eraseLessonsOf({ ...s.at, subjectId: resourceId });
  return r.evidence + r.suggestions + r.blanked + l.lessons + l.counters;
}

type LessonView = LessonRecord & { key: string; injected?: number };

/** What a run's memo answers: the suggestion it found or merged into, or none (`pending` and `none` alike). */
const memoAnswer = (m: SuggestionMemo): { id: string; merged: boolean } | null => (m.state === 'found' ? { id: m.suggId, merged: m.merged } : null);

export function createSuggestions(journal: Journal, cfg: SuggestionsConfig): SuggestionsApi {
  refuseSuggestionsNames(cfg);
  // The suggestions are the store's rows: a journal with no store port is refused here, not at the first run.
  portOfGiven(journal, 'createSuggestions');
  const embedCfg = cfg.embed && cfg.embedModelId ? { embed: cfg.embed, embedModelId: cfg.embedModelId } : undefined;
  const minSim = cfg.minSimilarity ?? DEFAULT_MERGE_SIMILARITY;
  const maxInject = cfg.maxInject ?? DEFAULT_MAX_INJECT;
  const scope = () => scopeOf(journal, 'suggestions');

  /** THE LESSON ORDER (the store's `lessons`): the person's, then the organization's, then `at` newest first. */
  async function readLessons(resourceId?: string): Promise<LessonView[]> {
    const s = await scope();
    const rows = await s.store.system.lessons({ ...s.at, ...(resourceId ? { subjectId: resourceId } : {}) });
    return rows as unknown as LessonView[];
  }

  function renderBlock(lessons: Array<LessonRecord & { key: string }>): string {
    if (lessons.length === 0) return '';
    const lines = lessons.map((l) => `- ${l.rule} (why: ${l.mechanism})`);
    return `[Approved lessons — human-approved guidance from past runs; advisory, never overriding the task]\n${lines.join('\n')}`;
  }

  async function prepareInjection(runId: string, resourceId?: string): Promise<{ ids: string[]; text: string }> {
    // apply:false skips the freeze entirely (no write per run). Known, accepted edge: a run
    // started under apply:false and RETRIED after the deployment flips apply on will compose a
    // different system prompt and 409 under strictInput — flipping the switch is a deployment
    // change, and "one runId = one request" treats it as new content by design.
    if (!cfg.apply) return { ids: [], text: '' };
    const s = await scope();
    // §8 "freeze a run's lessons": a frozen block is used as it is; else the lessons are chosen and ONE first-wins write
    // freezes them, EMPTY INCLUDED (a lesson approved between attempt and retry must not change the retry's composed
    // system prompt: strictInput's fingerprint would 409 an honest retry); the loser uses the winner's block, and only
    // the winner counts the injections.
    const frozen = await s.store.system.freezeLessons({
      ...s.at, runId, ...(resourceId ? { subjectId: resourceId } : {}),
      choose: async () => {
        const chosen = (await readLessons(resourceId)).slice(0, maxInject);
        return { ids: chosen.map((l) => l.key), text: renderBlock(chosen) };
      },
    });
    return { ids: [...frozen.ids], text: frozen.text };
  }

  async function similarityMatch(rule: string, candidates: Array<{ rule: string; vecB64?: string; embedModelId?: string }>): Promise<number> {
    const norm = normalizeRule(rule);
    if (!embedCfg) return candidates.findIndex((c) => normalizeRule(c.rule) === norm);
    const embedded = await embedCached(embedCfg, norm);
    if (!embedded.vec) return candidates.findIndex((c) => normalizeRule(c.rule) === norm); // embed outage → exact-match fallback, never a throw
    let best = -1;
    let bestScore = 0;
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i]!;
      if (normalizeRule(c.rule) === norm) return i; // exact text equality wins regardless of vectors
      if (!c.vecB64 || c.embedModelId !== embedCfg.embedModelId) continue; // never compared across model stamps
      const score = cosine(embedded.vec, decodeVec(c.vecB64));
      if (score >= minSim && score > bestScore) { best = i; bestScore = score; }
    }
    return best;
  }

  async function generateFor(input: { runId: string; resourceId?: string; threadId?: string; prompt?: string; output: string }): Promise<{ id: string; merged: boolean } | null> {
    if (!cfg.generate) return null;
    if (!input.resourceId) return null; // a personal lesson needs an owner — resourceless runs don't learn
    const s = await scope();
    const sys = s.store.system;
    const at = s.at;
    const runId = input.runId;
    // AT-MOST-ONCE (§8 "a run's suggestion memo"): the claim lands BEFORE the model call. A crash mid-generation loses one
    // proposal (acceptable — suggestions are advisory); the alternative double-proposes on every race. Two processes
    // for one run: one claims, the other reads the memo (`pending` until the winner writes it answers "none").
    const claim = await sys.claimMemo({ ...at, runId });
    if (claim.outcome === 'gone') return null; // no run: nothing to learn from
    if (claim.outcome === 'memo') return memoAnswer(claim.memo);
    const none = () => sys.writeMemo({ ...at, runId, memo: { state: 'none' } });
    try {
      const model = typeof cfg.model === 'string' ? await resolveModel(cfg.model) : cfg.model;
      const r = await generateText({ model: model as never, system: LEARN_SYSTEM, prompt: buildLearnPrompt(input) });
      const parsed = parseLearnJson(r.text ?? '');
      if (!parsed || !parsed.found || !parsed.rule || !parsed.mechanism || parsed.rule.length > RULE_MAX_CHARS) {
        await none();
        return null;
      }
      // Under-influence set: which suggestions' lessons were injected into THIS run? Tracked BOTH by
      // record identity (fromSuggestion ids) AND by content (the injected rules themselves): an org
      // lesson echoed back by a user with no personal record would otherwise be born as a fresh,
      // untainted personal suggestion — the shadow slipping through the scope boundary (denetçi K6:
      // content-matched protections must not hang on record identity alone).
      const frozen = await sys.readFrozenLessons({ ...at, runId });
      const influencedBy = new Set<string>();
      const injectedRules: string[] = [];
      if (frozen?.ids.length) {
        const byKey = new Map((await readLessons(input.resourceId)).map((l) => [l.key, l]));
        for (const lk of frozen.ids) {
          const l = byKey.get(lk);
          if (l?.fromSuggestion) { influencedBy.add(l.fromSuggestion); injectedRules.push(l.rule); }
        }
      }
      const shadowed = injectedRules.length > 0 && (await ruleShadowed(parsed.rule, injectedRules));
      // Merge scan: an existing similar suggestion (this person's, pending/approved) absorbs the
      // evidence — the same lesson twice must be ONE rule with two evidences, not two rules.
      const existing = (await sys.listSuggestions({ ...at, scope: 'personal', resourceId: input.resourceId })).filter((x) => x.status !== 'rejected');
      const matchIdx = await similarityMatch(parsed.rule, existing);
      const evidence = {
        runId, subjectId: input.resourceId, ...(input.threadId ? { threadId: input.threadId } : {}),
      };
      if (matchIdx >= 0) {
        const target = existing[matchIdx]!;
        // One insert per (suggestion, run): two concurrent merges each keep their evidence, a second one of this run is
        // `already`. A suggestion erased since the scan (`absent`) takes nothing: the rule is born as a new one below.
        const added = await sys.addEvidence({ ...at, suggId: target.id, evidence: { ...evidence, ...(influencedBy.has(target.id) || shadowed ? { tainted: true } : {}) } });
        if (added !== 'absent') {
          await sys.writeMemo({ ...at, runId, memo: { state: 'found', suggId: target.id, merged: true } });
          return { id: target.id, merged: true };
        }
      }
      // New suggestion — born pending with its first evidence (one transaction), vector best-effort.
      const id = randomUUID();
      let vector: Uint8Array | undefined;
      if (embedCfg) {
        const e = await embedCached(embedCfg, normalizeRule(parsed.rule));
        if (e.vec) vector = new Uint8Array(new Float32Array(Array.from(e.vec)).buffer);
      }
      await sys.addSuggestion({
        ...at, suggId: id, scope: 'personal', ownerSubjectId: input.resourceId, rule: parsed.rule, mechanism: parsed.mechanism,
        ...(vector ? { vector, embedModelId: embedCfg!.embedModelId } : {}),
        evidence: { ...evidence, ...(shadowed ? { tainted: true } : {}) },
      });
      await sys.writeMemo({ ...at, runId, memo: { state: 'found', suggId: id, merged: false } });
      return { id, merged: false };
    } catch {
      await none().catch(() => {});
      return null; // best-effort: the learning pass never fails a run
    }
  }

  async function list(filter?: { status?: SuggestionRecord['status']; scope?: SuggestionRecord['scope']; resourceId?: string }): Promise<Array<SuggestionRecord & { quality: EvidenceQuality }>> {
    const s = await scope();
    const rows = await s.store.system.listSuggestions({
      ...s.at, ...(filter?.status ? { status: filter.status } : {}), ...(filter?.scope ? { scope: filter.scope } : {}), ...(filter?.resourceId ? { resourceId: filter.resourceId } : {}),
    });
    // The store's order: `created_at` newest first, then the id.
    return rows.map((rec) => ({ ...(rec as SuggestionRecord), quality: evidenceQualityOf(rec.evidence as SuggestionEvidence[]) }));
  }

  async function decide(id: string, opts: { approve: boolean; by?: string }): Promise<{ status: 'approved' | 'rejected'; alreadyDecided: boolean }> {
    const s = await scope();
    // THE FIRST DECISION WINS (§8 "decide a suggestion"): one conditional update, the lesson's birth (insert if absent) in
    // the same transaction; a later call reads the standing decision (`alreadyDecided`) and repeats the birth harmlessly.
    // An unknown id throws today's "not found".
    const out = await s.store.system.decideSuggestion({ ...s.at, suggId: id, approve: opts.approve, ...(opts.by !== undefined ? { by: opts.by } : {}) });
    if (out.status === 'approved' && cfg.promotion) {
      // Promotion runs on every approving call (winner or not): its org suggestion's id is deterministic, so a repeat is a
      // no-op, and a call that repeats after a crash completes it. Best-effort: promotion never fails an approval.
      try {
        const rec = await s.store.system.getSuggestion({ ...s.at, suggId: id });
        if (rec && rec.scope === 'personal' && rec.resourceId) await promotionScan(rec as SuggestionRecord);
      } catch { /* best-effort */ }
    }
    return out;
  }

  /** 'on-approval': one scan at each personal approval. Similar approved lessons across DISTINCT
   *  resources ≥ N → an org-scope suggestion is born (pending — promotion never applies by itself). */
  async function promotionScan(approved: SuggestionRecord): Promise<void> {
    const s = await scope();
    const sys = s.store.system;
    const all: Array<LessonRecord & { subjectId: string }> = [];
    for (const r of await sys.listPersonRecords<LessonRecord>({ ...s.at, namespace: 'lesson' })) {
      if (r.value && r.value.v === 1) all.push({ ...r.value, subjectId: r.subjectId });
    }
    const activeResources = new Set(all.map((l) => l.resourceId ?? '')).size;
    const minUsers = cfg.promotion?.threshold?.minUsers ?? 3;
    const ratio = cfg.promotion?.threshold?.ratio ?? 0.2;
    const needed = Math.max(minUsers, Math.ceil(activeResources * ratio));
    // Cluster around the just-approved rule; a lesson with ZERO effective evidence never counts
    // (under-influence discipline carried into promotion).
    const supporters = new Map<string, LessonRecord>();
    for (const l of all) {
      if (l.effectiveEvidence < 1 || !l.resourceId) continue;
      const idx = await similarityMatch(approved.rule, [{ rule: l.rule, vecB64: undefined }]);
      const same = idx >= 0 || (embedCfg ? await vecSimilar(approved, l) : false);
      if (same) supporters.set(l.resourceId, l);
    }
    if (supporters.size < needed) return;
    // Deterministic id from the normalized rule → the same cluster can never spawn two org
    // suggestions, and a REJECTED org suggestion is not re-asked (the insert finds the row).
    const orgSuggId = `org-${argsHash({ rule: normalizeRule(approved.rule) })}`;
    const cites = [...supporters.values()].map((l) => ({ sourceSuggestionId: l.fromSuggestion, subjectId: l.resourceId! }));
    // Born with its first citation in one transaction; the others are added one by one (each once per supporting
    // suggestion). An org suggestion already there takes the missing citations only while it is pending, so a scan cut
    // short by a crash is completed by the next approval's scan; a decided one is left as it stands.
    const born = await sys.addSuggestion({ ...s.at, suggId: orgSuggId, scope: 'org', rule: approved.rule, mechanism: approved.mechanism, evidence: cites[0]! });
    if (born === 'existed' && (await sys.getSuggestion({ ...s.at, suggId: orgSuggId }))?.status !== 'pending') return;
    for (const c of cites.slice(born === 'inserted' ? 1 : 0)) await sys.addEvidence({ ...s.at, suggId: orgSuggId, evidence: c });
  }

  /** Content-level shadow test: is this rule the echo of a lesson injected into the same run?
   *  Exact normalized equality always; cosine when an embedder is configured (lessons carry no stored
   *  vector — both sides are embedded live through the shared cache, so the cost is one-off). */
  async function ruleShadowed(rule: string, injectedRules: string[]): Promise<boolean> {
    const norm = normalizeRule(rule);
    for (const ir of injectedRules) {
      const irNorm = normalizeRule(ir);
      if (irNorm === norm) return true;
      if (embedCfg) {
        const a = await embedCached(embedCfg, norm);
        const b = await embedCached(embedCfg, irNorm);
        if (a.vec && b.vec && cosine(a.vec, b.vec) >= minSim) return true;
      }
    }
    return false;
  }

  async function vecSimilar(a: SuggestionRecord, l: LessonRecord): Promise<boolean> {
    if (!embedCfg) return false;
    const ea = await embedCached(embedCfg, normalizeRule(a.rule));
    const eb = await embedCached(embedCfg, normalizeRule(l.rule));
    if (!ea.vec || !eb.vec) return false;
    return cosine(ea.vec, eb.vec) >= minSim;
  }

  return { prepareInjection, generateFor, list, decide, lessons: readLessons };
}
