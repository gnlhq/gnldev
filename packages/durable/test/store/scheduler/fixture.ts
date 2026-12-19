// The scheduler domain's test fixture (plan A8). Triggers and fires are written through the store's own operations;
// the passage of time (a passed occurrence, an aged `finished_at`, an expired hold) is written straight to the rows,
// the same way on every store.
import { user } from '../../../src/contract/identity.js';
import { engineOf, type Store } from '../../../src/store/port.js';
import type { BirthFireAnswer, FireHold, TriggerDefinition, TriggerRef, TriggerRow, TriggerSeen } from '../../../src/store/scheduler/types.js';
import { withFreshStore, type Leg, type Target } from '../harness.js';
import { countRows, rowOf } from '../admission/fixture.js';
import { admitRun } from '../tool-calls/fixture.js';
import { ageRows, setAgo } from '../queue/fixture.js';

export { countRows, rowOf, ageRows, setAgo };
export const O = 'org-s';
export const EXTRA = { packages: ['scheduler' as const, 'queue' as const] };

/** A fresh store with the scheduler's (and the queue's) tables. */
export const withScheduler = <T>(leg: Leg, fn: (s: Store, t: Target) => Promise<T>) => withFreshStore(leg, fn, EXTRA);

export const every = (extra: Partial<TriggerDefinition> = {}): TriggerDefinition => ({ ownerKind: 'user', workflowName: 'report', input: { n: 1 }, kind: 'every', everyMs: 60_000, maxAttempts: 3, ...extra });
export const oneShot = (atMs: number, extra: Partial<TriggerDefinition> = {}): TriggerDefinition => ({ ownerKind: 'user', workflowName: 'remind', input: {}, kind: 'at', atMs, maxAttempts: 3, ...extra });

export const ref = (orgId = O, triggerId = 't', ownerKey = 'ann'): TriggerRef => ({ orgId, ownerKey, triggerId });

/** A trigger registered due now (its first occurrence a second ago). */
export const register = (s: Store, r: TriggerRef = ref(), def: TriggerDefinition = every(), extra: Partial<Parameters<Store['scheduler']['registerTrigger']>[0]> = {}) =>
  s.scheduler.registerTrigger({ orgId: r.orgId, ownerKey: r.ownerKey, triggerId: r.triggerId, definition: def, firstRunAt: Date.now() - 1000, ...extra });

export async function read(s: Store, r: TriggerRef = ref()): Promise<TriggerRow> {
  const row = await s.scheduler.readTrigger({ orgId: r.orgId, ownerKey: r.ownerKey, triggerId: r.triggerId });
  if (!row) throw new Error(`no trigger ${JSON.stringify(r)}`);
  return row;
}

/** Hold and freeze the trigger's next fire (the occurrence is its `next_run_at`, the calendar goes on a minute later). */
export async function hold(s: Store, r: TriggerRef = ref(), o: { processId?: string; ttlMs?: number } = {}): Promise<FireHold> {
  const row = await read(s, r);
  const h = await s.scheduler.holdFire({ ref: r, seen: row.seen, slotAt: row.nextRunAtMs, resumeAt: row.definition.kind === 'at' ? null : row.nextRunAtMs + 60_000, ttlMs: o.ttlMs ?? 30_000, ...(o.processId ? { processId: o.processId, holdId: 'h1' } : {}) });
  if (!h) throw new Error('not held');
  return h;
}

export async function birth(s: Store, h: FireHold): Promise<BirthFireAnswer> {
  const row = await read(s, h.ref);
  return s.scheduler.birthFire({ ref: h.ref, token: h.token, seen: row.seen, ttlMs: 30_000 });
}

/** A fire under way: held, born, entered, its run admitted (the run's own entry, a new epoch). */
export async function entered(s: Store, r: TriggerRef = ref(), o: { processId?: string } = {}): Promise<{ hold: FireHold; runId: string; seen: TriggerSeen }> {
  const h = await hold(s, r, o);
  const b = await birth(s, h);
  if (b.kind !== 'born' && b.kind !== 'continued') throw new Error(`not born: ${b.kind}`);
  const e = await s.scheduler.countEntry({ ref: r, token: h.token, seen: b.seen, attemptEpoch: b.attemptEpoch ?? 0 });
  if (e.kind !== 'entered') throw new Error(`not entered: ${e.kind}`);
  await admitRun(s, r.orgId, b.runId, { caller: user(r.ownerKey, r.orgId), startedBy: 'fire', kind: 'workflow', entityName: 'report' });
  return { hold: h, runId: b.runId, seen: e.seen };
}

export const triggerRow = (s: Store, r: TriggerRef = ref()) => rowOf(s, 'triggers', { org_id: r.orgId, owner_key: r.ownerKey, trigger_id: r.triggerId }, {
  status: 'text', fire_count: 'int', attempts: 'int', fire_entries: 'int', slot_born: 'bool', born_next: 'text', fire_token: 'text', deferrals: 'int', fires_given_up: 'int',
  last_error: 'text', finished_at: 'time', slot: 'time',
});
/** A row deleted by key, the same way on every store (a deletion this package does not own). */
export async function deleteRow(s: Store, table: string, key: Record<string, string>): Promise<void> {
  const e = engineOf(s);
  if (e.family !== 'sql') { await e.coll(table).deleteMany({ $and: Object.entries(key).map(([k, v]) => ({ [k]: v })) }); return; }
  const ks = Object.keys(key);
  await e.query(`DELETE FROM ${e.dialect.table(table)} WHERE ${ks.map((c, i) => `${e.dialect.id(c)} = $${i + 1}`).join(' AND ')}`, Object.values(key));
}

export const runRow =(s: Store, runId: string, orgId = O) => rowOf(s, 'runs', { org_id: orgId, run_id: runId }, { held_by_owner: 'bool', ended_at: 'time', outcome: 'text', canceled_at: 'time' });
