// CONVERSATION AND MEMORY (plan A15d; design §3b P15 "the upgrade of package 6's data" (C16, C11, MB7, MB15, MC1, MC5,
// MD2, TA4, TA8, PL95e, PL108d, PL108 minor 10), §3b.1, §3b.2, §9g.3 (3) THE ROOT'S THREADS UNDER AN `org:` ID AT THE
// UPGRADE (U-5, PL115c, PL117c)), the step `legacy-threads`, after `legacy-runs` (a thread's owner and each batch's run
// are read from the moved `runs`). WHICH THREADS (MB15): every id of the renamed `gnl_threads`, and every thread id
// that only memory names (messages, batches, observations, an observation's vector), each read by its key; and every
// thread 0.18's gate knew without memory (an owner record, a seen mark, the moved runs on it: `gateThreads`; P15: a thread known by its runs alone gets its row, its owner derived as below,
// underivable → staff's, closed). Per thread:
//   - THE PLACE (U-5): a physical id `org:<o>:<t>` is asked today's `reservedThreadVerdict` (`erase.ts:166-174`): an
//     owner record the organization wrote → the organization's thread `t`; else (an id no organization's view can
//     produce, a root record the root wrote, or UNDECIDED) the ROOT's, under `legacy-<id>` (today's default `rename`,
//     `memory/src/migrate.ts:129`), the undecided listed. A `legacy-<id>` already held stops the step before it writes
//     anything, naming the thread and today's way out. Any other id is the root's thread of that id.
//   - THE OWNER (P15 THE OWNER FIRST, today's `threadOwnerOf`, `thread-owner.ts:80-117`, and §3 THE OWNER RECORD'S
//     READERS): the owner record names a person → `user`; a record without one, not staff's, over a thread row whose
//     `resource_id` names a person → that person (today's write-back, `:86-91`); a staff record → `staff` (its
//     `backfilled`/`underivable` flags); an `ownerKind: 'unknown'` record or the seen mark → `anonymous`; a `{ at }`
//     record → `unnamed`. No record: the row's `resource_id`; the seen mark; else (only while the scope's
//     `thread:records:v1` is absent, `:102`) the runs on the thread by today's `verdictOfRuns` (one person → hers,
//     backfilled; all born `unknown` under a versioned record → anonymous; else staff, underivable); else anonymous
//     (today `exists: false`: the first caller claims it).
//   - THE BATCHES (THE OWNER RULE, MC1): a run's half (`mem-appended:<run>`, `mem-user-appended:<run>`, `run.ts:2953`)
//     is a `turn` batch `[f, t)` → `(f + 1, t)` (an empty one `(f + 1, f)`, MB13); NOT carried, with its messages, when
//     the thread names a person and the batch's run exists and names another, or the thread is closed (staff,
//     underivable) and the run names a person (counted). Any other key is an `import`, no range, `finished_at` its time.
//   - THE MESSAGES: `seq + 1`, `run_id` from the turn batch holding it, `content` the message as today reads it
//     (superjson), `created_at` its `ts`; `next_seq` the highest old `seq` + 2 (1 for none).
//   - THE OBSERVATIONS (U-7, MC5, MD2, TA4, TA8): one row per array entry, `pos` = index + 1, `om_next_pos` the array's
//     length; the id's number as `seq` (a later duplicate, or an id with no number, renumbered above its level's
//     highest, in array order, counted); ranges and level-0 `source_ids` + 1; level-1 `source_ids` today's ids, each
//     resolved to the row it named (the latest of that id before it in the array) and written with that row's number;
//     `om_observed_seq` = min(observedSeq + 1, next_seq − 1) (a clamp counted); each builder counter lifted above its
//     level's highest carried number (counted); `vector_state` `done` when its vector is carried, else `pending`.
//   - THE OBSERVATION VECTORS (PL108 minor 10): the thread's vector `om:<t>:<level>:<n>` (an organization's under its
//     `org:<o>:` id) becomes the row's vector, `thread_id` set, no owner, namespace NULL in an organization (else as
//     stored), `source = 'om'`; of a renumbered pair, the vector goes to the row whose text it holds (its metadata's
//     `obsId` rewritten to the row's id); one that neither row's text matches is dropped (counted, both rows `pending`).
//   - THE EMBEDDING MEMOS (IN5; design §4.3 `steps`): today's `om:<t>:proc:vec:<level>:<n>` (`durableProcessorStep` under
//     the thread's `om:<t>` run id, `memory/src/agent-memory.ts:758-761`; an organization's under its `org:<o>:` key)
//     becomes the thread-owned `steps` row `proc:vec:<level>:<n>` (`owner_kind = 'thread'`, kind `processor`,
//     `succeeded`), its number as stored (a memo is keyed by the number its embed was asked under), its payload today's
//     stored text as it is (PL132).
//   - ORPHAN OBSERVATION VECTORS: an observation's vector (`metadata.source = 'observational-memory'`) that no observation
//     of its thread names (its observation gone) is not carried; it is listed by its 0.18 id.
//   - THE TAINT: `thread:<t>:taint` (`taint.ts:40`) → `taint_*`; `thread:<t>:taintProv` → `taint_prov` (the hashes),
//     `taint_prov_overflow`.
//   - THE JOURNAL-KEPT MEMORIES (C11, P15's last lines): `BasicMemory`'s log `mem:<t>:messages` (`memory.ts:572-579`) and
//     `SemanticMemory`'s `sem:<t>:log` (`rag/src/semantic-memory.ts:79-133`), each read as today's `readJournalLogDated`
//     reads it, become the thread's messages in log order after its table messages, with no batch (`run_id` NULL,
//     `created_at` the append's time, else the upgrade's); `mem:<t>:working` becomes the thread-scope `working_memory`
//     row unless the thread's working memory has a row in `gnl_working_memory` (`legacy-working-memory` carries that one;
//     the journal value is listed). Such a thread's place is its key's scope (an organization's journal key is that
//     organization's). With no owner evidence, a journal-kept thread with messages is staff's and closed, as today
//     (`thread-owner.ts:113-115`: a memory that cannot name owners holds history nobody owns). An organization's
//     journal-kept memory whose physical id `org:<o>:<t>` U-5 places in the root (`legacy-org:<o>:<t>`, the memory
//     tables or the root's journal name the same id) is still the organization's own thread `t` (owner ruling
//     2026-12-10): carried as any organization's thread from the organization's records alone (its owner, seen mark,
//     runs, counters, memos and taint; none of the root's rows), so a person's erasure reaches and names it. Nothing
//     merges: the root's thread is the separate `legacy-org:<o>:<t>` (with no owner evidence still staff's and closed).
//   - THE DROPPED KEYS: a thread's journal key the design does not carry but whose value holds a person's text or id is
//     recorded with its moved keys (moved-keys.ts), so `legacy-journal-delete` deletes it: nothing after the upgrade
//     reads `gnl_run_journal`, so no erasure could reach it there. They are the observer's and reflector's memos
//     `om:<t>:proc:observe:<n>` / `om:<t>:proc:reflect:<n>` (their text is the observation the rows carry; the builder
//     counters are lifted over them, so no builder replays them), a journal-kept working memory the thread's table row
//     wins over (listed in `journalWorkingNotCarried`), and, of a thread placed in its organization, the ROOT's owner
//     record and seen mark under its `org:` id (0.18's backfill of a refused root request; the organization's record
//     decides, listed in `droppedRootRecords`).
// RESUMABLE: one transaction per thread (the row first wins, then its batches, observations and vectors first wins),
// then its messages by pages of LEGACY_PAGE, one transaction each, first wins on the message key.
import { randomUUID } from 'node:crypto';
import { deserialize } from '../../serialize.js';
import { parseOrganizationKey } from '../../organization.js';
import { OBSERVATION_VECTOR_KEY } from '../../storage.js';
import { OM_VECTOR_SOURCE } from '../../memory.js';
import type { Engine } from '../port.js';
import { displayMillis, exactTime, type ExactTime } from '../time.js';
import { insertRowsMongo, insertRowsSql, type Cell, type PlannedRow } from './calls.js';
import { carriedTime, scopeOf, scopedKey } from './carry.js';
import { readJournalLogDated } from './journal-log.js';
import { relationsOfInput } from '../../journal.js';
import { journalValue, legacyFirstKeys, legacyRows, legacyTableExists, readLegacyRange, LEGACY_PAGE, type LegacyRow } from './legacy.js';
import { recordMovedMongo, recordMovedSql } from './moved-keys.js';

