// "fork a run" and "hand a run over to its next period" (§8), ONCE for every store, over the in-transaction statements
// of one engine family (`LineageTx`: sql.ts for Postgres, MySQL, MariaDB and SQLite; mongo.ts for MongoDB). The path
// decides; the engine family only binds and runs the statements.
//
// THE FORK, in separate transactions, as today's writes are separate (`time-travel.ts:304-384`):
//   (1) THE SOURCE, a plain read: absent → refused (`inheritRunOwner`'s message), `compensated_at` set → refused
//       (`assertNotCompensated`); nothing written.
//   (2) THE BIRTH FIRST, one transaction: the owner's marks, THE TOMBSTONE CHECK on the fork's id, ONE first-wins insert
//       of a BIRTH RECORD (`admitted_at` NULL, `started_by = 'fork'`, `forked_from_run_id`, the SOURCE's owner, its own
//       request root), the count and the feed. A LOST insert reads the winner's owner back: one the source's owner may
//       not act on refuses, nothing written; else the copy goes on into the existing run (PL59i).
//   (3) THE COPY, one transaction per copied row, in the source's order (its `ord`): the fork's `runs` row `FOR UPDATE`,
//       the row's FIRST-WINS insert (a second fork into the same id finds the rows already copied, inserts the missing
//       ones and so FINISHES the copy), and only when it inserted: `next_ord + 1` as the row's `ord`, the run counters
//       and the loop chain seeded from the row (`seedFromHistory`, `limits.ts:784-830`), a request-window mirror's ROW
//       copied whole into the fork's own request window (W28, T-FORK), the feed LAST.
//   (4) THE REQUEST: the source's `run_details` copied (`input`, `memory_layout` with it, the request's fields and
//       `input_at`; `created_at` the insert's), and the unresumed fork's `thread_id`, `entity_name`, `kind`.
//
// THE HANDOFF (`rollover.ts:186-304`): the candidate, the decided handoff, the source and the developer's seed with no
// row held, THE BIRTH (a birth record and its `run_details` in one transaction; a lost birth refuses a caller who may
// not act on the winner BEFORE any marker or message), THE MARKER (first wins on `rolled_over_to`), the winner's seed.
import { CompensatedRunError } from '../../compensation.js';
import { UNKNOWN, decideRunAccess, runOwnerRefusal } from '../../run-identity.js';
import type { Caller } from '../../identity-types.js';
import { usageAndCostFromModelValue, type RunCostOptions } from '../../cost.js';
import { ownerOfRow, tombstoneAnswer } from '../admission/rules.js';
import { refuseMarked } from '../admission/sql.js';
import type { RunKind } from '../../run-identity.js';
import type { StartedBy } from '../admission/types.js';
import type { OwnerMarks, TombstoneCheck } from '../owners/types.js';
import { moneyOfUsd } from '../steps/rules.js';
import { nextChain } from '../tool-calls/rules.js';
import type { CallState, LoopChain } from '../tool-calls/types.js';
import type { Money } from '../values.js';
import { forkCallId, seedOfCall } from './rules.js';
import type { ForkResult, ForkRunInput, IdCandidates, RolloverInput, RolloverResult } from './types.js';
import type { RunEntry } from '../steps/types.js';

/** The source run as a birth from it reads it (plain). */
export interface SourceRun {
  readonly ownerKind: string;
  readonly subjectId: string | null;
  readonly compensated: boolean;
  readonly kind: RunKind | null;
  readonly startedBy: StartedBy;
  readonly parentRunId: string | null;
  readonly requestRootId: string;
  readonly familyRootId: string;
  readonly threadId: string | null;
  readonly entityName: string | null;
  readonly rolledOverTo: string | null;
  readonly ownerRecorded: boolean;
  readonly hasDetails: boolean;
}

/** A model step of the source the fork may copy. */
export interface PlanStep { readonly stepKey: string; readonly ord: number; readonly payload: unknown }
/** A call of the source the fork may copy (its stored columns that select it and seed the counters). */
export interface PlanCall {
  readonly callId: string;
  readonly toolCallId: string;
  readonly toolName: string;
  /** The call's address in the source; the fork's is the same with the fork's run id in front (`addressIn`). */
  readonly callAddress: string;
  readonly dedupe: 'call' | 'args';
  /** Lower-case hex, or null. */
  readonly argsHash: string | null;
  readonly ord: number;
  readonly state: CallState;
  readonly delegation: boolean;
  readonly sideEffect: boolean;
  /** The mirror's window (`source_*`), or null for a call-mode call. */
  readonly source: { readonly scopeKind: string; readonly scopeId: string; readonly toolName: string; readonly keyHash: string } | null;
}

