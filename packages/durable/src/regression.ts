// W2 — Replay-based regression core. RERUNS a recorded run with a new model/prompt/tool version
// (replayRun), diffs the DECISION POINTS (model step + tool call) of the two runs (diffRuns).
// Scoring (LLM-judge etc.) lives in the evals package — only the interface is DEFINED here,
// the diff logic has no dependency on evals whatsoever (dependency is one-directional: evals -> durable).
import { settleModelContent } from './time-travel.js';
import { runKeys } from './journal.js';
import { readRunMemoryLayout, memoryRowsOf, cutWorkingMemory } from './memory-layout.js';
import type { Journal, JournalEntry, JournalReader } from './journal.js';
import { runDurable } from './run.js';
import { minted, derivedRunIdBase, rerunRunId } from './run-id-grammar.js';
import { runOwnerOf, frozenRequestOf } from './run-identity.js';
import { recordedInputProblem, type InputOrigin } from './request-body.js';
import type { DurableResult, RunDurableArgs } from './run.js';
import { argsHash, stableStringify } from './hash.js';
import type { Guard } from './guard.js';
import { refuseUnknownNames } from '@gnldev/options';
import { REPLAY_RUN_NAMES, REGRESSION_REPORT_NAMES } from './option-names.js';

// ── Decision point sequence ────────────────────────────────────────────────────
// toolCallIds CAN BE DIFFERENT across runs (the model/SDK assigns random ids) → alignment is based
// not on toolCallId equality but on "model step + the content order of the tool-calls that step
// produced". This makes the decision points of two independent runs comparable positionally.
export interface DecisionPoint {
  /** The model step this decision belongs to (for tool, the step of the model step that produced it). */
  step: number;
  kind: 'model' | 'tool';
  toolCallId?: string;
  toolName?: string;
  /** model: doGenerate result (the raw value in the journal) · tool: ToolJournalRecord. */
  value: unknown;
}

function toolIdFromKey(key: string): string {
  const i = key.lastIndexOf(':tool:');
  return i >= 0 ? key.slice(i + ':tool:'.length) : key;
}