export interface ThreadsReport {
  readonly threads: number;
  /** Threads whose row an earlier call (before a kill) wrote. */
  readonly existed: number;
  /** Of `threads` + `existed`: the threads no memory names (only the gate's records and the runs, P15), each given its row with its derived owner. */
  readonly runThreads: number;
  readonly messages: number;
  readonly batches: number;
  readonly observations: number;
  readonly observationVectors: number;
  /** U-5: root threads under an `org:` id kept in the root scope as `legacy-<id>`, by 0.18 id. */
  readonly legacyRenamed: readonly string[];
  /** U-5: of those, the UNDECIDED ones (no record says whose they are). */
  readonly undecided: readonly string[];
  /** THE OWNER RULE: the batches not carried (another person's run, or a person's run on a closed thread). */
  readonly droppedBatches: number;
  readonly droppedMessages: number;
  /** MC5 (a): threads whose observed position was clamped to the highest remaining message. */
  readonly clampedObserved: readonly string[];
  /** MC5 (b): observations renumbered (a duplicate, or an id with no number). */
  readonly renumbered: number;
  /** MD2: builder counters lifted above the carried observations. */
  readonly liftedCounters: number;
  /** PL108 minor 10: observation vectors no row could be attributed (dropped), by 0.18 id. */
  readonly droppedVectors: readonly string[];
  /** Observation vectors whose thread's observations name none of them (not carried), by 0.18 id. */
  readonly orphanVectors: readonly string[];
  /** IN5: the embedding memos carried into thread-owned `steps`. */
  readonly vectorMemos: number;
  /**
   * Journal-kept working memories not carried: the thread's `gnl_working_memory` row is (by `legacy-working-memory`).
   * The journal value is DROPPED (THE DROPPED KEYS), by 0.18 thread id.
   */
  readonly journalWorkingNotCarried: readonly string[];
  /** THE DROPPED KEYS: the observer's and reflector's memos (`om:<t>:proc:observe|reflect:<n>`) dropped from the journal. */
  readonly droppedBuilderMemos: number;
  /** THE DROPPED KEYS: the ROOT's owner records and seen marks of a thread placed in its organization, dropped, by 0.18 key. */
  readonly droppedRootRecords: readonly string[];
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const readSuper = (v: unknown): unknown => { if (typeof v !== 'string') return undefined; try { return deserialize(v); } catch { return undefined; } };
const readJson = (v: unknown): unknown => { if (typeof v !== 'string') return v ?? undefined; try { return JSON.parse(v); } catch { return undefined; } };

// ── THE PLACE (U-5) ─────────────────────────────────────────────────────────────────────────────

export interface ThreadPlace {
  /** The 0.18 physical id (the memory tables' `thread_id`). */
  readonly physical: string;
  readonly orgId: string;
  readonly threadId: string;
  /** The thread id the runs and the journal keys name it by in its scope. */
  readonly scopeId: string;
  readonly verdict: 'plain' | 'organization' | 'root' | 'undecided';
}

const has = async (engine: Engine, key: string): Promise<boolean> => (await readLegacyRange(engine, 'run_journal', key, true)).length > 0;

/** The place of a 0.18 thread id (U-5, today's `reservedThreadVerdict`, `erase.ts:166-174`). */
export async function placeOfThread(engine: Engine, physical: string): Promise<ThreadPlace> {
  if (!physical.startsWith('org:')) return { physical, orgId: '', threadId: physical, scopeId: physical, verdict: 'plain' };
  const shaped = parseOrganizationKey(physical);
  if (shaped && (await has(engine, scopedKey(shaped.orgId, `thread:${shaped.rest}:owner`)))) {
    return { physical, orgId: shaped.orgId, threadId: shaped.rest, scopeId: shaped.rest, verdict: 'organization' };
  }
  let verdict: 'root' | 'undecided' = 'undecided';
  if (!shaped) verdict = 'root';
  else {
    const [rec] = await readLegacyRange(engine, 'run_journal', `thread:${physical}:owner`, true);
    const v = rec ? journalValue(rec) : undefined;
    if (rec && v !== null && obj(v)?.backfilled !== true) verdict = 'root';
  }
  return { physical, orgId: '', threadId: `legacy-${physical}`, scopeId: physical, verdict };
}

// ── THE PLAN (pure) ─────────────────────────────────────────────────────────────────────────────

export interface RunOwner {
  readonly ownerKind: string; readonly subjectId: string | null; readonly ownerRecorded: boolean;
  /** The run's `created_at` and `last_activity_at` in milliseconds (a thread no memory names takes its times from its runs). */
  readonly createdMs?: number; readonly lastMs?: number;
  /**
   * The person 0.18's run list named for a run whose moved row names none (its `:input`'s `resourceId`, stamped or not,
   * `journal.ts` `relationsOfInput`): what today's derivation from runs reads (`writeThreadRecords`' tally), so a 0.6
   * run's unstamped record (its run staff's by U-3) still names its thread's owner, as 0.18's `thread-records` did.
   */
  readonly listedSubject?: string | null;
}

export interface ThreadInput {
  readonly place: ThreadPlace;
  readonly row?: { resourceId: string | null; title: string | null; parentThreadId: string | null; metadata: unknown; createdAt: number; updatedAt: number };
  /** The owner record's value (`undefined`: none). */
  readonly ownerRec: unknown;
  readonly seen: boolean;
  /** The scope's `thread:records:v1` mark is there (today the runs are then not read, `thread-owner.ts:102`). */
  readonly recordsMarked: boolean;
  readonly runsOnThread: readonly RunOwner[];
  readonly messages: ReadonlyArray<{ seq: number; role: string; text: string | null; embedding: unknown; metadata: unknown; ts: number; message: unknown }>;
  readonly batches: ReadonlyArray<{ batchKey: string; from: number; to: number; ts: number }>;
  /** The batches' runs in the new store (absent: the run is gone). */
  readonly batchRuns: ReadonlyMap<string, RunOwner>;
  readonly observations: readonly unknown[];
  readonly om: { readonly observedSeq?: number; readonly observeSeq?: number; readonly reflectSeq?: number };
  /** The thread's observation vectors by their 0.18 id. */
  readonly vectors: ReadonlyMap<string, LegacyRow>;
  readonly taint: unknown;
  readonly taintProv: unknown;
  /** IN5: the thread's embedding memos (`proc:vec:<level>:<n>`, the stored text, the row's time). */
  readonly vecMemos?: ReadonlyArray<{ readonly rest: string; readonly text: string; readonly createdAt: number }>;
  /** The journal-kept memories' messages, in log order (see the file's head). */
  readonly journalMessages: ReadonlyArray<{ message: unknown; text: string | null; embedding: unknown; metadata: unknown; ts: number | null }>;
  /** A journal-kept memory names this thread (its memory cannot name owners). */
  readonly journalKept: boolean;
  /**
   * Journal-kept only by ANOTHER scope's memory (a root `legacy-<id>` whose id an organization's journal-kept memory
   * names, owner ruling 2026-12-10): that history counts as this thread's for its owner (staff's, closed, absent other
   * evidence), though none of it is read into this place.
   */
  readonly journalElsewhere?: boolean;
  /** `mem:<t>:working`, when it is carried here. */
  readonly journalWorking?: unknown;
  /** Its write time (the journal row's). */
  readonly journalWorkingAt?: number;
  /** The upgrade's clock, for a thread with no time of its own. */
  readonly nowMs: number;
}

export interface ThreadPlan {
  readonly thread: PlannedRow;
  /** The batches, given the row's incarnation (first wins keeps an earlier call's). */
  readonly batches: (incarnation: string) => PlannedRow[];
  readonly messages: PlannedRow[];
  readonly observations: PlannedRow[];
  readonly vectors: PlannedRow[];
  /** IN5: the thread-owned embedding memo steps. */
  readonly steps: PlannedRow[];
  /** The journal-kept working memory's row. */
  readonly working?: PlannedRow;
  readonly report: { droppedBatches: number; droppedMessages: number; clamped: boolean; renumbered: number; lifted: number; droppedVectors: string[] };
}

type Owner = { kind: 'user' | 'staff' | 'anonymous' | 'unnamed'; subject: string | null; backfilled: boolean; underivable: boolean };

/** THE OWNER (see the file's head). */
export function ownerOfThread(i: Pick<ThreadInput, 'row' | 'ownerRec' | 'seen' | 'recordsMarked' | 'runsOnThread' | 'journalKept'> & Partial<Pick<ThreadInput, 'journalMessages' | 'journalElsewhere'>>): Owner {
  const rowOwner = i.row?.resourceId ? i.row.resourceId : null;
  const user = (s: string, backfilled: boolean): Owner => ({ kind: 'user', subject: s, backfilled, underivable: false });
  if (i.ownerRec !== undefined) {
    const rec = obj(i.ownerRec) ?? {};
    if (str(rec.resourceId)) return user(rec.resourceId as string, rec.backfilled === true);
    if (rec.ownerKind !== 'staff' && rowOwner) return user(rowOwner, rec.backfilled === true);
    if (rec.ownerKind === 'staff') return { kind: 'staff', subject: null, backfilled: rec.backfilled === true, underivable: rec.underivable === true };
    if (rec.ownerKind === 'unknown') return { kind: 'anonymous', subject: null, backfilled: rec.backfilled === true, underivable: false };
    return { kind: 'unnamed', subject: null, backfilled: rec.backfilled === true, underivable: false };
  }
  if (rowOwner) return user(rowOwner, true);
  if (i.seen) return { kind: 'anonymous', subject: null, backfilled: true, underivable: false };
  if (!i.recordsMarked && i.runsOnThread.length) {
    const owners = new Set(i.runsOnThread.map((r) => (r.ownerKind === 'user' ? r.subjectId : (r.listedSubject ?? null))));
    const [only] = [...owners];
    if (owners.size === 1 && only) return user(only, true);
    // Today's `allBornUnknown`: every run born `unknown` under a versioned record (an anonymous first turn).
    if (owners.size === 1 && i.runsOnThread.every((r) => r.ownerKind === 'unknown' && r.ownerRecorded)) return { kind: 'anonymous', subject: null, backfilled: true, underivable: false };
    return { kind: 'staff', subject: null, backfilled: true, underivable: true };
  }
  // No evidence: AgentMemory's thread is new to the next caller (today `exists: false`, `thread-owner.ts:113-115`); a
  // journal-kept memory's history is nobody's: staff's, closed (the same lines, settled as staff at `:116`). HISTORY is
  // its messages: a journal-kept working memory alone is not (0.18 asked `getMessages`; owner decision of 4 Dec 2026,
  // "orphan data with no store row is closed to staff", working memory alone is not history), so such a thread is new.
  if (i.journalKept && ((i.journalMessages?.length ?? 0) > 0 || i.journalElsewhere === true)) return { kind: 'staff', subject: null, backfilled: true, underivable: true };
  return { kind: 'anonymous', subject: null, backfilled: false, underivable: false };
}

const TURN = /^mem-(?:user-)?appended:(.+)$/;
const OBS_ID = /^obs-(r?)(\d+)$/;

/** The thread's rows (see the file's head). `t` makes a carried time; vector ids are the 0.18 ids of the thread. */
export function planThread(i: ThreadInput, t: (ms: number) => ExactTime, legacyVectorId: (level: number, n: number) => string): ThreadPlan {
  const { orgId, threadId } = i.place;
  const owner = ownerOfThread(i);
  const closed = owner.kind === 'staff' && owner.underivable;
  const report = { droppedBatches: 0, droppedMessages: 0, clamped: false, renumbered: 0, lifted: 0, droppedVectors: [] as string[] };
  const T = (ms: number): Cell => ['time', t(ms)];
  const I = (n: number | null): Cell => ['int', n];
  const X = (s: string | null): Cell => ['text', s];

  // THE BATCHES, and the message ranges they drop.
  const dropped: Array<[number, number]> = [];
  const runOfSeq: Array<[number, number, string]> = [];
  const kept: Array<{ batchKey: string; from: number; to: number; ts: number; run: string | null }> = [];
  for (const b of i.batches) {
    const m = TURN.exec(b.batchKey);
    const run = m ? i.batchRuns.get(m[1]!) : undefined;
    const other = run !== undefined && run.ownerKind === 'user' && ((owner.kind === 'user' && run.subjectId !== owner.subject) || closed);
    if (other) { report.droppedBatches++; if (b.to > b.from) dropped.push([b.from, b.to]); continue; }
    if (m && b.to > b.from) runOfSeq.push([b.from, b.to, m[1]!]);
    kept.push({ ...b, run: m ? m[1]! : null });
  }
  const inRange = (r: ReadonlyArray<readonly [number, number, ...unknown[]]>, seq: number) => r.find((x) => seq >= x[0] && seq < x[1]);

  // THE MESSAGES.
  const messages: PlannedRow[] = [];
  let maxSeq = -1, lastTs = 0, firstTs = Number.POSITIVE_INFINITY;
  for (const m of i.messages) {
    maxSeq = Math.max(maxSeq, m.seq);
    lastTs = Math.max(lastTs, m.ts); firstTs = Math.min(firstTs, m.ts);
    if (inRange(dropped, m.seq)) { report.droppedMessages++; continue; }
    const run = inRange(runOfSeq, m.seq);
    messages.push({ table: 'messages', key: { org_id: X(orgId), thread_id: X(threadId), seq: I(m.seq + 1) }, values: {
      run_id: X(run ? (run[2] as string) : null), role: X(m.role), content: ['payload', m.message ?? null], text: X(m.text),
      embedding: ['json', m.embedding ?? null], metadata: ['payload', m.metadata ?? null], created_at: T(m.ts),
    } });
  }
  // The journal-kept memories' messages after the table's, in log order, with no batch.
  for (const m of i.journalMessages) {
    const seq = ++maxSeq;
    const ts = m.ts ?? i.nowMs;
    lastTs = Math.max(lastTs, ts); firstTs = Math.min(firstTs, ts);
    const role = str(obj(m.message)?.role) ?? 'user';
    messages.push({ table: 'messages', key: { org_id: X(orgId), thread_id: X(threadId), seq: I(seq + 1) }, values: {
      run_id: X(null), role: X(role), content: ['payload', m.message ?? null], text: X(m.text), embedding: ['json', m.embedding ?? null], metadata: ['payload', m.metadata ?? null], created_at: T(ts),
    } });
  }
  const nextSeq = maxSeq + 2;

  // THE OBSERVATIONS: numbers kept or renumbered (TA4), then the level-1 sources resolved (TA8).
  const obs = i.observations.map((o) => obj(o) ?? {});
  const parsed = obs.map((o) => {
    const m = OBS_ID.exec(String(o.id ?? ''));
    const level = o.level === 0 || o.level === 1 ? (o.level as 0 | 1) : m ? (m[1] ? 1 : 0) : 0;
    return { level, orig: m && (m[1] === 'r') === (level === 1) ? Number(m[2]) : null };
  });
  const used = [new Set<number>(), new Set<number>()];
  const seqs: Array<number | null> = parsed.map((p) => {
    if (p.orig === null || used[p.level]!.has(p.orig)) return null;
    used[p.level]!.add(p.orig);
    return p.orig;
  });
  const high = [Math.max(-1, ...used[0]!), Math.max(-1, ...used[1]!)];
  for (let k = 0; k < seqs.length; k++) if (seqs[k] === null) { seqs[k] = ++high[parsed[k]!.level]!; report.renumbered++; }
  const idOf = (level: number, n: number) => (level === 1 ? `obs-r${n}` : `obs-${n}`);
  const resolve = (ref: string, before: number): string => {
    const m = OBS_ID.exec(ref);
    if (!m) return ref;
    const level = m[1] ? 1 : 0, n = Number(m[2]);
    for (let k = before - 1; k >= 0; k--) if (parsed[k]!.level === level && parsed[k]!.orig === n) return idOf(level, seqs[k]!);
    return ref;
  };
  // THE VECTORS: each 0.18 vector id goes to the one row it can be attributed to.
  const vecOf = new Map<number, LegacyRow>();
  const byLegacyId = new Map<string, number[]>();
  for (let k = 0; k < obs.length; k++) {
    const p = parsed[k]!;
    if (p.orig === null) continue;
    const id = legacyVectorId(p.level, p.orig);
    if (i.vectors.has(id)) byLegacyId.set(id, [...(byLegacyId.get(id) ?? []), k]);
  }
  for (const [id, ks] of byLegacyId) {
    const v = i.vectors.get(id)!;
    const k = ks.length === 1 ? ks[0]! : ks.find((x) => String(obs[x]!.text ?? '') === String(v.text ?? ''));
    if (k === undefined) report.droppedVectors.push(id); else vecOf.set(k, v);
  }
  const observations: PlannedRow[] = [];
  const vectors: PlannedRow[] = [];
  for (let k = 0; k < obs.length; k++) {
    const o = obs[k]!, level = parsed[k]!.level, seq = seqs[k]!;
    const from = num(o.fromSeq), to = num(o.toSeq);
    const sources = Array.isArray(o.sourceIds) ? o.sourceIds : [];
    const sourceIds = level === 0 ? sources.map((s) => (Number.isFinite(Number(s)) ? Number(s) + 1 : s)) : sources.map((s) => resolve(String(s), k));
    const v = vecOf.get(k);
    observations.push({ table: 'observations', key: { org_id: X(orgId), thread_id: X(threadId), level: I(level), seq: I(seq) }, values: {
      text: X(String(o.text ?? '')), from_seq: I(from === null ? null : from + 1), to_seq: I(to === null ? null : to + 1), source_ids: ['json', sourceIds],
      condensed: ['bool', o.condensed === true], vector_state: X(v ? 'done' : 'pending'), created_at: T(num(o.createdAt) ?? i.nowMs), pos: I(k + 1),
    } });
    if (v) {
      const meta = obj(readSuper(v.metadata)) ?? {};
      vectors.push({ table: 'vectors', key: { org_id: X(orgId), vector_id: X(`om:${threadId}:${level}:${seq}`) }, values: {
        namespace: X(orgId === '' ? str(v.namespace) : null), subject_id: X(null), shared: ['bool', false], thread_id: X(threadId), doc: X(null), source: X('om'),
        text: X(str(v.text)), embedding: ['json', readJson(v.embedding) ?? []], metadata: ['payload', { ...meta, [OBSERVATION_VECTOR_KEY]: idOf(level, seq) }], created_at: T(Number(v.created_at ?? i.nowMs)),
      } });
    }
  }
  // THE COUNTERS (MB7, MC5 (a), MD2).
  const observed = Math.min((i.om.observedSeq ?? -1) + 1, nextSeq - 1);
  if ((i.om.observedSeq ?? -1) + 1 > nextSeq - 1) report.clamped = true;
  const carriedHigh = [-1, -1];
  for (let k = 0; k < obs.length; k++) carriedHigh[parsed[k]!.level] = Math.max(carriedHigh[parsed[k]!.level]!, seqs[k]!);
  const lift = (counter: number | undefined, level: 0 | 1) => {
    const c = counter ?? 0;
    const out = carriedHigh[level]! >= 0 ? Math.max(c, carriedHigh[level]! + 1) : c;
    if (out !== c) report.lifted++;
    return out;
  };
  const observeSeq = lift(i.om.observeSeq, 0), reflectSeq = lift(i.om.reflectSeq, 1);

  // A thread no memory names (only its runs do) takes its times from its runs: first created, last active.
  if (!i.row && !Number.isFinite(firstTs)) {
    for (const r of i.runsOnThread) {
      if (r.createdMs !== undefined) firstTs = Math.min(firstTs, r.createdMs);
      if (r.lastMs !== undefined) lastTs = Math.max(lastTs, r.lastMs);
    }
  }
  const created = i.row?.createdAt ?? (Number.isFinite(firstTs) ? firstTs : i.nowMs);
  const updated = i.row?.updatedAt ?? created;
  const taint = obj(i.taint);
  const prov = obj(i.taintProv);
  const parent = i.row?.parentThreadId ?? null;
  const ownParent = parent !== null && orgId !== '' && parent.startsWith(`org:${orgId}:`) ? parent.slice(`org:${orgId}:`.length) : parent;
  const thread: PlannedRow = { table: 'threads', key: { org_id: X(orgId), thread_id: X(threadId) }, values: {
    state: X('live'), owner_kind: X(owner.kind), owner_subject_id: X(owner.subject), owner_backfilled: ['bool', owner.backfilled], owner_underivable: ['bool', owner.underivable],
    owner_assigned: ['bool', false], title: X(i.row?.title ?? null), metadata: ['payload', i.row?.metadata ?? null], parent_thread_id: X(ownParent),
    incarnation: X(randomUUID()), created_at: T(created), updated_at: T(updated), last_activity_at: T(Math.max(created, lastTs)),
    turn_run_id: X(null), turn_parent_run_id: X(null), turn_at: ['time', null],
    next_seq: I(nextSeq), om_observed_seq: I(observed), om_observe_seq: I(observeSeq), om_reflect_seq: I(reflectSeq), om_next_pos: I(obs.length),
    taint_at: ['time', taint ? t(num(taint.at) ?? i.nowMs) : null], taint_source: X(taint ? str(taint.source) : null), taint_tool_call_id: X(taint ? str(taint.toolCallId) : null),
    taint_tool_name: X(taint ? str(taint.toolName) : null), taint_reason: X(taint ? str(taint.reason) : null),
    taint_prov: ['json', prov && Array.isArray(prov.hashes) ? prov.hashes : null], taint_prov_overflow: ['bool', prov ? prov.overflow === true : null],
  } };
  const batches = (incarnation: string): PlannedRow[] => kept.map((b): PlannedRow => ({ table: 'message_batches', key: { org_id: X(orgId), thread_id: X(threadId), kind: X(b.run !== null ? 'turn' : 'import'), batch_key: X(b.batchKey) }, values: b.run !== null
    ? { seq_from: I(b.from + 1), seq_to: I(b.to), created_at: T(b.ts) } as Record<string, Cell>
    : { cursor: I(null), dest_incarnation: X(incarnation), dest_owner_kind: X(owner.kind), dest_owner_subject_id: X(owner.subject), finished_at: T(b.ts), created_at: T(b.ts) } }));
  const working: PlannedRow | undefined = i.journalWorking === undefined ? undefined : { table: 'working_memory', key: { org_id: X(orgId), scope_kind: X('thread'), scope_id: X(threadId) }, values: {
    data: ['payload', i.journalWorking], rev: I(1), updated_at: T(i.journalWorkingAt ?? i.nowMs),
  } };
  const steps: PlannedRow[] = (i.vecMemos ?? []).map((m): PlannedRow => ({ table: 'steps', key: { org_id: X(orgId), owner_kind: X('thread'), owner_id: X(threadId), step_key: X(m.rest) }, values: {
    kind: X('processor'), state: X('succeeded'), claim_started_at: T(m.createdAt), attempts: I(1), payload: X(m.text), created_at: T(m.createdAt), partial: ['bool', false], estimate_charged: ['bool', false],
  } }));
  return { thread, batches, messages, observations, vectors, steps, ...(working ? { working } : {}), report };
}

// ── THE STEP ────────────────────────────────────────────────────────────────────────────────────

const JOURNAL_MEM = /^(?:mem:(.+):(messages|working)|sem:(.+):log)$/;
const OWNER_KEY = /^thread:(.+):(?:owner|seen)$/;

/**
 * One pass over the journal: the journal-kept memories' threads (physical id → the scopes whose keys name it: an
 * organization's key is its, the root's `''`; `org:<o>:mem:<t>:…` and the root's `mem:org:<o>:<t>:…` share one), and each thread an owner record or a seen mark names, by scope (see `gateThreads`).
 */
async function journalThreads(engine: Engine): Promise<{ kept: Map<string, Set<string>>; marked: Array<[string, string]> }> {
  const out = new Map<string, Set<string>>();
  const marked: Array<[string, string]> = [];
  if (!(await legacyTableExists(engine, 'run_journal'))) return { kept: out, marked };
  for await (const r of legacyRows(engine, 'run_journal')) {
    const { orgId, rest } = scopeOf(String(r.key));
    const o = OWNER_KEY.exec(rest);
    if (o) { marked.push([orgId, o[1]!]); continue; }
    const m = JOURNAL_MEM.exec(rest);
    if (!m) continue;
    const t = m[1] ?? m[3]!;
    const physical = orgId === '' ? t : `org:${orgId}:${t}`;
    out.set(physical, (out.get(physical) ?? new Set<string>()).add(orgId));
  }
  return { kept: out, marked };
}

/**
 * The threads 0.18's gate knew WITHOUT its memory (`threadOwnerOf`, `thread-owner.ts:80-117`): an owner record or a
 * seen mark in the journal, and the runs on a thread (the moved `runs`). Physical id → the scopes that name it (an
 * organization's record or run is that organization's; the root's is `''`). A thread only these name has no memory
 * row, yet 0.18's gate bound it — to its record, or to its single person — so it is carried like any other.
 */
async function gateThreads(engine: Engine, marked: ReadonlyArray<readonly [string, string]>): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  const add = (orgId: string, t: string) => {
    const physical = orgId === '' ? t : `org:${orgId}:${t}`;
    const set = out.get(physical) ?? new Set<string>();
    set.add(orgId);
    out.set(physical, set);
  };
  for (const [orgId, t] of marked) add(orgId, t);
  if (engine.family === 'mongo') {
    const docs = await engine.coll('runs').aggregate([{ $match: { thread_id: { $type: 'string' } } }, { $group: { _id: { o: '$org_id', t: '$thread_id' } } }]).toArray();
    for (const d of docs as Array<{ _id: { o: unknown; t: unknown } }>) add(String(d._id.o ?? ''), String(d._id.t));
  } else {
    const d = engine.dialect;
    const r = await engine.query(`SELECT DISTINCT org_id, thread_id FROM ${d.table('runs')} WHERE thread_id IS NOT NULL`, []);
    for (const x of r.rows) add(d.readText(x.org_id) ?? '', d.readText(x.thread_id)!);
  }
  return out;
}

