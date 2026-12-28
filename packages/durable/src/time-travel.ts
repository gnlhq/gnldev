// M3 — Time-travel debugger core. reconstructState (pure): materialize the conversation state at
// step N from journal entries. forkRun: copy a prefix to a new runId → continue LIVE from step N
// (snapshot-based durability layers cannot do this structurally with an opaque snapshot).
import { storeIsRunRecorded } from './store-run-view.js';
import { runKeys } from './journal.js';
import { argsHash, forkRunId } from './hash.js';
import { assertNotCompensated } from './compensation.js';
import { derivedRunIdBase, rerunRunId, minted, mintOf, withMintOf, workflowStepIdOf, workflowStepKey } from './run-id-grammar.js';
import { inheritRunOwner, birthGate } from './run-identity.js';
import { scopeOf } from './store-scope.js';
import { effectivePricingTable } from './pricing.js';
import { decodeStepRecord } from './step-record.js';
import { finishReasonText } from './sdk-compat.js';
import { WORKFLOW_RUN_STATUSES } from './store/workflow/rules.js';
import type { Journal, JournalReader, JournalEntry } from './journal.js';

export interface ReconstructedState {
  step: number;
  /** Messages materialized up to step N (assistant text/tool-call + tool-result). */
  messages: any[];
  /** Tool-calls not yet resolved at N. */
  pending: { toolCallId: string; toolName: string }[];
}

export interface ReconstructSeed {
  system?: string;
  messages?: any[];
  prompt?: unknown;
}

function toolIdFromKey(key: string): string {
  const i = key.lastIndexOf(':tool:');
  return i >= 0 ? key.slice(i + ':tool:'.length) : key;
}

/**
 * A tool-call content part's `input` is the RAW provider
 * value — per the AI SDK `LanguageModelV2` spec this is a JSON-STRING (verified against
 * durable-model.ts: the journaled model record is `doGenerate()`'s result, untouched). durable-tool.ts,
 * however, computes `argsHash` over the PARSED object it receives in `execute(input, …)` (the AI SDK
 * parses the JSON string before calling execute). To reproduce the SAME hash from a journal entry we
 * must parse the string first. Best-effort: if `input` isn't a JSON string (already an object, or a
 * custom middleware stored it differently), it's hashed as-is — this only degrades fidelity for that
 * one entry (see the SINIR note on `reconstructState` below), it never throws.
 */
function parseModelInput(input: unknown): unknown {
  if (typeof input !== 'string') return input;
  try {
    return JSON.parse(input);
  } catch {
    return input;
  }
}

/**
 * Settles a RAW `model` journal entry's value into an ordered content-part array, whichever of the
 * TWO shapes wrote it:
 * non-streaming (`runDurable`/`generateText`, durable-model.ts wrapGenerate): `{ content: [...] }`
 * already settled, returned as-is.
 * streaming (`streamDurable`/`streamText`, wrapStream): `{ parts: LanguageModelV2StreamPart[], rest }`
 * raw provider chunks, where text/reasoning arrive as `*-start`/`*-delta` pairs that have to be
 *    accumulated before they read as content. `tool-call` arrives whole (the LanguageModelV2StreamPart
 *    `tool-call` variant already carries the full `input` string), so the partial
 *    `tool-input-start/-delta/-end` chunks are deliberately ignored — the terminal `tool-call`
 *    supersedes them.
 *
 * WHY THIS EXISTS: reconstructState used to read `value.content` directly, so a STREAMED run
 * reconstructed to nothing — no assistant text and no tool-calls, which also left every tool-call
 * stuck in `pending`. In Studio's Inspector that surfaced as every assistant bubble saying "(no text)"
 * while the run had plainly succeeded. Both shapes are legitimate and both are written by
 * durable-model.ts, so settling them here (rather than at each read site) is what keeps the two paths
 * from drifting apart again. `@gnldev/chat-adapter`'s messages.ts carries the same mapping for UIMessage
 * conversion — that copy is the one place allowed to diverge, since it additionally emits `reasoning`.
 */
