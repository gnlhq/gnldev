// T3/T5 across real processes: the run executes on A, the erasure comes from B, on a shared Sqlite file
// and on Postgres. Two kinds of erasure (the person, the run) at two moments (mid-answer, mid-tool).
// After it: nothing of the run is in the store, no completion notice, no execution record, and a
// follower on A ended. Also T4 across processes: another caller naming the run gets 404, not its text.
import { describe, it, expect, afterEach } from 'vitest';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { callIdsOnStore } from './store-side-rows.js';
import { newStore, startNode, post, readEvents, waitFor, stopNode, sleep, linesOf, PG_BASE, type Node, type Store } from './detached/harness.js';

const kinds: Array<'sqlite' | 'postgres'> = PG_BASE ? ['sqlite', 'postgres'] : ['sqlite'];
const live: Node[] = [];
const stores: Store[] = [];
afterEach(async () => {
  await Promise.all(live.splice(0).map(stopNode));
  stores.splice(0).forEach((s) => s.drop());
});
const node = async (s: Store, env: Record<string, string>) => { const n = await startNode(s, env); live.push(n); return n; };
const execsOf = async (n: Node): Promise<string[]> => (await fetch(n.url('/execs'))).json();
/** What the store still holds of `runId` (its run entries and its call rows), read by this process on the shared store. */
async function leftOfRun(s: Store, runId: string): Promise<string[]> {
  const storage = s.kind === 'postgres' ? new PostgresStorage({ connectionString: s.where }) : new SqliteStorage(s.where);
  try {
    const j: any = storage.runs;
    return [...(await j.readRun(runId)).map((e: { key: string }) => e.key), ...(await callIdsOnStore(j, runId))];
  } finally { await storage.close(); }
}

const moments = {
  'mid-answer': { env: { DN_NO_TOOL: '1', DN_WORDS: Array.from({ length: 150 }, (_, i) => `w${i}`).join(' '), DN_GAP_MS: '20' }, when: (evs: any[]) => evs.filter((e) => e.kind === 'text').length >= 3 },
  'mid-tool': { env: { DN_TOOL_MS: '2000' }, when: (evs: any[]) => evs.some((e) => e.kind === 'tool-call') },
} as const;

describe.each(kinds)('T3/T5 on %s', (kind) => {
  for (const what of ['subject', 'run'] as const) {
    for (const [moment, m] of Object.entries(moments)) {
      it(`T3 ${kind}: erase the ${what} ${moment} from another process → nothing comes back`, { timeout: 60_000 }, async () => {
        const s = newStore(kind); stores.push(s);
        const a = await node(s, { ...m.env, DN_SWEEP_MS: '300' });
        const b = await node(s, { ...m.env, DN_SWEEP_MS: '300' });
        const res = await post(a, '/start?stream=1', { runId: 'r-x' });
        let erased = false;
        let existed: string[] | undefined;
        const evs = await Promise.race([
          readEvents(res, (ev, all) => {
            if (!erased && m.when(all)) {
              erased = true;
              void (async () => {
                existed = [...(await leftOfRun(s, 'r-x')), ...(await execsOf(a))]; // the run's records and its executor record: rows existed before the erasure, so an empty read after it proves deletion
                await post(b, '/erase', what === 'subject' ? { kind: 'subject', subject: 'alice' } : { kind: 'run', runId: 'r-x' });
              })();
            }
            return false;
          }),
          sleep(20_000).then(() => null),
        ]);
        expect(evs, 'the follower of an erased run never ended').not.toBeNull();
        await sleep(3_000); // the executor's last writes, the sweeps
        expect(existed?.length ?? 0, 'setup: the run had records in the store when the erasure was asked for').toBeGreaterThan(0);
        expect(await leftOfRun(s, 'r-x'), 'records of the erased run in the store').toEqual([]);
        expect(await execsOf(b), 'the executor record of the erased run').not.toContain('r-x');
        expect(linesOf(`${s.effects}.hooks`), 'a completion notice for an erased run').toEqual([]);
      });
    }
  }

  it(`T4 ${kind}: another caller naming a live run gets 404, not its text`, { timeout: 60_000 }, async () => {
    const s = newStore(kind); stores.push(s);
    const env = { DN_NO_TOOL: '1', DN_WORDS: Array.from({ length: 100 }, (_, i) => `w${i}`).join(' '), DN_GAP_MS: '20' };
    const a = await node(s, env);
    const b = await node(s, env);
    expect((await (await post(a, '/start', { runId: 'r-own', caller: 'alice' })).json()).state).toBe('started');
    const r = await post(b, '/start?stream=1', { runId: 'r-own', caller: 'mallory' });
    expect(r.status).toBe(404);
    expect(await r.text()).not.toContain('w1');
    await waitFor(async () => (await execsOf(a)).length === 0, 20_000, 'the run to end');
  });
});
