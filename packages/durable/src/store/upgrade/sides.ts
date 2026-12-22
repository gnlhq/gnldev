// THE SIDE AND MARK ROWS (plan A15c; design §4.4 UPGRADE OF A WINDOW'S RECORDS, the row "the side and mark shapes",
// THE MARKER AND NUDGE SHAPES FIELD BY FIELD (PL121f), THE SIDE AND MARK ROWS' PLAIN VALUES (PL124a), WHETHER ITS CALL
// IS WINDOWED (PL128d), A MARK OR MARKER WITH NO CALL ROW (PL122c); §4.4 `semantic_pairs` UPGRADE), the step
// `legacy-sides`, after `legacy-windows` (a row's holder is a moved `tool_calls` row). The journal is read whole, in
// key order, page by page (its primary key); each record below becomes one row, first wins, one transaction each:
//   (a) the duplicate marker `DupMarker` (`<root>:proc:dup-<tool>-<d>` → `request`, `xthr:<t>:dup-<tool>-<d>` →
//       `thread`) → kind `dup`: `in_flight` / `released` / `succeeded` by `inFlight` / `released`; `holder_call_id`
//       the row of (`firstRunId`, `firstToolCallId`); `at`, `nudged`, the lease (`ttlMs`, `proc`, `hold`, an in-flight
//       row only, written stale: no `renewed_at`); `completed_by_*`, `prior_holder_*`; `record_rest` the plain values;
//   (b) the declined mark `<root>:proc:dupdeclined-<tool>-<d>` `{ at, toolCallId }` → kind `declined`, scope `request`:
//       `holder_call_id` only when EXACTLY ONE `tool_calls` row of the request carries `toolCallId`;
//   (c) the nudges `<run>:proc:dupnudge-…` / `taintnudge-…` → kinds `dup_nudge` / `taint_nudge`, scope `run`;
//   (d) the cross-channel id `xid:res:<person>:<tool>:<d>` `XidRecord` → kind `xid`, scope `subject` (the person):
//       `first.at` → `at`, `first.channel` → `channel`, `identity`, `amounts`, `completedBy.{at, channel, amounts,
//       nonce}` → `completed_by_*`, `priorHolder.at` → `prior_holder_at`, the rest in `record_rest`;
//   (e) the semantic record `xthr:<t>:sem-<tool>-<d>` `SemDupRecord` → kind `sem`, scope `thread`: `provisional` or
//       `succeeded`, `committed`, `firstRunId` → `run_id`, `canonical`, `vecB64` → `embedding`, `embedModelId`,
//       `templateVersion`, `identity`, `amounts`, `discriminators`, `thread_id`; `record_rest` `{ firstToolCallId,
//       callKey?, argsHash, priorHolder? }`;
//   (f) the pair records `xthr:<t>:semtomb-<tool>-<p>-<n>` (ordered) and `xthr:<t>:semjudge-<tool>-<lo>-<hi>` →
//       `semantic_pairs` rows `tomb` / `judge`, both digests keyed as a claim's (the judge's pair sorted by the keyed
//       bytes, as the store's own key is); `canonical` is never copied here.
// THE OWNER of every row: the run that wrote it (`runs.owner_kind`, `subject_id`), else `unknown` (an `xid` row
// without its run: `user`, its person). `windowed_call` (a, d, e): the stored call key's window when it carries one,
// else whether the holder's `tool_calls` row is a windowed call's (its `source_*`), else true. A reference the
// upgrade cannot map is NULL (PL100a): the row is copied whatever its holder gets.
import type { Engine } from '../port.js';
import type { KeyRing } from '../keys.js';
import { revStart } from '../tool-calls/side-rules.js';
import { argsHash } from '../../hash.js';
import { lockedRead, mongoLockedRead } from '../sql-helpers.js';
import type { SqlTx } from '../sql-dialect/dialect.js';
import type { MongoTx } from '../mongo-engine.js';
import { insertRowsMongo, insertRowsSql, type Cell, type PlannedRow } from './calls.js';
import { carriedTime, scopedKey, scopeOf } from './carry.js';
import { journalValue, legacyRows, readLegacyRange } from './legacy.js';
import { recordMovedMongo, recordMovedSql } from './moved-keys.js';

