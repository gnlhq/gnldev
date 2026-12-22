// THE SCHEDULER (plan A15e; design §5 `triggers` UPGRADE (S13, U8, F1, F2, N2, U3, J2, B2, B3, U5, SN7, N8, SR1, SR9,
// SR10, SP11, SP15, TR1), `trigger_fires`; §8 "upgrade a trigger"), the step `legacy-triggers`, after `legacy-runs` (a
// fire's run is read and held). Today's triggers (`@gnldev/scheduler` 0.18) are records of the ROOT journal
// (`rootJournal`): `sched:def:<id>` (TriggerDef, `scheduler/src/index.ts:146-164`), `sched:state:<id>` (TriggerState,
// `:212-245`), `sched:fail:<id>` and `sched:busy-skip:<id>` (`:300-302`); a fire's run `sched:<id>:<n>` lives in the
// trigger's organization's view (`:567, 1112-1113`) with its slot `<run>:fire:at`. One transaction per trigger:
//   - THE KEY (`(org_id, owner_key, trigger_id)` from today's id by `ownerOfName`); `owner_kind` today's
//     `callerOfTrigger` (`:191-195`); the definition columns from the def (`value` by its `kind`), `input` the def's
//     (the domain's writer, `scheduler/sql.ts:85`); `misfire` as `upgradeTriggers` leaves it (`asSpecified`,
//     `:183-187`: a 0.16 `'skip'` is "none named", NULL; those ids are listed `misfireUpgraded`, as today's
//     `upgradeTriggers(journal, { dryRun: true })` reports them); `definition_hash` the domain's `definitionHash`.
//   - THE STATE by the old status (§5 UPGRADE): `pending`/`paused` with the run of `sched:<id>:<fireCount>` present
//     (ended or not): IN FLIGHT, `slot_born`, `born_next` `retry` when its outcome is `failed` else `continue`, `slot` its
//     `fire:at` (else the frozen slot, else `next_run_at`), `resume_at` the frozen one, else the occurrence after
//     `slot` (`slotAfter`, `:466-469`; NULL for an `at`), `entry_epoch` the run's `attempt_epoch` for `continue`, and the
//     run `held_by_owner`. No run: unborn (the frozen slot kept). `done`/`failed`/`removed`: no fire, `finished_at` the
//     upgrade's time (an `at` row the later of it and `at_time`, TR1). `fire_entries` 0; no hold columns.
//   - `last_error`, `last_error_at` from `sched:fail:`; `deferrals`, `last_deferral_at` from `sched:busy-skip:`;
//     `created_at` the definition record's write time, `updated_at` the upgrade's.
//   - THE FIRES: one `trigger_fires` row per fire whose run row exists (`fire_no`, `run_id`, `scheduled_for` its
//     `fire:at`), first wins: today's `scheduledForOf` reads it from there (§5 `trigger_fires`, ruling U6).
//   - FAILED BY ITS RECORD (`failed` with no `finished_at`: no retention sweep takes it, a registration repairs it, as
//     0.18's registration did): a definition with no state (listed `stateless`; 0.18 listed it failed with the way out),
//     and a trigger whose stored next time is not a number (0.18's poller failed it and never fired it from there), each
//     with its reason as `last_error`. A definition with no state whose cron today's grid cannot read (only 0.9.0 wrote
//     one) is carried `pending` and due, so the poller's own check fails it with its reason.
//   - LISTED: retired root rows (`movedTo`, SR10), a live root row beside an owned record of the same name (SP11, SR1:
//     carried as they are), a record the new store's definition gate refuses (with its reason; only its fire counter is
//     written, a `removed` row the next registration revives, so no run id is used twice).
//   - A CRON FIRE IN FLIGHT with no frozen `resumeAt` needs today's grid (`nextCronTime`, `scheduler/src/cron.ts:95`),
//     which the scheduler package has: the step takes it as `slotAfterCron` (B18: `schedulerUpgrade` passes it) and
//     stops, naming it, when it is not given.
import { ownerOfName } from '../../contract/owned-name.js';
import type { MongoTx } from '../mongo-engine.js';
import type { Engine } from '../port.js';
import { definitionHash, FIRE_NUMBER, gateDefinition } from '../scheduler/rules.js';
import type { TriggerDefinition } from '../scheduler/types.js';
import type { SqlTx } from '../sql-dialect/dialect.js';
import { STORE_NOW } from '../time.js';
import { payloadText } from '../values.js';
import { insertRowsMongo, insertRowsSql, type Cell, type PlannedRow } from './calls.js';
import { carriedTime, scopedKey } from './carry.js';
import { journalValue, legacyTableExists, readLegacyRange } from './legacy.js';
import { recordMoved } from './moved-keys.js';