function modelStepFromKey(key: string): number {
  const i = key.lastIndexOf(':model:');
  const raw = i >= 0 ? key.slice(i + ':model:'.length) : key;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Converts journal entries into a sequence of decision points: model steps in step order, followed
 * immediately by the tool-calls (if any) produced in that step's content — a PURE function.
 * Exported for P1.1 @gnldev/evals' trajectory scorer (`trajectory.ts`) reuses this
 * same primitive to build the tool-call sequence it scores against expectations — no duplicate logic.
 */
export function buildDecisionSequence(entries: JournalEntry[]): DecisionPoint[] {
  const models = entries
    .filter((e) => e.kind === 'model')
    .slice()
    .sort((a, b) => modelStepFromKey(a.key) - modelStepFromKey(b.key));
  const toolById = new Map<string, JournalEntry>();
  for (const e of entries) if (e.kind === 'tool') toolById.set(toolIdFromKey(e.key), e);

  const out: DecisionPoint[] = [];
  for (const m of models) {
    const step = modelStepFromKey(m.key);
    out.push({ step, kind: 'model', value: m.value });
    const content = settleModelContent(m.value);
    for (const p of content) {
      if (p?.type === 'tool-call' && p.toolCallId) {
        const te = toolById.get(p.toolCallId);
        out.push({ step, kind: 'tool', toolCallId: p.toolCallId, toolName: p.toolName, value: te?.value });
      }
    }
  }
  return out;
}

// ── Comparison ────────────────────────────────────────────────────────────

/** Readable detail of a decision point difference (some fields are populated depending on kind). */
export interface DiffDetail {
  /** model: the combined text output of both sides. */
  textA?: string;
  textB?: string;
  /** model: the tool-call list of both sides (toolName + argsHash — order is content order). */
  toolCallsA?: { toolName: string; argsHash: string }[];
  toolCallsB?: { toolName: string; argsHash: string }[];
  /** tool: the decision point's tool name (a single name if unchanged, "old -> new" if changed). */
  toolName?: string;
  /** tool: the argsHash from ToolJournalRecord.succeeded (secondary integrity signature). */
  argsHashA?: string;
  argsHashB?: string;
  statusA?: string;
  statusB?: string;
  outputA?: unknown;
  outputB?: unknown;
  /** Structural mismatch note (e.g. kind changed: model -> tool). */
  note?: string;
}

export interface DiffEntry {
  /** The model step the decision point belongs to. */
  step: number;
  kind: 'model' | 'tool';
  status: 'same' | 'changed' | 'missing' | 'added';
  detail?: DiffDetail;
}

export interface RunDiff {
  steps: DiffEntry[];
  /** Index of the first decision point where the two runs diverge (over steps[]) — undefined if all are same. */
  divergentAt?: number;
  summary: { same: number; changed: number; missing: number; added: number };
}

function parseMaybeJSON(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

function modelText(value: unknown): string {
  return settleModelContent(value)
    .filter((p) => p?.type === 'text')
    .map((p) => p.text ?? '')
    .join('');
}

function modelToolCalls(value: unknown): { toolName: string; argsHash: string }[] {
  return settleModelContent(value)
    .filter((p) => p?.type === 'tool-call')
    .map((p) => ({ toolName: p.toolName, argsHash: argsHash(parseMaybeJSON(p.input)) }));
}

function compareModelPoints(av: unknown, bv: unknown): { same: boolean; detail?: DiffDetail } {
  const textA = modelText(av);
  const textB = modelText(bv);
  const callsA = modelToolCalls(av);
  const callsB = modelToolCalls(bv);
  const same = textA === textB && stableStringify(callsA) === stableStringify(callsB);
  if (same) return { same: true };
  return { same: false, detail: { textA, textB, toolCallsA: callsA, toolCallsB: callsB } };
}

function compareToolPoints(a: DecisionPoint, b: DecisionPoint): { same: boolean; detail?: DiffDetail } {
  const va = a.value as any;
  const vb = b.value as any;
  const statusA = va?.status;
  const statusB = vb?.status;
  const argsHashA = va?.argsHash;
  const argsHashB = vb?.argsHash;
  const outputA = va?.output;
  const outputB = vb?.output;
  const same =
    a.toolName === b.toolName &&
    statusA === statusB &&
    argsHashA === argsHashB &&
    stableStringify(outputA) === stableStringify(outputB);
  if (same) return { same: true };
  return {
    same: false,
    detail: {
      toolName: a.toolName === b.toolName ? a.toolName : `${a.toolName} -> ${b.toolName}`,
      statusA,
      statusB,
      argsHashA,
      argsHashB,
      outputA,
      outputB,
    },
  };
}

function comparePoints(a: DecisionPoint, b: DecisionPoint): { same: boolean; detail?: DiffDetail } {
  if (a.kind !== b.kind) {
    return { same: false, detail: { note: `kind changed: ${a.kind} -> ${b.kind}` } };
  }
  return a.kind === 'model' ? compareModelPoints(a.value, b.value) : compareToolPoints(a, b);
}

function describePoint(side: 'A' | 'B', p: DecisionPoint): DiffDetail {
  if (p.kind === 'model') {
    return side === 'A'
      ? { textA: modelText(p.value), toolCallsA: modelToolCalls(p.value) }
      : { textB: modelText(p.value), toolCallsB: modelToolCalls(p.value) };
  }
  const v = p.value as any;
  return side === 'A'
    ? { toolName: p.toolName, statusA: v?.status, argsHashA: v?.argsHash, outputA: v?.output }
    : { toolName: p.toolName, statusB: v?.status, argsHashB: v?.argsHash, outputB: v?.output };
}

/**
 * Aligns and compares the decision points (model steps + tool calls) of two runs.
 * Alignment is positional (see buildDecisionSequence) — it does not rely on toolCallId equality.
 * If there's a length difference, the extra points after the common prefix ends are marked 'missing'
 * (only in A) or 'added' (only in B). `divergentAt` is the index of the first non-same point.
 *
 * TRUST BOUNDARY (Decision #3): if the tool-call COUNT changes at the divergence point, the tail
 * shifts positionally — the `status` labels AND `summary` counts AFTER `divergentAt` may contain
 * noise (re-alignment is deliberately NOT DONE: LCS-style alignment produces a multi-solution/unstable
 * diff). The reliable signal is `divergentAt` and everything before it; read the `steps.slice(divergentAt)`
 * record with this caveat in mind for post-divergence analysis. Scorers should tie their score to
 * `divergentAt` (not to summary).
 */
export async function diffRuns(reader: JournalReader, runIdA: string, runIdB: string): Promise<RunDiff> {
  const [entriesA, entriesB] = await Promise.all([reader.readRun(runIdA), reader.readRun(runIdB)]);
  const seqA = buildDecisionSequence(entriesA);
  const seqB = buildDecisionSequence(entriesB);

  const steps: DiffEntry[] = [];
  const summary = { same: 0, changed: 0, missing: 0, added: 0 };
  let divergentAt: number | undefined;
  const len = Math.max(seqA.length, seqB.length);

  for (let i = 0; i < len; i++) {
    const a = seqA[i];
    const b = seqB[i];
    let entry: DiffEntry;
    if (a && b) {
      const cmp = comparePoints(a, b);
      entry = { step: a.step, kind: a.kind, status: cmp.same ? 'same' : 'changed', detail: cmp.detail };
    } else if (a) {
      entry = { step: a.step, kind: a.kind, status: 'missing', detail: describePoint('A', a) };
    } else {
      entry = { step: b!.step, kind: b!.kind, status: 'added', detail: describePoint('B', b!) };
    }
    if (entry.status !== 'same' && divergentAt === undefined) divergentAt = i;
    summary[entry.status]++;
    steps.push(entry);
  }

  return { steps, divergentAt, summary };
}

// ── Replay ───────────────────────────────────────────────────────────────────

/** Configuration for RERUNNING a recorded run's input with a new, independent runId. */
export interface ReplayRunConfig {
  /** The journal used to read the source run's input AND write the new run (same instance). */
  journal: Journal & JournalReader;
  /** The recorded (base) run whose input will be replayed. */
  runId: string;
  /** The new run's runId (auto-derived if not given). The source run's journal is NOT TOUCHED. */
  newRunId?: string;
  /** The model to use for the new run — this is the point of a regression test (overridable). */
  model: RunDurableArgs['model'];
  /** Overridable tool set (if not given, no tools are passed to the original input). */
  tools?: RunDurableArgs['tools'];
  /** System prompt override (uses the original input's system if not given). */
  system?: string;
  guard?: Guard;
  approvals?: Record<string, boolean>;
  stopWhen?: RunDurableArgs['stopWhen'];
  /** Replay determinism mode (see DurableCtx.replay) — the new run is the first run in its own journal. */
  replay?: 'strict' | 'lenient';
  /**
   * COUNTERFACTUAL memory-off replay: re-run the turn WITHOUT what memory put in. Reads the run's own
   * memory layout (`:memctx.layout`, read with readRunMemoryLayout) and leaves out exactly the rows it
   * proves are memory's — observations, recall, the recent window — and, unless `system` is given, the
   * working memory inside the frozen system text. Rows no memory row accounts for (an input processor's
   * own) stay. This turns "the model must have read it from the recall snippet" from an inference into
   * an experiment: strip the injection, re-ask, diff the answers.
   * Refused, with the reason, whenever the layout does not prove it: no layout (a run recorded before
   * layouts existed), an unaligned or broken one, or a working memory whose place in the system text
   * is not known. Nothing is derived from the counts. A row memory may have put in but whose part the
   * layout cannot tell (`ambiguous`) is kept — and named in the result's `keptAmbiguous`.
   */
  stripMemoryContext?: boolean;
  /** The host vouches for the source run's recorded input (see RunDurableArgs.trustRecordedInput). */
  trustRecordedInput?: boolean;
}

export interface ReplayRunResult {
  newRunId: string;
  result: DurableResult;
  /**
   * A memory-off replay only: positions in the source's input that were kept although memory may have
   * put them in — the layout calls them ambiguous. Absent when there were none, so "memory was left
   * out" is exact only then.
   */
  keptAmbiguous?: number[];
}

let replaySeq = 0;

/**
 * Where a replay's output goes when the caller did not name it — and where a wall clock used to sit.
 *
 * WHAT WAS THERE: `${runId}:replay:${Date.now()}:${replaySeq++}`. The counter gave uniqueness inside
 * one process; `Date.now()` was there for the other axis — two processes (or the same one after a
 * restart) both start their counter at 0, and without the timestamp their first replays of the same
 * run would collide on one id. That was a real concern, and it was answered with the one mechanism
 * §11 forbids outright: a timestamp inside an identity. It also broke outright for a derived source —
 * MEASURED: `run1_<digest>:replay:1789…:0` wears the `run1_` prefix without the shape, so
 * `assertRunIdSafe` refused the replay from inside `runDurable`.
 *
 * WHAT IT IS NOW, and why this answers the multi-process case honestly rather than by hoping:
 * the counter stays, the clock goes, and the JOURNAL breaks the tie. Each candidate seq is checked
 * against `runKeys.input` — the key every run writes before its first model call — and a taken slot
 * is skipped. So the second process finds `#replay-0` occupied and takes `#replay-1`; it does not
 * need to know the first process exists. The module counter survives as a HINT that keeps the common
 * case one read instead of a scan.
 *
 * The residual, stated rather than assumed away: two processes reaching the same free slot in the
 * same instant both take it. What happens then is not silent — they land on ONE runId with the same
 * frozen input, so the second is a replay of the first (the recorded answer comes back) or, if the
 * caller overrode `system`, `strictInput` refuses it with a 409. A replay run is a scratch
 * comparison, not a side effect, so a refusal or a duplicated answer is the cheap end of the error
 * scale — cheap enough that it does not justify a lock, and loud enough that it is not a surprise.
 *
 * TWO REGIMES, like fork and rollover: `#replay-<seq>` inside `run1_` (counted off the BASE, so a
 * replay of a replay is a sibling and never a chain), `:replay:<seq>` outside it — the old spelling
 * minus the timestamp, which is the only part of it that was ever an identity hazard.
 */
async function pickReplayRunId(journal: Journal, runId: string): Promise<string> {
  const base = derivedRunIdBase(runId);
  for (let i = 0; i < 10_000; i++) {
    const seq = replaySeq++;
    const cand = base === undefined ? rerunRunId(runId, 'replay', seq) : `${base}#replay-${seq}`;
    if ((await frozenRequestOf(journal, cand)) === undefined) return cand;
  }
  throw new Error(`@gnldev/durable: replayRun could not find a free replay slot for '${runId}'.`);
}

/**
 * Reads `runId`'s recorded input (`runKeys.input`) and runs it fresh, independently, under a NEW
 * runId (`runDurable`). This is NOT `forkRun`: it doesn't copy prefixes, doesn't replay any step
 * from the journal — it's a brand-new run with overridable model/tool/system. It never writes to
 * or touches the original `runId`'s journal records (only writes under `newRunId`).
 */
export async function replayRun(cfg: ReplayRunConfig): Promise<ReplayRunResult> {
  refuseUnknownNames('replayRun', cfg, REPLAY_RUN_NAMES);
  const { journal, runId, newRunId, model, tools, system, guard, approvals, stopWhen, replay, stripMemoryContext, trustRecordedInput } = cfg;
  // The source's frozen input, as the store holds it (`run_details.input`, with who supplied it).
  const frozen = await frozenRequestOf(journal, runId);
  const input: { prompt?: unknown; messages?: unknown; system?: unknown; origin?: InputOrigin } | undefined = frozen?.hasInput && frozen.input
    ? { ...frozen.input, ...(frozen.origin !== undefined ? { origin: frozen.origin as InputOrigin } : {}) } : undefined;
  if (!input) {
    throw new Error(`@gnldev/durable: no recorded input for runId "${runId}" — cannot replay.`);
  }
  // A replay re-runs the source's recorded input: the same rule as continuing it (run.ts
  // assertRecordedInputUsable), and the new run records the same origin, so a replay cannot launder it.
  if (trustRecordedInput !== true) { const refusal = recordedInputProblem(runId, input); if (refusal) throw refusal; }

  let messages = input.messages as any[] | undefined;
  let recordedSystem = input.system as string | undefined;
  let keptAmbiguous: number[] | undefined;
  if (stripMemoryContext) {
    const rows = memoryRowsOf(await readRunMemoryLayout(journal, runId));
    const refuse = (why: string) => new Error(
      `@gnldev/durable: run "${runId}" cannot be replayed without its memory (:memctx) — ${why}. A memory-off replay strips only what the run's own layout proves memory put in.`,
    );
    if (!rows.known) throw refuse(rows.detail);
    if (!Array.isArray(messages)) throw refuse('its frozen input has no messages');
    if (rows.workingMemory && system === undefined) {
      if (!('span' in rows.workingMemory)) throw refuse(`the working memory's place in the system text is not known ('${rows.workingMemory.status}')`);
      recordedSystem = cutWorkingMemory(typeof input.system === 'string' ? input.system : '', rows.workingMemory.span);
    }
    const memoryRows = new Set(rows.positions);
    messages = messages.filter((_, i) => !memoryRows.has(i));
    if (rows.ambiguous.length) keptAmbiguous = [...rows.ambiguous];
  }

  const dst = newRunId ?? (await pickReplayRunId(journal, runId));
  // A replay re-runs the source's content, so it is the source's owner's run (never the replayer's,
  // and never `unknown`): the same owner every door reads (run-identity.ts).
  const src = await runOwnerOf(journal, runId);
  if (src.state === 'unreadable') throw src.error;

  // An id this function composed (no `newRunId`) is the engine's: marked, so a replay of a background
  // call's run (`task:…`) may begin its copy. A caller's own `newRunId` is judged like any other.
  const replayArgs = {
    runId: dst,
    journal,
    model,
    tools,
    guard,
    approvals,
    stopWhen,
    replay,
    ...(messages ? { messages } : {}),
    ...(input.prompt && !messages ? { prompt: input.prompt } : {}),
    system: system ?? recordedSystem,
    ...(src.state === 'owned' ? { caller: src.owner } : {}),
    ...(input.origin !== undefined ? { origin: input.origin } : {}),
  } as any;
  const result = await runDurable(newRunId === undefined ? minted(replayArgs) : replayArgs);

  return { newRunId: dst, result, ...(keptAmbiguous ? { keptAmbiguous } : {}) };
}

// ── Report skeleton ────────────────────────────────────────────────────────────

/**
 * Optional function producing a score from a diff result. The concrete Scorer type is defined in
 * the evals package (@gnldev/evals -> @gnldev/durable dependency is one-directional); only a loose
 * interface is given here.
 */
export type RegressionScorer = (diff: RunDiff) => unknown | Promise<unknown>;

export interface RegressionReportOptions {
  scorer?: RegressionScorer;
}

export interface RegressionReport {
  baseRunId: string;
  newRunId: string;
  diff: RunDiff;
  /** undefined if `opts.scorer` isn't given — scoring is entirely opt-in. */
  score?: unknown;
}

/**
 * A thin report skeleton around `diffRuns`: diffs the base/new run, runs `scorer` on the diff if
 * given. Scoring logic is NOT here — the evals side supplies `scorer`.
 */
export async function regressionReport(
  reader: JournalReader,
  baseRunId: string,
  newRunId: string,
  opts?: RegressionReportOptions,
): Promise<RegressionReport> {
  refuseUnknownNames('regressionReport', opts, REGRESSION_REPORT_NAMES);
  const diff = await diffRuns(reader, baseRunId, newRunId);
  const score = opts?.scorer ? await opts.scorer(diff) : undefined;
  return { baseRunId, newRunId, diff, score };
}