/** Every 0.18 thread id memory names (MB15), and every one the gate knew without memory, in code-unit order. */
async function threadIds(engine: Engine, journal: ReadonlyMap<string, unknown>, gate: ReadonlyMap<string, unknown>): Promise<{ ids: string[]; inTables: Set<string>; deleted: Set<string>; omVectors: string[]; byMemory: Set<string> }> {
  const omVectors: string[] = [];
  // THE DELETED THREADS: a `gnl_threads` row with `deleted_at` is a thread 0.18 deleted (`deleteThread`, an erasure): 0.18
  // read none of its memory-table rows, and a deleted thread of this version has no row. Its rows are not carried
  // (they go with the renamed tables); only a run or a journal-kept memory that still names the id places it.
  const deleted = new Set<string>();
  if (await legacyTableExists(engine, 'threads')) for await (const r of legacyRows(engine, 'threads')) if (r.deleted_at !== null && r.deleted_at !== undefined) deleted.add(String(r.id));
  const inTables = new Set<string>();
  for (const table of ['threads', 'messages', 'message_batches', 'observations'] as const) for await (const id of legacyFirstKeys(engine, table)) if (!deleted.has(id)) inTables.add(id);
  const ids = new Set<string>([...journal.keys(), ...inTables]);
  // An observation's vector names its thread in its metadata (an organization's under its `org:<o>` namespace).
  for await (const v of legacyRows(engine, 'vectors')) {
    const meta = obj(readSuper(v.metadata));
    if (meta?.source !== OM_VECTOR_SOURCE || typeof meta.threadId !== 'string') continue;
    const ns = str(v.namespace);
    omVectors.push(String(v.id));
    const id = ns && ns.startsWith('org:') ? `${ns}:${meta.threadId}` : meta.threadId;
    if (!deleted.has(id)) ids.add(id);
  }
  // The ids memory names (P15's count: a thread only the gate's records and the runs name has none of memory's).
  const byMemory = new Set(ids);
  for (const id of gate.keys()) ids.add(id);
  return { ids: [...ids].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), inTables, deleted, omVectors, byMemory };
}