export interface SidesReport {
  /** Rows written, by kind (`dup`, `xid`, `sem`, `declined`, `dup_nudge`, `taint_nudge`, `tomb`, `judge`). */
  readonly byKind: Readonly<Record<string, number>>;
  /** Rows copied with a NULL `holder_call_id` (their call row could not be mapped), by 0.18 key. */
  readonly unmappedHolders: readonly string[];
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const H = '([0-9a-f]{16})';
const DUP_REQ = new RegExp(`^(.+):proc:dup-(.+)-${H}$`);
const DUP_THR = new RegExp(`^xthr:([^:]+):dup-(.+)-${H}$`);
const DECLINED = new RegExp(`^(.+):proc:dupdeclined-(.+)-${H}$`);
const NUDGE = new RegExp(`^(.+):proc:(dup|taint)nudge-(.+)-${H}$`);
const XID = new RegExp(`^xid:res:(.+):([^:]+):${H}$`);
const SEM = new RegExp(`^xthr:([^:]+):sem-(.+)-${H}$`);
const PAIR = new RegExp(`^xthr:([^:]+):sem(tomb|judge)-(.+)-${H}-${H}$`);

/** The run records this module places (the request's and the run's marks under `<run>:proc:`; not counted as `deferred` by `legacy-runs`). */
export const placesSideRecord = (rest: string): boolean => /^proc:(dup|dupdeclined|dupnudge|taintnudge)-.+-[0-9a-f]{16}$/.test(rest);

/** A call as a side row's plain values name it (`{ runId?, toolCallId, key? }`), its `at` and `nonce` aside. */
function callRef(v: unknown): Record<string, unknown> | undefined {
  const o = obj(v);
  if (!o || typeof o.toolCallId !== 'string') return undefined;
  return { ...(str(o.runId) ? { runId: o.runId } : {}), toolCallId: o.toolCallId, ...(str(o.key) ? { key: o.key } : {}) };
}

interface Look {
  /** The `call_id` of the run's call, when its `tool_calls` row was moved. */
  callOf(orgId: string, runId: string | null, toolCallId: string | null): Promise<string | null>;
  /** The `call_id` of the ONE row of the request carrying `toolCallId`; null for none or several. */
  onlyCallInRequest(orgId: string, root: string, toolCallId: string): Promise<string | null>;
  /** Whether the call's row is a windowed call's (its window reference set); undefined without a row. */
  windowed(orgId: string, runId: string, toolCallId: string): Promise<boolean | undefined>;
  /** The run's owner columns, or undefined. */
  ownerOf(orgId: string, runId: string): Promise<{ ownerKind: string; subjectId: string | null } | undefined>;
}

function lookOf(engine: Engine): Look {
  if (engine.family === 'mongo') {
    const c = (n: string) => engine.db.collection(`gnl_${n}`);
    return {
      callOf: async (o, r, id) => (r && id ? ((await c('tool_calls').findOne({ org_id: o, run_id: r, tool_call_id: id }))?.call_id ?? null) : null),
      onlyCallInRequest: async (o, root, id) => { const xs = await c('tool_calls').find({ org_id: o, request_root_id: root, tool_call_id: id }).limit(2).toArray(); return xs.length === 1 ? xs[0]!.call_id : null; },
      windowed: async (o, r, id) => { const x = await c('tool_calls').findOne({ org_id: o, run_id: r, tool_call_id: id }); return x ? x.source_scope_kind !== null && x.source_scope_kind !== undefined : undefined; },
      ownerOf: async (o, r) => { const x = await c('runs').findOne({ org_id: o, run_id: r }); return x ? { ownerKind: x.owner_kind, subjectId: x.subject_id ?? null } : undefined; },
    };
  }
  const d = engine.dialect;
  const q = async (sql: string, p: unknown[]) => (await engine.query(sql, p)).rows;
  return {
    callOf: async (o, r, id) => {
      if (!r || !id) return null;
      const [x] = await q(`SELECT call_id FROM ${d.table('tool_calls')} WHERE org_id = $1 AND run_id = $2 AND tool_call_id = $3`, [o, r, id]);
      return x ? d.readText(x.call_id) : null;
    },
    onlyCallInRequest: async (o, root, id) => {
      const xs = await q(`SELECT call_id FROM ${d.table('tool_calls')} WHERE org_id = $1 AND request_root_id = $2 AND tool_call_id = $3 LIMIT 2`, [o, root, id]);
      return xs.length === 1 ? d.readText(xs[0]!.call_id) : null;
    },
    windowed: async (o, r, id) => {
      const [x] = await q(`SELECT source_scope_kind FROM ${d.table('tool_calls')} WHERE org_id = $1 AND run_id = $2 AND tool_call_id = $3`, [o, r, id]);
      return x ? d.readText(x.source_scope_kind) !== null : undefined;
    },
    ownerOf: async (o, r) => {
      const [x] = await q(`SELECT owner_kind, subject_id FROM ${d.table('runs')} WHERE org_id = $1 AND run_id = $2`, [o, r]);
      return x ? { ownerKind: d.readText(x.owner_kind)!, subjectId: d.readText(x.subject_id) } : undefined;
    },
  };
}

/** WHETHER ITS CALL IS WINDOWED (PL128d): the stored call key, else the holder's row, else true. */
async function windowedOf(look: Look, orgId: string, callKey: string | null, runId: string | null, toolCallId: string | null): Promise<boolean> {
  if (callKey !== null) {
    const rest = scopeOf(callKey).rest;
    if (/^x(req|thr|run):/.test(rest)) return true;
    if (rest.includes(':tool:')) return false;
  }
  if (runId && toolCallId) {
    const w = await look.windowed(orgId, runId, toolCallId);
    if (w !== undefined) return w;
  }
  return true;
}

/**
 * THE HOLDER NAMES ITS SIDE ROWS: a part of the holder's planned side records (`tool_calls.side_records`, today's
 * `PlannedSideRecords`). 0.18's tool records carried no plan, so an upgraded call row named none of the side rows it
 * holds, and every path that reads a call's side rows from its row (the "it did not run" answer, a settle, a success)
 * reached none of them: a standing 0.18 marker still said "already succeeded" after the answer. The step gives the
 * holder the part of the plan that names each row it holds, keyed exactly as the row is.
 */
interface PlanPart { readonly orgId: string; readonly callId: string; readonly part: Record<string, unknown> }

const parsePlan = (v: unknown): Record<string, unknown> => {
  if (v === null || v === undefined) return {};
  const o = typeof v === 'string' || Buffer.isBuffer(v) ? JSON.parse(String(v)) : v;
  return o !== null && typeof o === 'object' && !Array.isArray(o) ? { ...(o as Record<string, unknown>) } : {};
};
/** The plan with the part added; what the row already names wins (first wins, a resumed step writes nothing new). */
const withPart = (cur: Record<string, unknown>, part: Record<string, unknown>): Record<string, unknown> | undefined => {
  const add = Object.entries(part).filter(([k]) => cur[k] === undefined);
  return add.length === 0 ? undefined : { ...cur, ...Object.fromEntries(add) };
};

async function planPartSql(tx: SqlTx, p: PlanPart): Promise<void> {
  const r = await lockedRead(tx, { table: 'tool_calls', key: { org_id: p.orgId, call_id: p.callId }, mode: 'exclusive', columns: ['side_records'] });
  if (!r) return;
  const next = withPart(parsePlan(r.side_records), p.part);
  if (!next) return;
  const d = tx.dialect;
  await tx.query(`UPDATE ${d.table('tool_calls')} SET side_records = $1 WHERE org_id = $2 AND call_id = $3`, [JSON.stringify(next), p.orgId, p.callId]);
}

async function planPartMongo(tx: MongoTx, p: PlanPart): Promise<void> {
  const key = { org_id: p.orgId, call_id: p.callId };
  const r = await mongoLockedRead(tx, { table: 'tool_calls', key, mode: 'exclusive' });
  if (!r) return;
  const next = withPart(parsePlan(r.side_records), p.part);
  if (!next) return;
  await tx.coll('tool_calls').updateOne(key, { $set: { side_records: next } }, { session: tx.session });
}

/**
 * The rows, the holder's plan part (its `tool_calls` row first: THE LOCK ORDER, `tool_calls` → `call_claims`), and the
 * journal key they were placed from recorded as moved (moved-keys.ts), in one transaction.
 */
function write(engine: Engine, rows: PlannedRow[], from: string, plan?: PlanPart): Promise<number> {
  return engine.family === 'mongo'
    ? engine.transaction(async (tx) => { if (plan) await planPartMongo(tx, plan); const n = await insertRowsMongo(tx, engine, rows); await recordMovedMongo(tx, [from]); return n; }, { label: 'upgrade.sides' })
    : engine.transaction(async (tx) => { if (plan) await planPartSql(tx, plan); const n = await insertRowsSql(tx, rows); await recordMovedSql(tx, [from]); return n; }, { label: 'upgrade.sides' });
}

/** The columns every side or mark row binds (no DEFAULT on the flags), the rest NULL by absence. */
const base = (state: string, atCell: Cell, owner: { ownerKind: string; subjectId: string | null }): Record<string, Cell> => ({
  state: ['text', state], at: atCell, committed: ['bool', false], nudged: ['bool', false], not_started: ['bool', false], digest_alg: ['text', 'hmac-sha256'],
  owner_kind: ['text', owner.ownerKind], subject_id: ['text', owner.subjectId], rev: ['int', revStart()],
});

/**
 * An `xid` row's plan part. Today's plan names the row by its identity (the key's digest is `argsHash(identity)`, as
 * 0.18's `xidKey` made it); a record whose identity does not give the key's digest (a released one keeps `{}`) is not
 * named: the plan would name another row.
 */
function xidPart(person: string, toolName: string, digest: string, v: Record<string, unknown>, first: Record<string, unknown>, firstRun: string | null): Record<string, unknown> | undefined {
  const identity = obj(v.identity);
  if (!identity || typeof first.toolCallId !== 'string' || argsHash(identity) !== digest) return undefined;
  return {
    by: { runId: firstRun ?? '', toolCallId: first.toolCallId },
    xid: { resourceId: person, toolName, identity, amounts: obj(v.amounts) ?? {}, ...(str(first.channel) ? { channel: first.channel } : {}) },
  };
}

/** The step `legacy-sides` (see the file's head). */
export async function moveLegacySides(engine: Engine, keys: KeyRing): Promise<SidesReport> {
  const out = { byKind: {} as Record<string, number>, unmappedHolders: [] as string[] };
  const look = lookOf(engine);
  const t = (ms: number | null): Cell => ['time', ms === null ? null : carriedTime(engine, ms)];
  const owner = async (orgId: string, runId: string | null, fallback?: { ownerKind: string; subjectId: string | null }) =>
    (runId ? await look.ownerOf(orgId, runId) : undefined) ?? fallback ?? { ownerKind: 'unknown', subjectId: null };
  const key = (orgId: string, kind: string, scopeKind: string, scopeId: string, toolName: string, digest: string): Record<string, Cell> => ({
    org_id: ['text', orgId], kind: ['text', kind], scope_kind: ['text', scopeKind], scope_id: ['text', scopeId], tool_name: ['text', toolName], key_hash: ['bytes', keys.claimDigest(digest)],
  });
  const put = async (kind: string, row: PlannedRow, holder: string | null, full: string, mapped = true, part?: Record<string, unknown>) => {
    if (holder === null && mapped) out.unmappedHolders.push(full);
    const plan = holder !== null && part ? { orgId: String(row.key.org_id![1]), callId: holder, part } : undefined;
    if ((await write(engine, [row], full, plan)) > 0) out.byKind[kind] = (out.byKind[kind] ?? 0) + 1;
  };
  /** The holder's own call as a plan names it (`by`): the first call the row names. */
  const by = (runId: string | null, toolCallId: string) => ({ by: { runId: runId ?? '', toolCallId } });
  /** THE LEGACY RULE (0.18 `ownsLegacyMarker`): `runId` when its call's own record carries the marker's `hold`, else its `proc`. */
  const legacyOwner = async (orgId: string, runId: string, toolCallId: string, marker: Record<string, unknown>): Promise<string | null> => {
    const [rec] = await readLegacyRange(engine, 'run_journal', scopedKey(orgId, `${runId}:tool:${toolCallId}`), true);
    const own = rec ? obj(journalValue(rec)) : undefined;
    if (!own) return null;
    const field = marker.hold !== undefined ? 'hold' : 'proc';
    return typeof marker[field] === 'string' && own[field] === marker[field] ? runId : null;
  };

  for await (const row of legacyRows(engine, 'run_journal')) {
    const full = String(row.key);
    const { orgId, rest } = scopeOf(full);
    const at = Number(row.created_at ?? 0);
    let m: RegExpExecArray | null;
    // (b), (c) first: their keys also end in `<tool>-<d>` under `:proc:`.
    if ((m = DECLINED.exec(rest))) {
      const v = obj(journalValue(row)) ?? {};
      const tc = str(v.toolCallId);
      const holder = tc ? await look.onlyCallInRequest(orgId, m[1]!, tc) : null;
      await put('declined', { table: 'call_claims', key: key(orgId, 'declined', 'request', m[1]!, m[2]!, m[3]!), values: {
        ...base('declined', t(num(v.at) ?? at), await owner(orgId, m[1]!)), holder_call_id: ['text', holder], record_rest: ['json', tc ? { toolCallId: tc } : null],
      } }, holder, full);
      continue;
    }
    if ((m = NUDGE.exec(rest))) {
      const kind = m[2] === 'dup' ? 'dup_nudge' : 'taint_nudge';
      const v = obj(journalValue(row)) ?? {};
      const tc = str(v.toolCallId);
      const holder = await look.callOf(orgId, m[1]!, tc);
      await put(kind, { table: 'call_claims', key: key(orgId, kind, 'run', m[1]!, m[3]!, m[4]!), values: {
        ...base(kind, t(num(v.at) ?? at), await owner(orgId, m[1]!)), holder_call_id: ['text', holder], record_rest: ['json', tc ? { toolCallId: tc } : null],
      } }, holder, full);
      continue;
    }
    const dupReq = DUP_REQ.exec(rest);
    const dupThr = dupReq ? null : DUP_THR.exec(rest);
    if (dupReq || dupThr) {
      const mm = (dupReq ?? dupThr)!;
      const v = obj(journalValue(row));
      if (!v || typeof v.firstToolCallId !== 'string') continue;
      // A marker written before markers named their run (0.16): 0.18 read it as the call's own by its LEGACY RULE
      // (`ownsLegacyMarker`): the call's own record carries the marker's `hold` (or, with none, its `proc`). Of a
      // request's marker the call is the root run's; its holder is that call when its record proves it, else unmapped.
      // The run so proven is written into the plain values as today's marker names it (`firstRunId`): read back without
      // it, the marker went to the legacy rule against the call's carried claim, which keeps no hold, and the call's own
      // attempt after a dead process met its own marker as a live twin (0.16.0 R4, R5: RunBusyError).
      const firstRun = str(v.firstRunId) ?? (dupReq ? await legacyOwner(orgId, mm[1]!, v.firstToolCallId, v) : null);
      const state = v.inFlight === true ? 'in_flight' : v.released === true ? 'released' : 'succeeded';
      const holder = await look.callOf(orgId, firstRun, v.firstToolCallId);
      const cb = obj(v.completedBy), ph = obj(v.priorHolder);
      const cbRef = callRef(cb), phRef = callRef(ph);
      const live = state === 'in_flight';
      await put('dup', { table: 'call_claims', key: key(orgId, 'dup', dupReq ? 'request' : 'thread', mm[1]!, mm[2]!, mm[3]!), values: {
        ...base(state, t(num(v.at) ?? at), await owner(orgId, firstRun)), nudged: ['bool', v.nudged === true], holder_call_id: ['text', holder],
        windowed_call: ['bool', await windowedOf(look, orgId, str(v.callKey), firstRun, v.firstToolCallId)],
        claim_ttl_ms: ['int', live ? num(v.ttlMs) : null], holder_process_id: ['text', live ? str(v.proc) : null], holder_hold_id: ['text', live ? str(v.hold) : null],
        completed_by_call_id: ['text', cbRef ? await look.callOf(orgId, str(cbRef.runId), str(cbRef.toolCallId)) : null], completed_by_at: t(num(cb?.at)), completed_by_nonce: ['text', str(cb?.nonce)],
        prior_holder_call_id: ['text', phRef ? await look.callOf(orgId, str(phRef.runId), str(phRef.toolCallId)) : null], prior_holder_at: t(num(ph?.at)),
        thread_id: ['text', dupThr ? mm[1]! : null],
        record_rest: ['json', {
          firstToolCallId: v.firstToolCallId, ...(firstRun ? { firstRunId: firstRun } : {}), ...(str(v.callKey) ? { callKey: v.callKey } : {}),
          ...(cbRef ? { completedBy: cbRef } : {}), ...(phRef ? { priorHolder: phRef } : {}),
        }],
      } }, holder, full, true, {
        ...by(firstRun, v.firstToolCallId), dupKey: rest,
        dupSide: { scopeKind: dupReq ? 'request' : 'thread', scopeId: mm[1]!, toolName: mm[2]!, digest: mm[3]! },
      });
      continue;
    }
    if ((m = XID.exec(rest))) {
      const v = obj(journalValue(row));
      const first = obj(v?.first);
      if (!v || !first || typeof first.toolCallId !== 'string') continue;
      const firstRun = str(first.runId);
      const state = v.inFlight === true ? 'in_flight' : v.released === true ? 'released' : 'succeeded';
      const holder = await look.callOf(orgId, firstRun, first.toolCallId);
      const cb = obj(v.completedBy), ph = obj(v.priorHolder);
      const cbRef = callRef(cb), phRef = callRef(ph);
      const live = state === 'in_flight';
      await put('xid', { table: 'call_claims', key: key(orgId, 'xid', 'subject', m[1]!, m[2]!, m[3]!), values: {
        ...base(state, t(num(first.at) ?? at), await owner(orgId, firstRun, { ownerKind: 'user', subjectId: m[1]! })), holder_call_id: ['text', holder],
        windowed_call: ['bool', await windowedOf(look, orgId, str(first.callKey), firstRun, first.toolCallId)],
        claim_ttl_ms: ['int', live ? num(v.ttlMs) : null], holder_process_id: ['text', live ? str(v.proc) : null], holder_hold_id: ['text', live ? str(v.hold) : null],
        channel: ['text', str(first.channel)], identity: ['json', obj(v.identity) ?? null], amounts: ['json', obj(v.amounts) ?? null],
        completed_by_call_id: ['text', cbRef ? await look.callOf(orgId, str(cbRef.runId), str(cbRef.toolCallId)) : null], completed_by_at: t(num(cb?.at)), completed_by_nonce: ['text', str(cb?.nonce)],
        completed_by_amounts: ['json', obj(cb?.amounts) ?? null], completed_by_channel: ['text', str(cb?.channel)],
        prior_holder_call_id: ['text', phRef ? await look.callOf(orgId, str(phRef.runId), str(phRef.toolCallId)) : null], prior_holder_at: t(num(ph?.at)),
        record_rest: ['json', {
          first: { runId: firstRun ?? '', toolCallId: first.toolCallId, ...(str(first.callKey) ? { callKey: first.callKey } : {}) },
          ...(cbRef ? { completedBy: cbRef } : {}), ...(phRef ? { priorHolder: phRef } : {}),
        }],
      } }, holder, full, true, xidPart(m[1]!, m[2]!, m[3]!, v, first, firstRun));
      continue;
    }
    if ((m = PAIR.exec(rest))) {
      const v = obj(journalValue(row)) ?? {};
      const kind = m[2] === 'tomb' ? 'tomb' : 'judge';
      let a = keys.claimDigest(m[4]!), b = keys.claimDigest(m[5]!);
      if (kind === 'judge' && Buffer.compare(a, b) > 0) [a, b] = [b, a];
      const n = await write(engine, [{
        table: 'semantic_pairs',
        key: { org_id: ['text', orgId], thread_id: ['text', m[1]!], tool_name: ['text', m[3]!], kind: ['text', kind], prior_digest: ['bytes', a], new_digest: ['bytes', b] },
        values: {
          digest_alg: ['text', 'hmac-sha256'], at: t(num(v.at) ?? at), by_call_ref: ['text', null],
          verdict: ['text', kind === 'judge' ? str(v.verdict) : null], judge_model: ['text', kind === 'judge' ? str(v.judgeModelId) : null],
          judge_prompt_version: ['text', kind === 'judge' ? str(v.judgePromptVersion) : null], ruleset_version: ['text', kind === 'judge' ? str(v.rulesetVersion) : null],
        },
      }], full);
      if (n > 0) out.byKind[kind] = (out.byKind[kind] ?? 0) + 1;
      continue;
    }
    if ((m = SEM.exec(rest))) {
      const v = obj(journalValue(row));
      if (!v || typeof v.firstToolCallId !== 'string') continue;
      const firstRun = str(v.firstRunId);
      const holder = await look.callOf(orgId, firstRun, v.firstToolCallId);
      const ph = obj(v.priorHolder);
      const phRef = callRef(ph);
      await put('sem', { table: 'call_claims', key: key(orgId, 'sem', 'thread', m[1]!, m[2]!, m[3]!), values: {
        ...base(v.provisional === true ? 'provisional' : 'succeeded', t(num(v.at) ?? at), await owner(orgId, firstRun)), committed: ['bool', v.committed === true],
        holder_call_id: ['text', holder], windowed_call: ['bool', await windowedOf(look, orgId, str(v.callKey), firstRun, v.firstToolCallId)],
        run_id: ['text', firstRun], thread_id: ['text', m[1]!], canonical: ['text', str(v.canonical)], embedding: ['json', str(v.vecB64)],
        embed_model_id: ['text', str(v.embedModelId)], template_version: ['text', str(v.templateVersion)],
        identity: ['json', obj(v.identity) ?? null], amounts: ['json', obj(v.amounts) ?? null], discriminators: ['json', obj(v.discriminators) ?? null],
        prior_holder_call_id: ['text', phRef ? await look.callOf(orgId, str(phRef.runId), str(phRef.toolCallId)) : null], prior_holder_at: t(num(ph?.at)),
        record_rest: ['json', {
          firstToolCallId: v.firstToolCallId, ...(str(v.callKey) ? { callKey: v.callKey } : {}), argsHash: str(v.argsHash) ?? m[3]!, ...(phRef ? { priorHolder: phRef } : {}),
        }],
      } }, holder, full, true, {
        ...by(firstRun, v.firstToolCallId),
        sem: {
          threadId: m[1]!, toolName: m[2]!, argsHash: m[3]!, embedModelId: str(v.embedModelId) ?? '', canonical: str(v.canonical) ?? '',
          identity: obj(v.identity) ?? {}, amounts: obj(v.amounts) ?? {}, discriminators: obj(v.discriminators) ?? {}, ...(str(v.vecB64) ? { vecB64: v.vecB64 } : {}),
        },
      });
    }
  }
  return out;
}

