// The system domain's test fixture (plan A10). The domain is not wired into `openStore` yet (the judge wires it), so a
// test builds it through its factory over a store opened by the harness, wrapped by THE STORE LAYER'S FAULT
// INJECTION's domain seam the way `openStore` wraps a wired domain: a statement is then known by `system.<op>`, and the
// recorder, the stepper and the kills work on it as on every other domain.
import { faultSeams, type FaultyStore, type StatementRecord } from '../faults.js';
import type { Target } from '../harness.js';
import { engineOf, type Store } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import type { MongoEngine } from '../../../src/store/mongo-engine.js';
import { systemOps, type SystemOps } from '../../../src/store/system/ops.js';
import { sqlSystem } from '../../../src/store/system/sql.js';
import { mongoSystem } from '../../../src/store/system/mongo.js';

export { countRows, eachLeg, tick } from '../owners/fixture.js';
export { admitRun } from '../tool-calls/fixture.js';

/** The system domain over `store` (its own engine and key ring), as `openStore` will build it. */
export function systemOf(store: Store): SystemOps {
  const e = engineOf(store);
  return systemOps(() => store, e.family === 'sql' ? sqlSystem(e as SqlEngine, store.keys) : mongoSystem(e as MongoEngine, store.keys));
}

export interface SystemStore extends FaultyStore {
  readonly sys: SystemOps;
  since(operation: string, mark?: number): StatementRecord[];
  mark(): number;
}

/** The target's store with the recorder and the fault injection, and the system domain wrapped as a wired domain is. */
export async function openSystem(target: Target): Promise<SystemStore> {
  const f = faultSeams();
  const store = await target.open({ packages: ['extension', 'cache'], seams: { faults: f.seams } });
  const e = engineOf(store);
  const sys = f.seams.domain('system', systemOps(() => store, e.family === 'sql' ? sqlSystem(e as SqlEngine, store.keys) : mongoSystem(e as MongoEngine, store.keys)));
  return {
    store, sys, statements: f.statements, arm: f.arm,
    of: (op) => f.statements.filter((s) => s.operation === op),
    since: (op, mark = 0) => f.statements.slice(mark).filter((s) => s.operation === op),
    mark: () => f.statements.length,
  };
}

/** A full sha256 in hex from a small number (a description hash). */
export const fullHash = (n: number): string => n.toString(16).padStart(64, '0');

/** One raw row read through the engine (SQL) or the driver (MongoDB), for the invariants of a test. */
export async function rawRows(s: Store, table: string, where: Record<string, string>): Promise<Record<string, unknown>[]> {
  const e = engineOf(s);
  if (e.family === 'mongo') return (e as MongoEngine).coll(table).find(where).toArray();
  const d = (e as SqlEngine).dialect;
  const keys = Object.keys(where);
  const r = await (e as SqlEngine).query(`SELECT * FROM ${d.table(table)}${keys.length ? ` WHERE ${keys.map((k, i) => `${d.id(k)} = $${i + 1}`).join(' AND ')}` : ''}`, Object.values(where));
  return r.rows;
}