async function runOwners(engine: Engine, orgId: string, where: { thread_id: string } | { run_id: string }): Promise<RunOwner[]> {
  const ms = (t: ExactTime | null): number | undefined => (t === null ? undefined : displayMillis(t));
  let rows: Array<RunOwner & { runId: string }>;
  if (engine.family === 'mongo') {
    const docs = await engine.coll('runs').find({ org_id: orgId, ...where }, { projection: { run_id: 1, owner_kind: 1, subject_id: 1, owner_recorded: 1, created_at: 1, last_activity_at: 1 } }).toArray();
    const at = (v: unknown) => (v instanceof Date ? ms(exactTime('mongodb', v)) : undefined);
    rows = docs.map((x: Record<string, unknown>) => ({ runId: String(x.run_id), ownerKind: String(x.owner_kind), subjectId: str(x.subject_id), ownerRecorded: x.owner_recorded === true, createdMs: at(x.created_at), lastMs: at(x.last_activity_at) }));
  } else {
    const d = engine.dialect;
    const [col, val] = 'thread_id' in where ? ['thread_id', where.thread_id] : ['run_id', where.run_id];
    const r = await engine.query(`SELECT run_id, owner_kind, subject_id, owner_recorded, ${d.exactTimeRead('created_at')} AS created_at, ${d.exactTimeRead('last_activity_at')} AS last_activity_at FROM ${d.table('runs')} WHERE org_id = $1 AND ${col} = $2`, [orgId, val]);
    rows = r.rows.map((x) => ({
      runId: d.readText(x.run_id)!, ownerKind: d.readText(x.owner_kind)!, subjectId: d.readText(x.subject_id), ownerRecorded: d.readBool(x.owner_recorded) === true,
      createdMs: ms(d.readTime(x.created_at)), lastMs: ms(d.readTime(x.last_activity_at)),
    }));
  }
  if (!('thread_id' in where)) return rows.map(({ runId: _r, ...o }) => o);
  // The thread's derivation reads what today's run list read: a run whose row names nobody, by its `:input`'s person.
  const out: RunOwner[] = [];
  for (const { runId, ...o } of rows) {
    if (o.ownerKind === 'user') { out.push(o); continue; }
    const [rec] = await readLegacyRange(engine, 'run_journal', scopedKey(orgId, `${runId}:input`), true);
    const named = rec ? relationsOfInput(journalValue(rec)).resourceId : '';
    out.push({ ...o, listedSubject: named === '' ? null : named });
  }
  return out;
}