/** A birth record's columns beyond admission's new row (`newRunValues`). */
export interface BirthValues {
  readonly kind: RunKind | null;
  readonly startedBy: StartedBy;
  readonly entityName: string | null;
  readonly parentRunId: string | null;
  readonly requestRootId: string;
  readonly familyRootId: string;
  readonly threadId: string | null;
  readonly owner: Caller;
  readonly forkedFrom?: string;
  readonly rolledFrom?: string;
  readonly ownerRecorded: boolean;
  /** The birth is the run's start (a stand-alone workflow's entry): ADMITTED in its own insert (`admitted_at`, epoch 1), never `pending`. */
  readonly admitted?: boolean;
}

/** What one copied row adds to the fork's `runs` row. */
export interface Seeds {
  readonly ord: number;
  readonly model?: { readonly inputTokens: number; readonly outputTokens: number; readonly totalTokens: number; readonly cost: Money };
  readonly call?: { readonly succeeded: boolean; readonly chain?: LoopChain };
}

/** The fork's `runs` row under its lock. */
export interface LockedRun { readonly nextOrd: number; readonly requestRootId: string; readonly chain: LoopChain }

/** The in-transaction statements of one engine family. */
export interface LineageTx {
  marks(subjectId: string | undefined): Promise<OwnerMarks>;
  tombstone(runId: string, adoptedRoot: boolean): Promise<TombstoneCheck>;
  /** The run's row and whether its `run_details.input` is set (plain, in the transaction). */
  present(runId: string): Promise<{ readonly hasInput: boolean } | undefined>;
  insertBirth(runId: string, b: BirthValues): Promise<'inserted' | 'existed'>;
  /** A stand-alone workflow's birth: its `run_details` row with the input's digest (`input_hash`, form `json`), first wins. */
  insertBirthDetails(runId: string, inputHash: Buffer): Promise<void>;
  /** The run's owner columns, read back after a lost insert. */
  owner(runId: string): Promise<{ readonly ownerKind: string; readonly subjectId: string | null }>;
  /** A birth's status count (`pending` for a birth record, `completed` for an admitted birth) and nothing else. */
  countBirth(runId: string, admitted?: boolean): Promise<void>;
  /**
   * A BIRTH RECORD ADMITTED by the run's start (a stand-alone workflow begun on a record opened ahead of it: a fire, a
   * fork): `admitted_at` set, `ended_at` cleared, `attempt_epoch + 1`, `kind` once, the count `pending → completed`, only
   * while the row is unadmitted with no outcome; false when it was not such a row.
   */
  admitBirth(runId: string, kind: RunKind): Promise<boolean>;
  /** "record a run's change for Studio's live feed", the transaction's last write. */
  feed(runId: string): Promise<void>;
  /** The run's `runs` row `FOR UPDATE`. */
  lockRun(runId: string): Promise<LockedRun | undefined>;
  /** A model step of the source inserted under the fork, first wins on its key, with `ord` and `estimate_charged = true`. */
  copyStep(sourceRunId: string, stepKey: string, forkId: string, ord: number): Promise<boolean>;
  /** A call of the source inserted under the fork as `forkCall`, first wins; a request-window mirror's `source_*` repointed at the fork. */
  copyCall(call: PlanCall, sourceRunId: string, forkId: string, forkCall: string, root: string, ord: number): Promise<boolean>;
  /** W28: the source's request-window ROW (read shared; MongoDB its fence write) upserted whole as the fork's; false when absent. */
  copyRow(source: NonNullable<PlanCall['source']>, forkId: string): Promise<boolean>;
  /** The copied row's seeds and `next_ord` on the fork's row. */
  seed(forkId: string, s: Seeds): Promise<void>;
  /** The source's `run_details` copied first-wins as the fork's (`created_at` the insert's); the unresumed fork's list columns. */
  copyRequest(sourceRunId: string, forkId: string, src: SourceRun): Promise<boolean>;
  /** The next period's `run_details`, first wins: the seed, the source's request fields and limit columns. */
  insertPeriodRequest(runId: string, sourceRunId: string, input: unknown, hash: { hash: string | Uint8Array; form: string }): Promise<void>;
  /** THE MARKER: `rolled_over_to = :born WHERE rolled_over_to IS NULL`; its row count. */
  mark(sourceRunId: string, born: string): Promise<number>;
  /** The source's `rolled_over_to` (undefined: no row). */
  markerOf(sourceRunId: string): Promise<string | null | undefined>;
}

