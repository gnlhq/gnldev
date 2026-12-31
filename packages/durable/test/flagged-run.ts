// Runs as a cancel test needs them: what an older version left on a run's row (a cancel flag over an outcome that does
// not say `canceled`), written straight to the row on every store; the whole store read back as text, so "nothing was
// written" is every column of every table; and one store transaction held between its writes and its commit, so the
// order of two operations on one run is the test's and not the machine's.
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import type { MongoEngine } from '../src/store/mongo-engine.js';
import { payloadText } from '../src/store/values.js';
import { rowOf, setRunState } from './store/admission/fixture.js';
import { everyRowAsText } from './every-row.js';

async function at(given: object) {
  const s = await scopeOf(given, 'flagged-run');
  return { store: s.store as never, org: (s.at as { orgId?: string }).orgId ?? '' };
}

/** A cancel flag (`reason`, its cascade done) written over the run's row; `outcome`: what the row then says, unchanged when left out. */
export async function flagRun(given: object, runId: string, o: { outcome?: 'running' | null; reason?: string } = {}): Promise<void> {
  const { store, org } = await at(given);
  await setRunState(store, org, runId, { canceled: true, ...(o.outcome !== undefined ? { outcome: o.outcome } : {}) });
  const e = engineOf(store);
  const reason = payloadText(o.reason ?? 'older version');
  if (e.family === 'sql') {
    const d = (e as SqlEngine).dialect;
    await (e as SqlEngine).query(`UPDATE ${d.table('runs')} SET canceled_by = 'caller', cancel_reason = $1, cancel_cascade_at = ${d.storeNow} WHERE org_id = $2 AND run_id = $3`, [reason, org, runId]);
  } else {
    await (e as MongoEngine).coll('runs').updateOne({ org_id: org, run_id: runId }, [{ $set: { canceled_by: 'caller', cancel_reason: { $literal: reason }, cancel_cascade_at: '$$NOW' } }]);
  }
}

/** The run's row, the columns a cancel or an entry decides. */
export async function runRow(given: object, runId: string) {
  const { store, org } = await at(given);
  return rowOf(store, 'runs', { org_id: org, run_id: runId }, {
    outcome: 'text', status: 'text', wf_status: 'text', attempt_epoch: 'int', canceled_at: 'time', canceled_by: 'text', cancel_reason: 'json', cancel_cascade_at: 'time', ended_at: 'time',
  });
}

/**
 * Waits until the run's executor record is closed (`exec_status` empty). A caller whose run failed has its rejection before the
 * executor gives the record back (a later transaction clears `exec_*` and stamps `run_changes`), so a read taken at the
 * rejection can precede that write. The wait is a condition read from the store, up to 20 s, else it fails with a message.
 */
export async function executorClosed(given: object, runId: string): Promise<void> {
  const { store, org } = await at(given);
  for (let i = 0; i < 4000; i++) {
    const row = await rowOf(store, 'runs', { org_id: org, run_id: runId }, { exec_status: 'text' });
    if (!row || row.exec_status === null || row.exec_status === undefined) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`the executor record of run ${runId} was still open after 20 s: the rig cannot read "before" yet`);
}

/** Every column of every row the store holds. */
export const everything = async (given: object): Promise<string[]> => (await everyRowAsText(given)).sort();
/** Every column of the run's own rows (`run_id=<id>`), in every table. */
export const rowsOfRun = async (given: object, runId: string): Promise<string[]> =>
  (await everything(given)).filter((l) => l.slice(l.indexOf('|') + 1).split(' ¦ ').includes(`run_id=${runId}`));

const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };

/**
 * The first transaction an entry of a run that ended asks for on the run's row: `admitRun`, or for an agent of the registry
 * its executor's `steps.takeOver`, before any admission. While another transaction holds the row, the second never gets
 * further: SQL's skips the locked row and asks again, and is refused as busy after 5 s; MongoDB's conflicts and runs again.
 * A test that waited for `admitRun` alone waited for a transaction that only its own release would have let begin.
 */