/** The 0.18 records of one thread, read by their keys. */
async function inputOf(engine: Engine, place: ThreadPlace, nowMs: number, journalKept: boolean, tables = true): Promise<{ input: ThreadInput; vectorId: (level: number, n: number) => string; workingInTable: boolean; moved: string[]; dropped: { builderMemos: number; rootRecords: string[] } }> {
  const P = place.physical;
  const scoped = (rest: string) => scopedKey(place.verdict === 'organization' ? place.orgId : '', rest);
  const one = async (key: string): Promise<unknown> => { const [r] = await readLegacyRange(engine, 'run_journal', key, true); return r ? journalValue(r) : undefined; };
  // `tables: false`: the memory tables' rows under this physical id are another thread's (the root's `legacy-<id>`).
  const [row] = tables && (await legacyTableExists(engine, 'threads')) ? await readLegacyRange(engine, 'threads', P, true) : [];
  const messages = (tables && (await legacyTableExists(engine, 'messages')) ? await readLegacyRange(engine, 'messages', P, true) : [])
    .map((m) => ({ seq: Number(m.seq), role: String(m.role), text: str(m.text), embedding: readJson(m.embedding), metadata: readSuper(m.metadata), ts: Number(m.ts ?? 0), message: readSuper(m.message) ?? m.message }))
    .sort((a, b) => a.seq - b.seq);
  const batches = (tables && (await legacyTableExists(engine, 'message_batches')) ? await readLegacyRange(engine, 'message_batches', P, true) : [])
    .map((b) => ({ batchKey: String(b.batch_key), from: Number(b.seq_from ?? 0), to: Number(b.seq_to ?? 0), ts: Number(b.ts ?? nowMs) }));
  const [obsRow] = tables && (await legacyTableExists(engine, 'observations')) ? await readLegacyRange(engine, 'observations', P, true) : [];
  const observations = obsRow ? readSuper(obsRow.obs) : undefined;
  const batchRuns = new Map<string, RunOwner>();
  for (const b of batches) {
    const m = TURN.exec(b.batchKey);
    if (!m || batchRuns.has(m[1]!)) continue;
    const [r] = await runOwners(engine, place.orgId, { run_id: m[1]! });
    if (r) batchRuns.set(m[1]!, r);
  }
  // THE MOVED KEYS (moved-keys.ts): each journal record of the thread whose content its rows hold. Not recorded: the
  // scope's `thread:records:v1` mark (it decides how owners are read, for every thread of the scope), a counter that is
  // no number, a taint that is no object, a memo that is no text, a journal-kept log with no entry, a working memory
  // the thread's table row wins over (listed, and DROPPED). THE DROPPED KEYS (the file's head) are recorded with them.
  const moved: string[] = [];
  const dropped = { builderMemos: 0, rootRecords: [] as string[] };
  const om = async (leaf: string) => { const k = scoped(`om:${place.scopeId}:${leaf}`); const v = num(await one(k)) ?? undefined; if (v !== undefined) moved.push(k); return v; };
  const vectorId = (level: number, n: number) => (place.verdict === 'organization' ? `org:${place.orgId}:om:${place.scopeId}:${level}:${n}` : `om:${P}:${level}:${n}`);
  const vectors = new Map<string, LegacyRow>();
  const arr = Array.isArray(observations) ? observations : [];
  if (arr.length && (await legacyTableExists(engine, 'vectors'))) {
    for (const o of arr) {
      const m = OBS_ID.exec(String(obj(o)?.id ?? ''));
      if (!m) continue;
      const id = vectorId(m[1] ? 1 : 0, Number(m[2]));
      if (vectors.has(id)) continue;
      const [v] = await readLegacyRange(engine, 'vectors', id, true);
      if (v) vectors.set(id, v);
    }
  }
  const ownerKey = scoped(`thread:${place.scopeId}:owner`), seenKey = scoped(`thread:${place.scopeId}:seen`);
  const taintKey = scoped(`thread:${place.scopeId}:taint`), provKey = scoped(`thread:${place.scopeId}:taintProv`);
  const ownerRec = await one(ownerKey);
  const seen = (await one(seenKey)) !== undefined;
  const taint = await one(taintKey), taintProv = await one(provKey);
  if (ownerRec !== undefined) moved.push(ownerKey);
  if (seen) moved.push(seenKey);
  if (obj(taint)) moved.push(taintKey);
  if (obj(taintProv)) moved.push(provKey);
  // The thread's own step memos: a key whose name after this prefix holds `:proc:` is a descendant thread's
  // (`om:<t>:proc:x:proc:observe:0` is thread `t:proc:x`'s; the LAST `:proc:` is the boundary, model.ts `threadIdOfOmKey`).
  const procPrefix = scoped(`om:${place.scopeId}:proc:`);
  const procRows = (await readLegacyRange(engine, 'run_journal', procPrefix)).filter((r) => !String(r.key).slice(procPrefix.length).includes(':proc:'));
  const memoRows = procRows.filter((r) => String(r.key).startsWith(`${procPrefix}vec:`) && typeof r.value === 'string');
  for (const r of memoRows) moved.push(String(r.key));
  // The observer's and reflector's memos: not carried, DROPPED (THE DROPPED KEYS).
  for (const r of procRows) {
    if (!/^(?:observe|reflect):/.test(String(r.key).slice(procPrefix.length))) continue;
    moved.push(String(r.key));
    dropped.builderMemos++;
  }
  // Of a thread placed in its organization, the root's records under its `org:` id: DROPPED (THE DROPPED KEYS). Not
  // when U-5 placed that id in the root: they are the root's `legacy-<id>` thread's, read there.
  if (place.verdict === 'organization' && tables) {
    for (const leaf of ['owner', 'seen'] as const) {
      const k = `thread:${P}:${leaf}`;
      if ((await readLegacyRange(engine, 'run_journal', k, true)).length) { moved.push(k); dropped.rootRecords.push(k); }
    }
  }
  const input: ThreadInput = {
    place,
    ...(row ? { row: { resourceId: str(row.resource_id), title: str(row.title), parentThreadId: str(row.parent_thread_id), metadata: readSuper(row.metadata) ?? null, createdAt: Number(row.created_at ?? nowMs), updatedAt: Number(row.updated_at ?? row.created_at ?? nowMs) } } : {}),
    ownerRec,
    seen,
    recordsMarked: (await one(scoped('thread:records:v1'))) !== undefined,
    runsOnThread: await runOwners(engine, place.orgId, { thread_id: place.scopeId }),
    messages, batches, batchRuns, observations: arr,
    om: { ...(await om('observedSeq') !== undefined ? { observedSeq: (await om('observedSeq'))! } : {}), ...(await om('observeSeq') !== undefined ? { observeSeq: (await om('observeSeq'))! } : {}), ...(await om('reflectSeq') !== undefined ? { reflectSeq: (await om('reflectSeq'))! } : {}) },
    vectors, vecMemos: memoRows
      .map((r) => ({ rest: String(r.key).slice(scoped(`om:${place.scopeId}:`).length), text: r.value as string, createdAt: Number(r.created_at ?? nowMs) })),
    taint, taintProv, nowMs,
    journalMessages: [], journalKept,
  };
  if (!journalKept) return { input, vectorId, workingInTable: false, moved, dropped };
  // The journal-kept memories, by their keys in the thread's scope, as today's readers read them.
  const reader = { get: async (key: string) => one(key) } as never;
  const journalMessages: Array<ThreadInput['journalMessages'][number]> = [];
  const memLog = await readJournalLogDated<unknown>(reader, scoped(`mem:${place.scopeId}:messages`));
  const semLog = await readJournalLogDated<Record<string, unknown>>(reader, scoped(`sem:${place.scopeId}:log`));
  if (memLog.length) moved.push(scoped(`mem:${place.scopeId}:messages`));
  if (semLog.length) moved.push(scoped(`sem:${place.scopeId}:log`));
  // A message's time: its append's, else (a 0.9.0 bare array records none) the message's own `ts`, as 0.18's retention
  // sweep read it; the upgrade's time only when neither is there (a swept-by-age thread must keep its age).
  const ownTs = (m: unknown): number | null => { const v = obj(m)?.ts; return typeof v === 'number' && Number.isFinite(v) ? v : null; };
  for (const { entry, appendedAt } of memLog) {
    const content = obj(entry)?.content;
    journalMessages.push({ message: entry, text: typeof content === 'string' ? content : null, embedding: null, metadata: obj(entry)?.metadata ?? null, ts: appendedAt ?? ownTs(entry) });
  }
  for (const { entry, appendedAt } of semLog) {
    journalMessages.push({ message: entry?.message ?? null, text: str(entry?.text), embedding: Array.isArray(entry?.embedding) ? entry.embedding : null, metadata: entry?.metadata ?? null, ts: appendedAt ?? ownTs(entry?.message) ?? ownTs(entry) });
  }
  const [workingRow] = await readLegacyRange(engine, 'run_journal', scoped(`mem:${place.scopeId}:working`), true);
  const value = workingRow ? journalValue(workingRow) : undefined;
  const working = value === null ? undefined : value; // `data` is NOT NULL: a null value is no working memory
  const workingInTable = working !== undefined && (await legacyTableExists(engine, 'working_memory'))
    && (await readLegacyRange(engine, 'working_memory', scoped(`thread:${place.scopeId}`), true)).length > 0;
  // Carried, or (the thread's table row wins) DROPPED (THE DROPPED KEYS): either way it leaves the journal.
  if (working !== undefined) moved.push(String(workingRow!.key));
  return { input: { ...input, journalMessages, ...(working !== undefined && !workingInTable ? { journalWorking: working, journalWorkingAt: Number(workingRow!.created_at ?? nowMs) } : {}) }, vectorId, workingInTable, moved, dropped };
}