/** The plain reads and the transactions of one engine family. */
export interface LineageEngine {
  source(runId: string): Promise<SourceRun | undefined>;
  exists(runId: string): Promise<boolean>;
  plan(sourceRunId: string): Promise<{ readonly steps: readonly PlanStep[]; readonly calls: readonly PlanCall[] }>;
  /** `run_details.input` as stored (undefined: none). */
  input(runId: string): Promise<unknown>;
  tx<T>(label: string, fn: (t: LineageTx) => Promise<T>): Promise<T>;
}

const ownerOf = (orgId: string, s: { ownerKind: string; subjectId: string | null }): Caller => ownerOfRow(orgId, s.ownerKind, s.subjectId);

async function pick(e: Pick<LineageEngine, 'exists'>, candidates: IdCandidates | undefined, what: string): Promise<string> {
  if (!candidates) throw new TypeError(`@gnldev/durable: ${what} needs an id or the engine's candidates.`);
  for (let n = 1; ; n++) {
    const c = candidates(n);
    if (c === undefined) throw new Error(`@gnldev/durable: ${what} could not find a free id (every candidate is taken).`);
    if (!(await e.exists(c))) return c;
  }
}

/** A lost birth: the winner's owner, refused when the source's owner may not act on it. */
async function lostBirth(t: LineageTx, orgId: string, runId: string, sourceOwner: Caller): Promise<void> {
  const winner = ownerOf(orgId, await t.owner(runId));
  if (decideRunAccess({ state: 'owned', owner: winner, kind: 'other', recorded: true }, sourceOwner) === 'deny') throw runOwnerRefusal(runId, winner, sourceOwner);
}

/**
 * THE BIRTH of a BIRTH RECORD in its caller's transaction (the statements of "fork a run" (2), also a workflow fork's and
 * a stand-alone workflow's entry): the owner's marks, THE TOMBSTONE CHECK on the id, ONE first-wins insert, then the
 * count and the feed; a LOST insert reads the winner's owner back and refuses an owner who may not act on it (`lost`:
 * the caller goes on into the winner's run). `extra` runs after the insert that won, before the feed.
 */
export async function birthIn(t: LineageTx, orgId: string, runId: string, b: BirthValues, extra?: () => Promise<void>): Promise<'born' | 'lost'> {
  const subjectId = b.owner.kind === 'user' ? b.owner.id : undefined;
  const marks = await t.marks(subjectId);
  refuseMarked(orgId, marks, subjectId);
  tombstoneAnswer(runId, await t.tombstone(runId, marks.organization?.adoptedRoot ?? false), false, false);
  if ((await t.insertBirth(runId, b)) === 'existed') { await lostBirth(t, orgId, runId, b.owner); return 'lost'; }
  await t.countBirth(runId, b.admitted === true);
  if (extra) await extra();
  await t.feed(runId);
  return 'born';
}

/** The first free id of `candidates` (the engine's id choice for a fork with no id). */
export async function freeId(e: Pick<LineageEngine, 'exists'>, candidates: IdCandidates | undefined, what: string): Promise<string> {
  return pick(e, candidates, what);
}

/** The tool-call parts a kept model step's content names (today's `content` only, `time-travel.ts:327-331`). */
function partsOf(payload: unknown): { toolCallId: string; toolName: string; input: unknown }[] {
  const content = (payload as { content?: unknown } | null | undefined)?.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((p: any) => (p?.type === 'tool-call' && p.toolCallId ? [{ toolCallId: String(p.toolCallId), toolName: p.toolName, input: p.input }] : []));
}