export function settleModelContent(value: unknown): any[] {
  const v = value as { content?: unknown; parts?: unknown } | undefined;
  if (Array.isArray(v?.content)) return v!.content as any[];
  if (!Array.isArray(v?.parts)) return [];
  const out: any[] = [];
  const buffers = new Map<string, { type: 'text' | 'reasoning'; text: string }>();
  for (const p of v!.parts as any[]) {
    if (p?.type === 'text-start' || p?.type === 'reasoning-start') {
      const o = { type: p.type === 'text-start' ? ('text' as const) : ('reasoning' as const), text: '' };
      buffers.set(p.id, o);
      out.push(o);
    } else if (p?.type === 'text-delta' || p?.type === 'reasoning-delta') {
      const o = buffers.get(p.id);
      if (o) o.text += p.delta ?? '';
    } else if (p?.type === 'tool-call') {
      out.push({ type: 'tool-call', toolCallId: p.toolCallId, toolName: p.toolName, input: p.input });
    }
    // Everything else ('*-end', 'stream-start', 'response-metadata', 'finish', 'tool-input-*', 'raw',
    // 'error', 'source', 'file') carries no conversation content and is dropped on purpose.
  }
  return out;
}

/** Why a recorded model step stopped, from either path's record (`'length'`, `'stop'`, …); undefined when it does not say. */
export function modelStepFinishReason(value: unknown): string | undefined {
  const v = value as { finishReason?: unknown; parts?: unknown } | undefined;
  if (v?.finishReason !== undefined) return finishReasonText(v.finishReason);
  if (!Array.isArray(v?.parts)) return undefined;
  return finishReasonText((v!.parts as any[]).find((p) => p?.type === 'finish')?.finishReason);
}

/**
 * Walks the ordered journal entries and materializes the state at step `uptoStep` (PURE; no journal
 * calls). If `seed` (the `:input` invisible to the reader) is given, the original user input is prepended.
 *
 * SINIR (args-mode idempotency, opt-in): a tool record's journal key is either
 * `${runId}:tool:${toolCallId}` ('call' mode, the default) or `${runId}:tool:args-${toolName}-${hash}`
 * ('args' mode — see journal.ts runKeys.toolByArgs). In 'args' mode the dedupe id embedded in the key
 * is NOT a real AI SDK toolCallId, so it can't be matched against `pending` directly. PRIMARY match:
 * the record's own `resolvedToolCallIds` (see journal.ts ToolJournalRecord + durable-tool.ts
 * writeToolTerminal/trackResolvedToolCallId) — the REAL toolCallId(s) durable-tool.ts observed serving
 * this record, stamped at write time. This is EXACT and is what resolves a custom `idempotencyKey`
 * function's records too (see types.ts AnyTool.idempotencyKey): that function lives in the tool
 * definition, not the journal, so it can never be recomputed HERE — `resolvedToolCallIds` sidesteps the
 * problem entirely by not needing to recompute anything. FALLBACK (records written before this field
 * existed): recompute the SAME `args-${toolName}-${hash}` form from each pending tool-call's `input`
 * (via `argsHash(parseModelInput(...))`) and match on that — best-effort, degrades for a custom
 * `idempotencyKey` (see git history / CHANGELOG: this used to be a KNOWN LIMITATION — a resolved
 * custom-idempotencyKey tool-call stayed "pending" forever, even on a genuinely completed run; fixed by
 * `resolvedToolCallIds`, kept here only for old records). A single args-keyed record can resolve
 * MULTIPLE pending entries at once (the documented same-turn duplicate case: N different
 * toolCallIds, same arguments, one execution) — each resolved pending entry gets its OWN tool-result
 * message (same output, its own REAL toolCallId — the AI SDK message format requires a real id, not the
 * dedupe key).
 */