/** The step `legacy-threads` (see the file's head). */
export async function moveLegacyThreads(engine: Engine): Promise<ThreadsReport> {
  const out = {
    threads: 0, existed: 0, runThreads: 0, messages: 0, batches: 0, observations: 0, observationVectors: 0, legacyRenamed: [] as string[], undecided: [] as string[],
    droppedBatches: 0, droppedMessages: 0, clampedObserved: [] as string[], renumbered: 0, liftedCounters: 0, droppedVectors: [] as string[],
    orphanVectors: [] as string[], vectorMemos: 0, journalWorkingNotCarried: [] as string[],
    droppedBuilderMemos: 0, droppedRootRecords: [] as string[],
  };
  const { kept: journal, marked } = await journalThreads(engine);
  const gate = await gateThreads(engine, marked);
  const { ids, inTables, deleted, omVectors, byMemory } = await threadIds(engine, journal, gate);
  const attributed = new Set<string>();
  if (!ids.length) return out;
  const all = new Set(ids);
  // Each place, with whether a journal-kept memory names it and whether the memory tables' rows under
  // its physical id are its own.
  const places: Array<{ place: ThreadPlace; journalKept: boolean; tables: boolean; elsewhere?: boolean }> = [];
  for (const id of ids) {
    const j = journal.get(id);
    // A journal-kept thread under an organization's key is that organization's, unless the memory tables or the root's
    // journal name the same physical id (a root thread under `org:`, U-5): U-5 decides that id then, and the
    // organization's journal-kept memory, if U-5 places the id in the root, is the organization's own separate thread
    // (below; never merged into the root's).
    // A thread only the gate's records and runs name, all of them an organization's: that organization's, as a
    // journal-kept one is (its record and its runs are under the organization's key; no memory row shares the id).
    const jOrg = j ? [...j].find((o) => o !== '') : undefined;
    const g = gate.get(id);
    const gateOrg = !j && g && g.size === 1 && !g.has('') && !inTables.has(id) ? [...g][0]! : undefined;
    const p: ThreadPlace = jOrg !== undefined && !j!.has('') && !inTables.has(id) ? { physical: id, orgId: jOrg, threadId: id.slice(`org:${jOrg}:`.length), scopeId: id.slice(`org:${jOrg}:`.length), verdict: 'organization' }
      : gateOrg !== undefined ? { physical: id, orgId: gateOrg, threadId: id.slice(`org:${gateOrg}:`.length), scopeId: id.slice(`org:${gateOrg}:`.length), verdict: 'organization' }
      : await placeOfThread(engine, id);
    // Journal-kept when any scope's journal-kept memory names the id: a root `legacy-<id>` with no owner evidence stays
    // staff's and closed (never claimable by its first caller), even when the organization's memory is the one naming it.
    places.push({ place: p, journalKept: j !== undefined, tables: !deleted.has(id), elsewhere: j !== undefined && p.verdict !== 'organization' && !j.has('') });
    // The organization's journal-kept memory under an id U-5 placed in the root: the organization's own thread
    // (owner ruling 2026-12-10), from its own scope's records only.
    if (jOrg !== undefined && p.verdict !== 'organization') {
      const t = id.slice(`org:${jOrg}:`.length);
      places.push({ place: { physical: id, orgId: jOrg, threadId: t, scopeId: t, verdict: 'organization' }, journalKept: true, tables: false });
    }
    if (p.verdict === 'root' || p.verdict === 'undecided') {
      // A `legacy-<id>` already held: stop before writing anything (today `skipped`, `memory/src/migrate.ts:150-157`).
      if (all.has(p.threadId)) {
        throw new Error(`@gnldev/durable: the root thread '${id}' is kept as '${p.threadId}', which another thread already holds. Run 0.18's \`migrateReservedRootThreads(storage, { threadIds: ['${id}'], rename })\` with a free name first, then this upgrade.`);
      }
      out.legacyRenamed.push(id);
      if (p.verdict === 'undecided') out.undecided.push(id);
    }
  }
  // THE THREADS ONLY RUNS NAME (P15, ruling of 4 Dec 2026 on the PL135 review's finding 6): a run's thread (the row
  // `(runs.org_id, runs.thread_id)` its admission reads) that no memory place names is one of `gateThreads`' ids, placed
  // above, its owner derived as every thread's (`ownerOfThread`: the owner record, the seen mark, else its runs: one
  // person's → hers; none derivable → staff's, closed), so its first caller does not claim a thread its runs say is
  // someone's. Counted in `runThreads`.
  const nowMs = Date.now();
  const t = (ms: number) => carriedTime(engine, ms);
  for (const { place, journalKept, tables, elsewhere } of places) {
    const { input, vectorId, workingInTable, moved, dropped } = await inputOf(engine, place, nowMs, journalKept, tables);
    if (tables && !byMemory.has(place.physical)) out.runThreads++;
    if (workingInTable) out.journalWorkingNotCarried.push(place.physical);
    out.droppedBuilderMemos += dropped.builderMemos;
    out.droppedRootRecords.push(...dropped.rootRecords);
    for (const id of input.vectors.keys()) attributed.add(id);
    const plan = planThread(elsewhere ? { ...input, journalElsewhere: true } : input, t, vectorId);
    const won = engine.family === 'mongo'
      ? await engine.transaction(async (tx) => {
        const first = await insertRowsMongo(tx, engine, [plan.thread]);
        const row = await tx.coll('threads').findOne({ org_id: place.orgId, thread_id: place.threadId }, { session: tx.session });
        const b = await insertRowsMongo(tx, engine, plan.batches(String(row.incarnation)));
        const o = await insertRowsMongo(tx, engine, plan.observations);
        const v = await insertRowsMongo(tx, engine, plan.vectors);
        await insertRowsMongo(tx, engine, plan.steps);
        if (plan.working) await insertRowsMongo(tx, engine, [plan.working]);
        return { first, b, o, v };
      }, { label: 'upgrade.threads' })
      : await engine.transaction(async (tx) => {
        const first = await insertRowsSql(tx, [plan.thread]);
        const d = tx.dialect;
        const r = await tx.query(`SELECT incarnation FROM ${d.table('threads')} WHERE org_id = $1 AND thread_id = $2`, [place.orgId, place.threadId]);
        const b = await insertRowsSql(tx, plan.batches(d.readText(r.rows[0]!.incarnation)!));
        const o = await insertRowsSql(tx, plan.observations);
        const v = await insertRowsSql(tx, plan.vectors);
        await insertRowsSql(tx, plan.steps);
        if (plan.working) await insertRowsSql(tx, [plan.working]);
        return { first, b, o, v };
      }, { label: 'upgrade.threads' });
    if (won.first === 1) out.threads++; else out.existed++;
    // The report is the store's: what the plan carries, whether this call or an earlier one wrote it.
    out.batches += plan.batches('').length; out.observations += plan.observations.length; out.observationVectors += plan.vectors.length;
    for (let k = 0; k < plan.messages.length; k += LEGACY_PAGE) {
      const page = plan.messages.slice(k, k + LEGACY_PAGE);
      if (engine.family === 'mongo') await engine.transaction((tx) => insertRowsMongo(tx, engine, page), { label: 'upgrade.messages' });
      else await engine.transaction((tx) => insertRowsSql(tx, page), { label: 'upgrade.messages' });
    }
    // The thread's journal keys, recorded once its rows and messages are committed: a kill before this replays the
    // thread (every row first wins) and records them then (the step is not done until every thread passed here).
    if (moved.length) {
      if (engine.family === 'mongo') await engine.transaction((tx) => recordMovedMongo(tx, moved), { label: 'upgrade.threads-moved' });
      else await engine.transaction((tx) => recordMovedSql(tx, moved), { label: 'upgrade.threads-moved' });
    }
    out.messages += plan.messages.length;
    out.droppedBatches += plan.report.droppedBatches; out.droppedMessages += plan.report.droppedMessages;
    if (plan.report.clamped) out.clampedObserved.push(place.physical);
    out.renumbered += plan.report.renumbered; out.liftedCounters += plan.report.lifted;
    out.droppedVectors.push(...plan.report.droppedVectors);
    out.vectorMemos += plan.steps.length;
  }
  out.orphanVectors.push(...omVectors.filter((id) => !attributed.has(id)));
  return out;
}