const modelSeed = (payload: unknown, costs: RunCostOptions | undefined): NonNullable<Seeds['model']> => {
  const u = usageAndCostFromModelValue(payload, costs);
  return { inputTokens: u?.inputTokens ?? 0, outputTokens: u?.outputTokens ?? 0, totalTokens: u?.totalTokens ?? 0, cost: moneyOfUsd(u?.costUsd ?? 0) };
};

export async function forkPath(e: LineageEngine, orgId: string, i: ForkRunInput & { sourceRunId: string; step: number }): Promise<ForkResult> {
  // (1) THE SOURCE.
  const src = await e.source(i.sourceRunId);
  if (src?.compensated) throw new CompensatedRunError(i.sourceRunId);
  const forkId = i.newRunId ?? await pick(e, i.candidates, 'forkRun');
  if (!src) throw new Error(`@gnldev/durable: run '${i.sourceRunId}' does not exist — nothing to derive '${forkId}' from.`);
  const owner = ownerOf(orgId, src);
  // (2) THE BIRTH FIRST.
  if (i.gate) await i.gate(forkId);
  await e.tx('lineage.forkBirth', (t) => birthIn(t, orgId, forkId, {
    kind: null, startedBy: 'fork', entityName: null, parentRunId: null, requestRootId: forkId, familyRootId: forkId, threadId: null, owner,
    forkedFrom: i.sourceRunId, ownerRecorded: !(src.hasDetails && !src.ownerRecorded),
  }));
  // (3) THE COPY.
  const plan = await e.plan(i.sourceRunId);
  const keep = [...plan.steps].sort((a, b) => a.ord - b.ord).slice(0, Math.max(0, i.step));
  const byToolCall = new Map(plan.calls.filter((c) => c.dedupe === 'call').map((c) => [c.toolCallId, c] as const));
  const byArgs = new Map(plan.calls.filter((c) => c.dedupe === 'args' && c.argsHash !== null).map((c) => [`${c.toolName}\0${c.argsHash}`, c] as const));
  const calls = new Map<string, PlanCall>();
  for (const s of keep) {
    for (const p of partsOf(s.payload)) {
      const call = byToolCall.get(p.toolCallId);
      if (call) calls.set(call.callId, call);
      const args = byArgs.get(`${p.toolName}\0${i.argsHashOf(p.toolName, p.input)}`);
      if (args) calls.set(args.callId, args);
    }
  }
  type Copy = { ord: number; step?: PlanStep; call?: PlanCall };
  const copies: Copy[] = [...keep.map((step) => ({ ord: step.ord, step })), ...[...calls.values()].map((call) => ({ ord: call.ord, call }))].sort((a, b) => a.ord - b.ord);
  for (const c of copies) {
    await e.tx('lineage.forkCopy', async (t) => {
      const run = await t.lockRun(forkId);
      if (!run) return; // the fork was deleted part-way: nothing more is copied into it
      const ord = run.nextOrd + 1;
      if (c.step) {
        if (!(await t.copyStep(i.sourceRunId, c.step.stepKey, forkId, ord))) return;
        await t.seed(forkId, { ord, model: modelSeed(c.step.payload, i.costs) });
      } else {
        const call = c.call!;
        if (!(await t.copyCall(call, i.sourceRunId, forkId, forkCallId(forkId, call.callId), run.requestRootId, ord))) return;
        if (call.source?.scopeKind === 'request') await t.copyRow(call.source, forkId);
        const s = seedOfCall(call);
        await t.seed(forkId, { ord, call: { succeeded: s.succeeded, ...(s.chains ? { chain: nextChain(run.chain, call.toolName, call.argsHash ?? '', call.state) } : {}) } });
      }
      await t.feed(forkId);
    });
  }
  // (4) THE REQUEST.
  if (src.hasDetails) {
    await e.tx('lineage.forkRequest', async (t) => {
      if (!(await t.lockRun(forkId))) return;
      if (await t.copyRequest(i.sourceRunId, forkId, src)) await t.feed(forkId);
    });
  }
  return { newRunId: forkId, copiedModel: keep.length, copiedTool: calls.size };
}