export const ENTRY = ['admitRun', 'steps.takeOver'] as const;
/**
 * The first transaction a sweep asks for behind a held run: its removal, or, for a run it does not take (its lock is held),
 * the pass over `run_details` that follows, which on MySQL and MariaDB waits for the held run's row there.
 */
export const SWEEP = ['cancel.removeRun', 'cancel.sweepOrphans'] as const;

/**
 * Holds the next transaction labelled `first` once its body is done and before it commits, and tells when a transaction
 * labelled `second` (one of them) is asked for: `held` resolves with the first one's locks taken, `asked` with the second one behind it.
 * SQLite has one connection, so there the second operation already waits at its first statement: that is its asking.
 */
export async function holdBeforeCommit(given: object, first: string, second: string | readonly string[]) {
  const engine = engineOf((await at(given)).store) as unknown as {
    family: string; dialect?: { name: string }; query(...a: unknown[]): Promise<unknown>;
    transaction(fn: (tx: unknown) => Promise<unknown>, o?: { label?: string }): Promise<unknown>;
  };
  const held = gate(); const asked = gate(); const release = gate();
  const transaction = engine.transaction.bind(engine);
  const seconds: readonly (string | undefined)[] = typeof second === 'string' ? [second] : second;
  let done = false;
  let holding = false;
  if (engine.family === 'sql' && engine.dialect!.name === 'sqlite') {
    const query = engine.query.bind(engine);
    engine.query = (...a) => { if (holding) asked.open(); return query(...a); };
  }
  engine.transaction = (fn, o) => {
    if (seconds.includes(o?.label) || (holding && engine.dialect?.name === 'sqlite')) asked.open();
    if (done || o?.label !== first) return transaction(fn, o);
    done = true;
    return transaction(async (tx) => { const r = await fn(tx); holding = true; held.open(); await release.p; holding = false; return r; }, o);
  };
  /**
   * Waits until the sweep has either answered or asked for its removal behind the held row. A sweep that answers first
   * (it saw a living process hold the run, or found no orphan) is the better outcome: the caller releases the entry only
   * after that answer. Where the sweep can only ask (SQLite's one connection), asking is the first sign of it.
   */
  const behind = async (work: Promise<unknown>): Promise<'answered' | 'asked'> =>
    Promise.race([asked.p.then(() => 'asked' as const), work.then(() => 'answered' as const)]);
  /**
   * For a cell that must reach the removal: waits for the ask, and fails at once with a clear message if the work answers
   * without ever asking (otherwise the wait would hang).
   */
  const askedBefore = async (work: Promise<unknown>): Promise<void> => {
    if (await behind(work) === 'answered' && !(await Promise.race([asked.p.then(() => true), Promise.resolve(false)]))) {
      throw new Error('the work answered while the row was held and nothing was asked behind it: this cell no longer reaches the removal');
    }
  };
  return { held: held.p, asked: asked.p, release: release.open, behind, askedBefore };
}

/**
 * The store's rows once nothing of it is being written, for a run held in its work: the events of what the run did before
 * that point are still on their way (one after another, each a transaction). Made before the run starts, so it counts every
 * transaction; `atRest` reads the whole store until a read had no transaction under way or begun beside it.
 */
export async function watchWrites(given: object): Promise<{ atRest(): Promise<string[]> }> {
  const engine = engineOf((await at(given)).store) as unknown as { transaction(fn: unknown, o?: unknown): Promise<unknown> };
  const transaction = engine.transaction.bind(engine);
  let begun = 0; let ended = 0;
  engine.transaction = async (fn, o) => { begun++; try { return await transaction(fn, o); } finally { ended++; } };
  return {
    async atRest() {
      for (;;) {
        const before = begun;
        const quiet = begun === ended;
        const rows = await everything(given);
        if (quiet && begun === before) return rows;
      }
    },
  };
}