export interface TriggersReport {
  readonly triggers: number;
  readonly byStatus: Readonly<Record<string, number>>;
  readonly inFlight: number;
  readonly fires: number;
  /** The ids today's `upgradeTriggers` would migrate (a 0.16 `misfire: 'skip'`), carried as "none named". */
  readonly misfireUpgraded: readonly string[];
  /** SR10: retired root rows (`movedTo`), carried `done`; the way out is `unscheduleWorkflow`. */
  readonly retiredRoots: ReadonlyArray<{ readonly id: string; readonly movedTo: string }>;
  /** SP11/SR1: a live root row beside owned records of the same name, both carried. */
  readonly rootPairs: ReadonlyArray<{ readonly rootId: string; readonly status: string; readonly ownedIds: readonly string[] }>;
  /** A definition with no state, carried failed by its record (the next registration repairs it). */
  readonly stateless: readonly string[];
  /** Records the new store's definition gate refuses, not carried, with the reason (their fire counter is kept, a `removed` row). */
  readonly unplaced: ReadonlyArray<{ readonly id: string; readonly reason: string }>;
}

export interface TriggersOptions {
  /** Today's cron grid: the occurrence after `slot` (`nextCronTime(expr, slot, tz)`). */
  readonly slotAfterCron?: (expr: string, slot: number, tz?: string) => number;
}

