// Test helper: what a run left on a Postgres database, read through the STORE (a reader opened on the same URL), in the
// shape the crash fixtures used to read raw journal rows: `[key, value]` pairs — the run's events (`<run>:ev:<seq>`), its
// outcome (`<run>:outcome`), calls (`<run>:tool:<id>`, as `readRun` gives them) and the executor's record (`__exec__:<run>`: `status`, and `awaits`
// when it is parked on a call). Nothing is written, and the reader never takes part in the store's liveness.
import { PostgresStorage } from '../../src/postgres-storage.js';
import { readRunEvents } from '../../src/index.js';
import { readRunOutcome } from '../../src/outcome.js';
import { execRowOf } from './exec-store.js';

export async function storeRowsOf(where: string, runIds: string[]): Promise<Array<[string, any]>> {
  const reader = new PostgresStorage({ connectionString: where });
  try {
    const journal = reader.runs as any;
    const out: Array<[string, any]> = [];
    for (const runId of runIds) {
      for (const e of await readRunEvents(journal, runId, 0)) out.push([`${runId}:ev:${String(e.seq).padStart(9, '0')}`, e]);
      for (const e of await journal.readRun(runId) as Array<{ key: string; value: unknown }>) if (e.key.includes(':tool:')) out.push([e.key, e.value]);
      const outcome = await readRunOutcome(journal, runId);
      if (outcome) out.push([`${runId}:outcome`, outcome]);
      const x = await execRowOf(journal, runId);
      if (x) out.push([`__exec__:${runId}`, { status: x.execStatus, ...((x.holderProcessId ?? x.lastHolder) !== null ? { owner: (x.holderProcessId ?? x.lastHolder)! } : {}), ...(x.parkedReason !== null ? { reason: x.parkedReason } : {}), ...(x.awaitsKey !== null ? { awaits: { key: x.awaitsKey, person: x.awaitsPerson } } : {}) }]);
    }
    return out;
  } finally { await reader.close(); }
}