export function reconstructState(
  entries: JournalEntry[],
  uptoStep: number = entries.length,
  seed?: ReconstructSeed,
): ReconstructedState {
  const messages: any[] = [];

  if (seed) {
    if (Array.isArray(seed.messages)) messages.push(...seed.messages);
    else if (typeof seed.prompt === 'string') messages.push({ role: 'user', content: seed.prompt });
  }

  const upto = Math.max(0, Math.min(uptoStep, entries.length));
  const window = entries.slice(0, upto);

  // PASS 1 (pure lookup building, no `messages` writes yet): collect every tool-call introduced by a
  // model entry in the window, in appearance order.
  // Internal only (NOT part of the public `pending` shape — keeping it out preserves the existing
  // toEqual({ toolCallId, toolName }) assertions in tests): toolCallId → recomputed args-mode dedupe id.
  const toolCalls: { toolCallId: string; toolName: string }[] = [];
  const argsKeyByToolCallId = new Map<string, string>();
  for (const e of window) {
    if (e.kind !== 'model') continue;
    for (const p of settleModelContent(e.value)) {
      if (p?.type === 'tool-call') {
        toolCalls.push({ toolCallId: p.toolCallId, toolName: p.toolName });
        argsKeyByToolCallId.set(p.toolCallId, `args-${p.toolName}-${argsHash(parseModelInput(p.input))}`);
      }
    }
  }

  // PASS 2 (— time-travel fidelity, args-mode custom idempotencyKey): decide, PER TOOL ENTRY,
  // which toolCallId(s) it resolves — independent of the entry's OWN position in `window`.
  //
  // WHY POSITION-INDEPENDENT: the journal stores ONE row per key, overwritten in place at ITS FIRST
  // write position (see journal.ts InMemoryJournal.put / the SQL adapters' UPSERT — position tracks
  // first-write time, not last-update time). An 'args' mode record can be updated LATER by
  // trackResolvedToolCallId (durable-tool.ts) to append a toolCallId from a LATER model step (e.g. a
  // custom `idempotencyKey` tool called again, same logical key, in a subsequent turn) — that
  // toolCallId's `tool-call` part appears AFTER this record's array position. A single forward pass
  // that only matches against toolCallIds seen so far would therefore NEVER resolve it (reproduced:
  // two chargeOrder-style calls to the same orderId in different turns — the second stayed "pending"
  // forever even though `resolvedToolCallIds` correctly listed it). Computing matches against the FULL
  // `toolCalls` list up front (this pass, independent of `window` order) fixes it; PASS 3 below still
  // renders `messages` in the ORIGINAL entry order using these pre-computed matches.
  const claimed = new Set<string>(); // toolCallIds already resolved by an earlier (in window order) record
  const matchesByIndex = new Map<number, { toolCallId: string; toolName: string }[]>();
  window.forEach((e, i) => {
    if (e.kind !== 'tool') return;
    const rec = e.value as any;
    const dedupeId = toolIdFromKey(e.key);
    // a succeeded/denied record written by a current durable-tool.ts carries `resolvedToolCallIds` —
    // the REAL toolCallId(s) it resolved (see journal.ts ToolJournalRecord + durable-tool.ts
    // writeToolTerminal/trackResolvedToolCallId). This is EXACT (no recomputation needed) and is the
    // ONLY way to resolve a custom `idempotencyKey` record, since that function lives in the tool
    // definition, not the journal. Records written before this field existed fall back to the old
    // best-effort key-recompute matching below.
    const resolvedIds: string[] | undefined = Array.isArray(rec?.resolvedToolCallIds) ? rec.resolvedToolCallIds : undefined;
    // 'call' mode: dedupeId IS the real toolCallId → matches x.toolCallId directly.
    // 'args' mode: dedupeId is `args-${toolName}-${hash}` → matches the recomputed argsKey, and MAY
    // match more than one pending entry (same-turn duplicate calls with identical arguments).
    const candidates = resolvedIds
      ? toolCalls.filter((x) => resolvedIds.includes(x.toolCallId))
      : toolCalls.filter((x) => x.toolCallId === dedupeId || argsKeyByToolCallId.get(x.toolCallId) === dedupeId);
    // defensive: a toolCallId already claimed by an earlier record in window order is not re-claimed
    // (mirrors the previous mutate-and-remove semantics; should not happen in correct operation).
    const matches = candidates.filter((m) => !claimed.has(m.toolCallId));
    matchesByIndex.set(i, matches);
    // suspended = still AWAITING APPROVAL, running = still executing → STAYS in pending.
    // Only resolved records (succeeded/denied/failed) drop from pending.
    const resolved = rec?.status !== 'suspended' && rec?.status !== 'running';
    if (resolved) for (const m of matches) claimed.add(m.toolCallId);
  });

  // PASS 3: render `messages` in the ORIGINAL window order (model/tool interleaving UNCHANGED from
  // before — only the matches driving each tool entry's rendering came from a position-independent
  // computation above).
  window.forEach((e, i) => {
    if (e.kind === 'model') {
      const assistant: any[] = [];
      for (const p of settleModelContent(e.value)) {
        if (p?.type === 'text') assistant.push({ type: 'text', text: p.text ?? '' });
        else if (p?.type === 'tool-call') assistant.push({ type: 'tool-call', toolCallId: p.toolCallId, toolName: p.toolName, input: p.input });
      }
      messages.push({ role: 'assistant', content: assistant });
      return;
    }
    const rec = e.value as any;
    const dedupeId = toolIdFromKey(e.key);
    const matches = matchesByIndex.get(i)!;
    if (matches.length > 0) {
      for (const m of matches) {
        messages.push({ role: 'tool', content: [{ type: 'tool-result', toolCallId: m.toolCallId, output: rec?.output ?? rec }] });
      }
    } else {
      // SINIR: no pending entry could be matched back to this record (custom idempotencyKey, or
      // input that couldn't be recomputed) — best-effort, same as the pre-fix behavior.
      messages.push({ role: 'tool', content: [{ type: 'tool-result', toolCallId: dedupeId, output: rec?.output ?? rec }] });
    }
  });

  const pending = toolCalls.filter((t) => !claimed.has(t.toolCallId));

  return { step: upto, messages, pending };
}