/** THE TOMBSTONE CHECK at a period's birth (§8 "hand a run over" (4); `refuseSweptRunId`, `run-identity.ts:396`). */
function periodTombstone(runId: string, check: TombstoneCheck, row: { hasInput: boolean } | undefined): void {
  // An id whose row exists with its input set passes (a stale tombstone does not outvote a record that answers); an id
  // whose row exists without one is judged by its own rows only; a root-scope row refuses only an id with no row.
  if (row?.hasInput) tombstoneAnswer(runId, check, true, false);
  else if (row) tombstoneAnswer(runId, { ...(check.own ? { own: check.own } : {}) }, false, false);
  else tombstoneAnswer(runId, check, false, false);
}

const messagesOf = (input: unknown): unknown[] => {
  const m = (input as { messages?: unknown } | null | undefined)?.messages;
  return Array.isArray(m) ? m : [];
};

export async function rolloverPath(e: LineageEngine, orgId: string, i: RolloverInput & { sourceRunId: string }, readRun: (runId: string) => Promise<RunEntry[]>): Promise<RolloverResult> {
  // (1) THE CANDIDATE.
  const candidate = i.newRunId ?? await pick(e, i.candidates, 'rolloverRun');
  // (2) THE DECIDED HANDOFF.
  const before = await e.source(i.sourceRunId);
  const decided = before?.rolledOverTo ?? undefined;
  if (decided !== undefined && (await e.exists(decided))) {
    const msgs = messagesOf(await e.input(decided));
    return { newRunId: decided, seededMessages: msgs.length, messages: msgs };
  }
  // (3) THE SOURCE, then the developer's seed with no row held, then its owner.
  const entries = await readRun(i.sourceRunId);
  const input = await e.input(i.sourceRunId);
  if (entries.length === 0 && input === undefined) throw new Error(`@gnldev/durable: rolloverRun — no journal record for '${i.sourceRunId}' (no state found to hand over).`);
  const seed = await i.seed({ runId: i.sourceRunId, entries, input });
  const src = await e.source(i.sourceRunId);
  const owner: Caller = src ? ownerOf(orgId, src) : UNKNOWN;
  const kept = (input && typeof input === 'object' ? input : {}) as { system?: unknown; actor?: unknown; origin?: unknown };
  const frozen = {
    messages: [...seed.messages], ...(kept.system !== undefined ? { system: kept.system } : {}),
    ...(kept.actor !== undefined ? { actor: kept.actor } : {}), ...(kept.origin !== undefined ? { origin: kept.origin } : {}),
  };
  // (4) THE BIRTH, of the decided id when it has no row, else of the candidate.
  const born = decided ?? candidate;
  if (i.gate) await i.gate(born);
  await e.tx('lineage.rolloverBirth', async (t) => {
    const subjectId = owner.kind === 'user' ? owner.id : undefined;
    const marks = await t.marks(subjectId);
    refuseMarked(orgId, marks, subjectId);
    periodTombstone(born, await t.tombstone(born, marks.organization?.adoptedRoot ?? false), await t.present(born));
    const won = await t.insertBirth(born, {
      kind: src?.kind ?? null, startedBy: src?.startedBy ?? 'direct', entityName: src?.entityName ?? null, parentRunId: src?.parentRunId ?? null,
      requestRootId: src?.requestRootId ?? born, familyRootId: src?.familyRootId ?? born, threadId: src?.threadId ?? null, owner, rolledFrom: i.sourceRunId, ownerRecorded: true,
    });
    if (won === 'existed') return lostBirth(t, orgId, born, owner);
    await t.insertPeriodRequest(born, i.sourceRunId, frozen, seed.inputHash);
    await t.countBirth(born);
    await t.feed(born);
  });
  // (5) THE MARKER, only when (2) found none.
  let newRunId = born;
  if (decided === undefined) {
    newRunId = await e.tx('lineage.rolloverMarker', async (t) => {
      if (!(await t.lockRun(i.sourceRunId))) return born; // the source was deleted: no marker is written on it (PL53f)
      if ((await t.mark(i.sourceRunId, born)) === 1) { await t.feed(i.sourceRunId); return born; }
      return (await t.markerOf(i.sourceRunId)) ?? born;
    });
  }
  // (6) The winner's seed.
  const msgs = messagesOf(await e.input(newRunId));
  return { newRunId, seededMessages: msgs.length, messages: msgs };
}