const LEGACY_MISFIRE = 'skip';
/** A NOT NULL payload column holding `null` as the domain writes it: the payload codec's text of `v ?? null`. */
export const notNullJson = (_engine: Engine, v: unknown): Cell => ['text', payloadText(v ?? null)];
const obj = (v: unknown): Record<string, unknown> | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** The new definition of a 0.18 `TriggerDef` (the gate's form), `misfire` as `upgradeTriggers` leaves it. Throws what the gate refuses. */
export function definitionOf(def: Record<string, unknown>): TriggerDefinition {
  const kind = def.kind as TriggerDefinition['kind'];
  const resourceId = str(def.resourceId);
  const misfire = def.misfire === LEGACY_MISFIRE ? undefined : def.misfire;
  return gateDefinition({
    ownerKind: resourceId ? 'user' : def.ownerKind === 'staff' ? 'staff' : 'unknown', workflowName: def.name as string, input: def.input, kind,
    ...(kind === 'at' ? { atMs: def.value as number } : kind === 'every' ? { everyMs: def.value as number } : { cronExpr: def.value as string, ...(str(def.tz) ? { tz: str(def.tz)! } : {}) }),
    maxAttempts: def.maxAttempts as number, ...(misfire !== undefined ? { misfire: misfire as TriggerDefinition['misfire'] } : {}),
    ...(num(def.maxCatchup) !== undefined ? { maxCatchup: def.maxCatchup as number } : {}),
  } as TriggerDefinition);
}

async function one(engine: Engine, key: string): Promise<{ value: unknown; at: number } | undefined> {
  const [r] = await readLegacyRange(engine, 'run_journal', key, true);
  return r ? { value: journalValue(r), at: Number(r.created_at ?? 0) } : undefined;
}

async function runOf(engine: Engine, tx: SqlTx | MongoTx, orgId: string, runId: string): Promise<{ outcome: string | null; epoch: number } | undefined> {
  if (engine.family === 'mongo') {
    const q = tx as MongoTx;
    const x = await q.coll('runs').findOne({ org_id: orgId, run_id: runId }, { session: q.session, projection: { outcome: 1, attempt_epoch: 1 } });
    const ep = x?.attempt_epoch as { toNumber?: () => number } | number | undefined;
    return x ? { outcome: typeof x.outcome === 'string' ? x.outcome : null, epoch: typeof ep === 'object' && ep?.toNumber ? ep.toNumber() : Number(ep ?? 0) } : undefined;
  }
  const q = tx as SqlTx;
  const d = q.dialect;
  const r = await q.query(`SELECT outcome, attempt_epoch FROM ${d.table('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
  return r.rows[0] ? { outcome: d.readText(r.rows[0].outcome), epoch: d.readInt(r.rows[0].attempt_epoch) ?? 0 } : undefined;
}

async function hold(engine: Engine, tx: SqlTx | MongoTx, orgId: string, runId: string): Promise<void> {
  if (engine.family === 'mongo') {
    const q = tx as MongoTx;
    await q.coll('runs').updateOne({ org_id: orgId, run_id: runId }, { $set: { held_by_owner: true } }, { session: q.session });
    return;
  }
  const q = tx as SqlTx;
  const d = q.dialect;
  await q.query(`UPDATE ${d.table('runs')} SET held_by_owner = ${d.boolParam('$3')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId, d.bindBool(true)]);
}

export interface TriggerPlanInput {
  readonly orgId: string; readonly ownerKey: string; readonly triggerId: string; readonly d: TriggerDefinition; readonly status: string; readonly finishedAt: Cell;
  readonly nextRunAt: number; readonly slot: number | null; readonly resumeAt: number | null; readonly bornNext: 'retry' | 'continue' | null; readonly entryEpoch: number | null;
  readonly attempts: number; readonly fireCount: number; readonly busy?: Record<string, unknown>; readonly fail?: Record<string, unknown>; readonly createdAt: number;
}

/** One trigger's row (see the file's head). Pure. */
export function planTrigger(engine: Engine, i: TriggerPlanInput, t: (ms: number) => unknown): PlannedRow {
  const { d, busy, fail } = i;
  const T = (ms: number | null | undefined): Cell => ['time', ms === null || ms === undefined ? null : t(ms)];
  return { table: 'triggers', key: { org_id: ['text', i.orgId], owner_key: ['text', i.ownerKey], trigger_id: ['text', i.triggerId] }, values: {
    owner_kind: ['text', d.ownerKind], workflow_name: ['text', d.workflowName], input: notNullJson(engine, d.input), kind: ['text', d.kind],
    at_time: T(d.atMs), every_ms: ['int', d.everyMs ?? null], cron_expr: ['text', d.cronExpr ?? null], tz: ['text', d.tz ?? null],
    max_attempts: ['int', d.maxAttempts], misfire: ['text', d.misfire ?? null], max_catchup: ['int', d.maxCatchup ?? null], definition_hash: ['bytes', definitionHash(d)],
    status: ['text', i.status], finished_at: i.finishedAt, next_run_at: T(i.nextRunAt), slot: T(i.slot), resume_at: T(i.resumeAt),
    slot_born: ['bool', i.bornNext !== null], born_next: ['text', i.bornNext], attempts: ['int', i.attempts], fire_entries: ['int', 0], entry_epoch: ['int', i.entryEpoch], fire_count: ['int', i.fireCount],
    fire_run_id: ['text', null], fire_process_id: ['text', null], fire_hold_id: ['text', null], fire_token: ['text', null], fire_expires_at: ['time', null],
    deferrals: ['int', num(busy?.deferrals) ?? (busy ? 1 : 0)], last_deferral_at: T(num(busy?.at)),
    last_error: ['text', str(fail?.error) ?? null], last_error_at: T(num(fail?.at)), fires_given_up: ['int', 0], created_at: T(i.createdAt), updated_at: ['time', STORE_NOW],
  } };
}

/** The step `legacy-triggers` (see the file's head). */
export async function moveLegacyTriggers(engine: Engine, opts: TriggersOptions = {}): Promise<TriggersReport> {
  const out = {
    triggers: 0, byStatus: {} as Record<string, number>, inFlight: 0, fires: 0, misfireUpgraded: [] as string[], retiredRoots: [] as Array<{ id: string; movedTo: string }>,
    rootPairs: [] as Array<{ rootId: string; status: string; ownedIds: string[] }>, stateless: [] as string[], unplaced: [] as Array<{ id: string; reason: string }>,
  };
  if (!(await legacyTableExists(engine, 'run_journal'))) return out;
  const defs = (await readLegacyRange(engine, 'run_journal', 'sched:def:')).map((r) => ({ id: String(r.key).slice('sched:def:'.length), def: obj(journalValue(r)), at: Number(r.created_at ?? 0) }));
  const ids = new Set(defs.map((x) => x.id));
  // THE TRIGGER IDS KNOWN (a definition or a state record): a neighbour whose id extends another's (`tick:7` next to
  // `tick`) writes its fires' records under the other's fire prefix, `sched:tick:7:0…`; see `usedFire`.
  const knownIds = new Set([...ids, ...(await readLegacyRange(engine, 'run_journal', 'sched:state:')).map((r) => String(r.key).slice('sched:state:'.length))]);
  const legacyRuns = await legacyTableExists(engine, 'runs');
  const nowMs = Date.now();
  const t = (ms: number) => carriedTime(engine, ms);
  for (const { id, def, at } of defs) {
    const owner = ownerOfName(id);
    const orgId = owner.orgId ?? '';
    const ownerKey = owner.resourceId ?? '';
    // THE COUNTER OF A TRIGGER NOT CARRIED (listed `unplaced`): its fire counter is part of its run ids, and a run id
    // that already ran must never be fired again. The id is kept as a `removed` row holding the counter (the store's
    // own tombstone of a trigger, `unscheduleWorkflow`): not listed, never due, and the next registration of the id
    // revives it from that counter, whatever spec it gives. A definition the gate refuses cannot be written, so the row
    // holds a placeholder (`every_ms` 0, which cannot fire); the 0.18 records stay in the journal, not moved.
    // THE FIRE NUMBERS ALREADY USED: any record under `sched:<id>:<n>` in the trigger's organization's view (the fire's
    // run records, its `fire:at`, 0.9.0's fire lock `sched:<id>:<n>:fire:lock`) says run id `sched:<id>:<n>` was fired.
    // 0.9.0 fired a one-shot (`at`) trigger without moving `fireCount`, so the counter alone would fire that id again.
    // A NEIGHBOUR'S RECORDS ARE NOT THIS TRIGGER'S: a trigger id may hold `:`, so `sched:tick:7:0` under `sched:tick:`
    // is fire 0 of `tick:7`, not a record of fire 7 of `tick`; read as `tick`'s, the counter would start past fires
    // `tick` never ran, and 0.18 ran them. A neighbour is known by its definition or state record, or by a run row of
    // the old store whose id is a fire's (`sched:<id>:<n>`) but not one of this trigger's (a fire id of this trigger is
    // the prefix and its number, nothing after it). A record left only by a neighbour no record names stays counted:
    // the counter may then pass a number, never reuse one.
    const firePrefix = scopedKey(orgId, `sched:${id}:`);
    const neighbours = new Set([...knownIds].filter((x) => x !== id && x.startsWith(`${id}:`)).map((x) => `${x.slice(id.length + 1)}:`));
    if (legacyRuns) {
      for (const r of await readLegacyRange(engine, 'runs', firePrefix)) {
        const rest = String(r.run_id).slice(firePrefix.length);
        const m = /^(.+):(?:0|[1-9]\d*)$/.exec(rest);
        if (m && !FIRE_NUMBER.test(rest)) neighbours.add(`${m[1]}:`);
      }
    }
    const ofNeighbour = (rest: string) => [...neighbours].some((p) => rest.startsWith(p) && /^\d+(?::|$)/.test(rest.slice(p.length)));
    const usedFire = (await readLegacyRange(engine, 'run_journal', firePrefix)).map((r) => String(r.key).slice(firePrefix.length)).filter((rest) => !ofNeighbour(rest))
      .map((rest) => /^(\d+)(?::|$)/.exec(rest)).filter((m) => m !== null).reduce((hi, m) => Math.max(hi, Number(m![1])), -1);
    const keepCounter = async (state: Record<string, unknown> | undefined, d: TriggerDefinition | undefined): Promise<void> => {
      const fireCount = Math.max(num(state?.fireCount) ?? 0, usedFire + 1);
      if (fireCount <= 0) return;
      const held: TriggerDefinition = d ?? {
        ownerKind: ownerKey !== '' ? 'user' : def?.ownerKind === 'staff' ? 'staff' : 'unknown', workflowName: str(def?.name) || owner.name, input: null, kind: 'every', everyMs: 0, maxAttempts: 1,
      };
      const row = planTrigger(engine, { orgId, ownerKey, triggerId: owner.name, d: held, status: 'removed', finishedAt: ['time', STORE_NOW], nextRunAt: nowMs, slot: null, resumeAt: null,
        bornNext: null, entryEpoch: null, attempts: 0, fireCount: Math.trunc(fireCount), createdAt: at }, t);
      await engine.transaction(async (tx: SqlTx | MongoTx) => {
        if (engine.family === 'mongo') await insertRowsMongo(tx as MongoTx, engine, [row]);
        else await insertRowsSql(tx as SqlTx, [row]);
      }, { label: 'upgrade.triggers' });
    };
    const stateOf = async () => obj((await one(engine, `sched:state:${id}`))?.value);
    if (!def) { out.unplaced.push({ id, reason: 'the definition record cannot be read' }); await keepCounter(await stateOf(), undefined); continue; }
    if (def.misfire === LEGACY_MISFIRE) out.misfireUpgraded.push(id);
    let d: TriggerDefinition;
    try { d = definitionOf(def); } catch (e) { out.unplaced.push({ id, reason: e instanceof Error ? e.message : String(e) }); await keepCounter(await stateOf(), undefined); continue; }
    const state0 = await stateOf();
    // A DEFINITION WITH NO STATE (a too-wide purge, or 0.9.0's refused cron): carried, never fired from here.
    let cronProblem: string | undefined;
    if (!state0 && d.kind === 'cron' && opts.slotAfterCron) {
      try { opts.slotAfterCron(d.cronExpr!, nowMs, d.tz); } catch (e) { cronProblem = e instanceof Error ? e.message : String(e); }
    }
    if (!state0) out.stateless.push(id);
    const state: Record<string, unknown> = state0 ?? (cronProblem !== undefined
      ? { status: 'pending', nextRunAt: nowMs, attempts: 0, fireCount: 0 }
      : { status: 'failed', nextRunAt: undefined, attempts: 0, fireCount: 0 });
    const status = String(state.status);
    if (!['pending', 'paused', 'done', 'failed', 'removed'].includes(status)) { out.unplaced.push({ id, reason: `the status ${JSON.stringify(state.status)}` }); await keepCounter(state, d); continue; }
    const movedTo = str(state.movedTo);
    if (movedTo && orgId === '' && ownerKey === '') out.retiredRoots.push({ id, movedTo });
    if (orgId === '' && ownerKey === '' && (status === 'pending' || status === 'paused')) {
      const owned = [...ids].filter((x) => x !== id && ownerOfName(x).name === id && (ownerOfName(x).orgId !== undefined || ownerOfName(x).resourceId !== undefined));
      if (owned.length) out.rootPairs.push({ rootId: id, status, ownedIds: owned.sort() });
    }
    const fail0 = obj((await one(engine, `sched:fail:${id}`))?.value);
    // NO VALID TIME: a time that is not a number (a foreign writer, a hand edit) on a trigger 0.18 would fire, or one
    // 0.18's poller had failed for it, is failed by its record; a registration sets its time from the definition.
    const badTime = num(state.nextRunAt) === undefined && (status === 'pending' || status === 'paused' || status === 'failed');
    const markReason = !state0
      ? "its state is missing (a too-wide purge or a retention sweep is the usual cause), so it does not fire. scheduleWorkflow for this id repairs it — a host that registers its triggers on boot does it on the next start."
      : `the trigger's stored next time is not a number (${String(state.nextRunAt)}). Call scheduleWorkflow again for this id (a restart that registers it does): its time is set from the definition.`;
    const marked = badTime;
    const fail = marked ? { error: status === 'failed' && fail0 && str(fail0.error) ? fail0.error : markReason, at: num(fail0?.at) ?? nowMs } : fail0;
    const busy = obj((await one(engine, `sched:busy-skip:${id}`))?.value);
    const live = !marked && (status === 'pending' || status === 'paused');
    // A live trigger's fire `fireCount` may be in flight (its records are the current fire's); a finished one's next
    // registration fires after every number used (see `usedFire`).
    const fireCount = Math.max(num(state.fireCount) ?? 0, live ? usedFire : usedFire + 1);
    const fireRun = `sched:${id}:${fireCount}`;
    const fireAt = async (runId: string) => num((await one(engine, scopedKey(orgId, `${runId}:fire:at`)))?.value);
    // THE FIRES: every `<run>:fire:at` of this trigger's runs in its organization's view.
    const fireRecs = (await readLegacyRange(engine, 'run_journal', firePrefix))
      .map((r) => ({ key: String(r.key), m: /^(\d+):fire:at$/.exec(String(r.key).slice(firePrefix.length)), v: num(journalValue(r)), at: Number(r.created_at ?? 0) }))
      .filter((x) => x.m && x.v !== undefined).map((x) => ({ key: x.key, n: Number(x.m![1]), slot: x.v!, at: x.at }));
    const frozenSlot = num(state.slot);
    const frozenResume = num(state.resumeAt);
    const nextRunAt = num(state.nextRunAt) ?? 0;
    const slotOfFire = live ? (await fireAt(fireRun)) ?? frozenSlot ?? nextRunAt : undefined;
    let resumeIfBorn: number | null = null;
    if (live && frozenResume !== undefined) resumeIfBorn = frozenResume;
    else if (live && d.kind === 'every') resumeIfBorn = slotOfFire! + d.everyMs!;
    else if (live && d.kind === 'cron') {
      // A cron today's grid cannot read has no next occurrence: the poller fails the trigger by its own check.
      try { resumeIfBorn = opts.slotAfterCron ? opts.slotAfterCron(d.cronExpr!, slotOfFire!, d.tz) : NaN; } catch { resumeIfBorn = null; }
    }
    const finishedAt: Cell = ['time', live || marked ? null : d.kind === 'at' && d.atMs! > nowMs ? t(d.atMs!) : STORE_NOW];
    const carriedStatus = marked ? 'failed' : status;
    const write = async (tx: SqlTx | MongoTx): Promise<{ inFlight: boolean; fires: number }> => {
      const run = live ? await runOf(engine, tx, orgId, fireRun) : undefined;
      if (run && Number.isNaN(resumeIfBorn)) {
        throw new Error(`@gnldev/durable: the cron trigger '${id}' has a fire in flight and no frozen next occurrence; the upgrade needs today's grid: pass \`slotAfterCron\` (@gnldev/scheduler's nextCronTime).`);
      }
      const bornNext = run ? (run.outcome === 'failed' ? 'retry' : 'continue') : null;
      const row = planTrigger(engine, { orgId, ownerKey, triggerId: owner.name, d, status: carriedStatus, finishedAt, nextRunAt: marked ? nowMs : nextRunAt, slot: run ? slotOfFire! : live ? frozenSlot ?? null : null,
        resumeAt: run ? resumeIfBorn : live && frozenSlot !== undefined ? frozenResume ?? null : null, bornNext, entryEpoch: bornNext === 'continue' ? run!.epoch : null,
        attempts: num(state.attempts) ?? 0, fireCount, busy, fail, createdAt: at }, t);
      const fires: PlannedRow[] = [];
      // THE MOVED KEYS (moved-keys.ts): the definition and state, a failure and a deferral record the row holds, and
      // each fire's slot whose run row exists. A fire whose run is gone, a definition the gate refuses, a definition
      // with no state and a status the store does not know stay (listed).
      const moved = [`sched:def:${id}`, ...(state0 ? [`sched:state:${id}`] : []), ...(fail0 ? [`sched:fail:${id}`] : []), ...(busy ? [`sched:busy-skip:${id}`] : [])];
      for (const f of fireRecs) {
        const runId = `sched:${id}:${f.n}`;
        if (!(await runOf(engine, tx, orgId, runId))) continue;
        moved.push(f.key);
        fires.push({ table: 'trigger_fires', key: { org_id: ['text', orgId], owner_key: ['text', ownerKey], trigger_id: ['text', owner.name], fire_no: ['int', f.n] }, values: {
          run_id: ['text', runId], scheduled_for: ['time', t(f.slot)], created_at: ['time', t(f.at)],
        } });
      }
      if (engine.family === 'mongo') await insertRowsMongo(tx as MongoTx, engine, [row, ...fires]);
      else await insertRowsSql(tx as SqlTx, [row, ...fires]);
      if (run) await hold(engine, tx, orgId, fireRun);
      await recordMoved(tx, moved);
      return { inFlight: run !== undefined, fires: fires.length };
    };
    const r = engine.family === 'mongo' ? await engine.transaction(write, { label: 'upgrade.triggers' }) : await engine.transaction(write, { label: 'upgrade.triggers' });
    out.triggers++;
    out.byStatus[carriedStatus] = (out.byStatus[carriedStatus] ?? 0) + 1;
    if (r.inFlight) out.inFlight++;
    out.fires += r.fires;
  }
  out.misfireUpgraded.sort();
  return out;
}

/** The run records this step places (`legacy-runs` does not count them as `deferred`). */
export const placesTriggerRecord = (rest: string): boolean => rest === 'fire:at';