export interface ForkResult {
  newRunId: string;
  copiedModel: number;
  copiedTool: number;
}

/**
 * Is there already a run living under this id? Used to pick the next free fork number. The store's answer
 * (`reads.isRunRecorded`: its row exists through the view, with an owner record, details or an outcome); a
 * journal with no store port is refused.
 */
async function namespaceTaken(journal: Journal, runId: string): Promise<boolean> {
  return storeIsRunRecorded(journal, runId);
}

/**
 * The default target for a fork, in the two regimes package #4 leaves standing (§4, condition 5).
 *
 * DERIVED SOURCE → `run1_<digest>#fork-<n>`, n counted up from 1 past whatever forks already exist.
 * The old default was `${srcRunId}:fork:${Date.now()}`, and for a derived source it was not merely
 * ugly — MEASURED: it produced a string wearing the `run1_` prefix without the shape, so
 * `assertRunIdSafe` refused the fork the moment anyone tried to resume it. The clock had to go for a
 * second, independent reason (§11): an identity that differs on every call is an identity nothing can
 * replay to, and forking twice at the same millisecond quietly collided.
 *
 * RAW SOURCE → today's `${srcRunId}:fork:${Date.now()}`, byte for byte. `#` is unspellable outside
 * `run1_`, and every journal already holding `order-1:fork:1721…` keeps reading exactly as it did.
 *
 * HONEST BOUND, and it is the price of "one id carries one suffix": forking `run1_<d>#2` names the
 * copy off the shared BASE (`run1_<d>#fork-<n>`), because `#2#fork-1` is a chain the axis does not
 * admit. So the id says WHICH WORK a fork came from, and — across the execution axis — not which
 * execution of it. The alternative was refusing to fork a second execution at all, which removes a
 * legitimate operation to protect a label.
 */
async function pickForkRunId(journal: Journal, srcRunId: string): Promise<string> {
  const base = derivedRunIdBase(srcRunId);
  if (base === undefined) return rerunRunId(srcRunId, 'fork', Date.now());
  for (let n = 1; n < 10_000; n++) {
    const cand = forkRunId(base, n);
    if (!(await namespaceTaken(journal, cand))) return cand;
  }
  throw new Error(`@gnldev/durable: forkRun could not find a free fork number (all '${base}#fork-<n>' are taken).`);
}

/**
 * A fork's birth — the one every fork path takes (`forkRun`, Studio's workflow fork): its owner record,
 * the source's, written through the one birth (`claimRunOwner`, which holds the run-id gate) before a
 * single row is copied. A crash after it leaves a fork that belongs to the source's owner however far the copy got.
 *
 * `newRunId` given → the caller's id, admitted as any caller's (a composed family —
 * `agent:`, `task:`, `job:`… — is refused: pick another id). Omitted → `pickForkRunId` builds it, and the
 * engine begins it: a fork of a sub-agent's run (`agent:<p>:<c>:fork:<ts>`) keeps its source's family.
 * Returns the fork's id.
 */
export async function beginFork(journal: Journal, srcRunId: string, newRunId?: string, fields: Record<string, unknown> = {}): Promise<string> {
  const dst = newRunId !== undefined ? { runId: newRunId } : minted({ runId: await pickForkRunId(journal, srcRunId) });
  await inheritRunOwner(journal, srcRunId, dst.runId, withMintOf({ ...fields }, dst));
  return dst.runId;
}

/**
 * Non-destructive "re-run from here": COPY `srcRunId`'s first `step` model steps + the tool
 * entries they reference + `:input` under `newRunId`. `model:step` and beyond are not copied →
 * resume replays the prefix and runs LIVE from step N. The journal must provide both write and read.
 *
 * `newRunId` omitted → `pickForkRunId` chooses it, and which spelling you get depends on the source:
 * `run1_<digest>#fork-<n>` for an engine-derived run, `${srcRunId}:fork:<ts>` for a raw one. Read that
 * function before assuming the two are interchangeable — the derived branch exists because the raw
 * spelling is REFUSED inside the `run1_` namespace, not as a matter of taste.
 *
 * SINIR (args-mode idempotency, opt-in): a tool-call referenced by a kept model step may have been
 * journaled under `runKeys.tool` ('call' mode) OR `runKeys.toolByArgs` ('args' mode) — the model
 * record alone doesn't say which. Both candidate keys are tried per tool-call and whichever is
 * PRESENT is copied to `dst` under the SAME key form (preserving 'args' mode's exactly-once
 * protection across the fork). Same known limitation as `reconstructState`: a custom `idempotencyKey`
 * function's key can't be rederived here, so that record is not copied (fork loses exactly-once for
 * that tool and it re-executes on resume — accepted, documented).
 */
export async function forkRun(
  journal: Journal & JournalReader,
  srcRunId: string,
  step: number,
  newRunId?: string,
): Promise<ForkResult> {
  // A fork of a COMPENSATED run is the same hazard class as resuming it — the copy
  // would replay memoized successes of side effects that were UNWOUND → refuse at the source.
  await assertNotCompensated(journal, srcRunId);
  // THE FORK ON THE STORE (`lineage.forkRun`, design §8 "fork a run: the birth and the copy"): the source checked, THE
  // BIRTH FIRST (its owner the source's: a crash after it leaves a fork that belongs to the source's owner however far
  // the copy got), then the source's first `step` model steps and the calls they asked for, row by row in the source's
  // entry order, then the source's frozen request. The model steps are the store's only (a 0.18 store's are moved
  // there by `gnl upgrade`).
  const s = await scopeOf(journal, 'forkRun');
  const base = derivedRunIdBase(srcRunId);
  const at = Date.now();
  // `newRunId` omitted → the engine's spelling (see pickForkRunId): `run1_<d>#fork-<n>`, the first free n; a raw
  // source's `${srcRunId}:fork:<ts>`. An id the engine picked carries its mark; a caller's is judged like any other.
  const candidates = (n: number): string | undefined => (base === undefined ? (n === 1 ? rerunRunId(srcRunId, 'fork', at) : undefined) : n < 10_000 ? forkRunId(base, n) : undefined);
  const gate = birthGate(journal, { ...(newRunId === undefined ? { mint: (id: string) => id } : {}), refuseErased: true });
  const forked = await s.store.lineage.forkRun({
    ...s.at, sourceRunId: srcRunId, step, ...(newRunId !== undefined ? { newRunId } : {}), candidates, gate,
    argsHashOf: (_toolName, input) => argsHash(parseModelInput(input)), costs: { pricing: await effectivePricingTable(journal) },
  });
  // Every call of the kept steps is the store's (a windowed call's own row and its window row too, W28): copied by
  // `forkRun` above, nothing of them is left in the journal.
  return { newRunId: forked.newRunId, copiedModel: forked.copiedModel, copiedTool: forked.copiedTool };
}

// ── A WORKFLOW RUN'S STUDIO DOORS ON THE STORE (B8) ──────────────────────────────────────────────────
// Studio's core does not import @gnldev/workflow: its workflow-run list, cancel and fork doors call the store's
// workflow domain through these, on the request's store-made view (its organization; a view with no port is refused).

export { WORKFLOW_RUN_STATUSES };

/** One row of Studio's workflow-run list (the store's status of the run, its work key and owner kind). */
export interface WorkflowRunRow {
  runId: string;
  status: (typeof WORKFLOW_RUN_STATUSES)[number];
  stepId?: string;
  waitId?: string;
  reason?: unknown;
  workflowName?: string;
  forkedFrom?: { runId: string; fromStepId?: string };
  workKey?: string;
  updatedAt: number;
  suspendSeq: number;
}

/** "a workflow's status by `runs_kind`": the workflow runs of the view's scope, in their birth order, newest first. @internal */
export async function listWorkflowRunRows(journal: object, q: { status?: WorkflowRunRow['status']; limit?: number; cursor?: number; subjectId?: string } = {}): Promise<{ items: WorkflowRunRow[]; nextCursor?: number }> {
  const s = await scopeOf(journal, 'listWorkflowRuns');
  const page = await s.store.workflow.listRuns({ ...s.at, ...q });
  return {
    items: page.items.map((r) => ({
      runId: r.runId, status: r.status, ...(r.stepId !== undefined ? { stepId: r.stepId } : {}), ...(r.waitId !== undefined ? { waitId: r.waitId } : {}),
      ...(r.reason !== undefined ? { reason: r.reason } : {}), ...(r.workflowName !== undefined ? { workflowName: r.workflowName } : {}),
      ...(r.forkedFrom !== undefined ? { forkedFrom: r.forkedFrom } : {}), ...(r.workKey !== undefined ? { workKey: r.workKey } : {}),
      updatedAt: r.updatedAt, suspendSeq: r.suspendSeq,
    })),
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
  };
}

/** "cancel a workflow run from Studio": `not-found` for a run the scope cannot see as a workflow run. @internal */
export async function cancelWorkflowRunFromStudio(journal: object, runId: string): Promise<{ outcome: 'not-found' } | { outcome: 'done'; cancelled: boolean }> {
  const s = await scopeOf(journal, 'cancelWorkflowRun');
  return s.store.workflow.cancelFromStudio({ ...s.at, runId });
}

/**
 * "fork a workflow run from Studio": the source (a run of another kind is not found), the fork's birth to the source's
 * owner under the workflow's name (its id the caller's, or the engine's pick, through THE RUN-ID GATE), the kept steps'
 * rows copied, its status `forked` until it runs (the one fork, `store/workflow/paths.ts`). A `newRunId` that already
 * names a run is refused (`ForkDestinationError`). @internal
 */
export async function forkWorkflowRunFromStudio(
  journal: Journal,
  i: { sourceRunId: string; workflowName: string; keptStepIds: readonly string[]; topLevelStepIds: readonly string[]; newRunId?: string },
): Promise<{ outcome: 'not-found' } | { outcome: 'forked'; newRunId: string; copied: number }> {
  const s = await scopeOf(journal, 'forkWorkflowRun');
  const dst = i.newRunId !== undefined ? { runId: i.newRunId } : minted({ runId: await pickForkRunId(journal, i.sourceRunId) });
  const mint = mintOf(dst);
  return s.store.workflow.forkFromStudio({
    ...s.at, sourceRunId: i.sourceRunId, workflowName: i.workflowName, keptStepIds: i.keptStepIds, topLevelStepIds: i.topLevelStepIds, newRunId: dst.runId,
    gate: birthGate(journal, { ...(mint !== undefined ? { mint: () => mint } : {}), refuseErased: false }),
  });
}

/** A top-level workflow step's output, read from its row on the store (`wf:<step id>`), as `decodeStepRecord` gives it. @internal */
export async function workflowStepOutputOf(journal: object, runId: string, stepId: string): Promise<unknown> {
  const s = await scopeOf(journal, 'a workflow step\'s output');
  const row = await s.store.workflow.readStep({ ...s.at, runId, stepKey: workflowStepKey(stepId) });
  return row?.output ? decodeStepRecord(row.output.value) : undefined;
}

/**
 * A run's recorded workflow steps on the store (B8, `readRunSteps`): each step's key after `wf:` (`<keyPrefix><step id>`,
 * any nested, parallel, branch, loop or foreach part included), its output as `decodeStepRecord` gives it, and when its
 * row was written — in that order. Bookkeeping (counters, claims, resume payloads) is not a step row. @internal
 */
export async function listWorkflowStepRows(journal: object, runId: string): Promise<{ stepId: string; output: unknown; at: number }[]> {
  const s = await scopeOf(journal, 'a workflow run\'s steps');
  const rows = await s.store.workflow.readRunSteps({ ...s.at, runId });
  return rows.flatMap((r) => {
    const stepId = workflowStepIdOf(r.stepKey);
    return stepId === undefined ? [] : [{ stepId, output: decodeStepRecord(r.output), at: r.at }];
  });
}

/** A workflow run's status on the store (its row), for a door that does not import @gnldev/workflow. @internal */
export async function workflowRunStatusOf(journal: object, runId: string): Promise<WorkflowRunRow | undefined> {
  const s = await scopeOf(journal, 'a workflow run\'s status');
  const r = await s.store.workflow.readStatus({ ...s.at, runId });
  return r === undefined ? undefined : {
    runId: r.runId, status: r.status, ...(r.stepId !== undefined ? { stepId: r.stepId } : {}), ...(r.waitId !== undefined ? { waitId: r.waitId } : {}),
    ...(r.reason !== undefined ? { reason: r.reason } : {}), ...(r.workflowName !== undefined ? { workflowName: r.workflowName } : {}),
    ...(r.forkedFrom !== undefined ? { forkedFrom: r.forkedFrom } : {}), updatedAt: r.updatedAt, suspendSeq: r.suspendSeq,
  };
}
