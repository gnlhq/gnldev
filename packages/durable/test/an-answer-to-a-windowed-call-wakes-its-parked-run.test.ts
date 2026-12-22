// Every answer wakes: when a person answers a call that a run is parked on, the run is woken in the same
// transaction as the answer, and continues.
//
// A run calls a side-effect tool that throws after its effect: the call is in doubt and the run parks waiting for
// a person. The person answers "it ran" (declareInDoubtDone) or "it did not run" (declareInDoubtNotDone). Cells:
// the call is windowed (idempotency: 'args') or not (the control), times both answers, on every store the suite
// reaches (in-memory, SQLite; Postgres, MySQL, MariaDB, MongoDB when their URLs are set).
//
// Asserted per cell: (1) right after the answer the run's execution record is woken (`awaitsWoken`), and (2) a
// fresh process (new storage on the same data + createGnl, whose sweep continues the run) takes the run to its end:
// "it ran" -> completed with the effect run once; "it did not run" -> as the non-windowed call (the run completes
// and the effect runs again). The windowed cell must behave like the control.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  createGnl, gnlTool, pendingWork, declareInDoubtDone, declareInDoubtNotDone, readRunOutcome, InMemoryStorage, type Storage,
} from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { MYSQL_SERVERS, MONGO_URL, freshDatabase, freshPostgresDatabase, freshMongoDatabase } from './real-backends.js';
import { execRowOf } from './fixtures/exec-store.js';
import { scriptedSiblingModel } from './fixtures/outcome-unknown-sibling-scenario.js';

const ends: Array<() => unknown> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });

/** A world: `open()` gives a storage on the same data every time it is called (a new process's view of the store). */
interface World { open(): Storage; shared: boolean }
const WORLDS: Array<[string, () => Promise<World>]> = [
  ['InMemory', async () => { const s = new InMemoryStorage(); return { open: () => s, shared: true }; }],
  ['Sqlite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gnl-wake-'));
    ends.push(() => rmSync(dir, { recursive: true, force: true }));
    return { open: () => new SqliteStorage(join(dir, 's.db')), shared: false };
  }],
];
if (process.env.GNL_PG_URL) {
  WORLDS.push(['Postgres (real)', async () => {
    const url = await freshPostgresDatabase(process.env.GNL_PG_URL!);
    return { open: () => new PostgresStorage({ connectionString: url }), shared: false };
  }]);
}
for (const { name, url } of MYSQL_SERVERS) {
  WORLDS.push([`${name} (real)`, async () => {
    const db = await freshDatabase(url);
    return { open: () => new MysqlStorage({ connectionString: db }), shared: false };
  }]);
}
if (MONGO_URL) {
  WORLDS.push(['MongoDB (real)', async () => {
    const db = freshMongoDatabase();
    return { open: () => new MongoStorage({ connectionString: db }), shared: false };
  }]);
}

type Answer = 'it ran' | 'it did not run';
interface Seen { pays: number; woken: boolean | undefined; status: string | undefined; inDoubtBefore: boolean; answered: boolean }

/** Run to the park, answer, read the record, then continue in a fresh process and wait (bounded) for the end. */
async function world(make: () => Promise<World>, windowed: boolean, answer: Answer): Promise<Seen> {
  const w = await make();
  const runId = `wake-${windowed ? 'win' : 'plain'}-${answer === 'it ran' ? 'ran' : 'notrun'}`;
  let pays = 0;
  const tools = (fail: boolean) => ({
    pay: gnlTool(
      { description: 'pay', inputSchema: z.object({ order: z.string() }), execute: async () => { pays++; if (fail) throw new Error('gateway 502 after the charge'); return { paid: true }; } },
      { sideEffect: true, ...(windowed ? { idempotency: 'args' as const } : {}) },
    ),
  });
  const model = scriptedSiblingModel({ shape: 'pay-only', payFail: 'none' });

  const st1 = w.open();
  const g1: any = createGnl({ storage: st1, agents: { a: { model, tools: tools(true), maxSteps: 4 } } } as any);
  await g1.run('a', { runId, prompt: 'pay' }).catch(() => undefined); // parks: the call is in doubt
  await g1.close?.();
  if (!w.shared) await st1.close?.();

  const st2 = w.shared ? st1 : w.open();
  let g2: any;
  try {
    const call = ((await pendingWork(st2.runs as any)) as any).inDoubt.find((c: any) => c.runId === runId);
    const inDoubtBefore = call !== undefined;
    const decl = answer === 'it ran' ? declareInDoubtDone : declareInDoubtNotDone;
    const answered = inDoubtBefore ? await decl(st2.runs as any, call, { by: 'test' }) : false;
    // (1) the answer woke the run, in its own transaction: read before any process continues the run.
    const woken = (await execRowOf(st2.runs, runId))?.awaitsWoken;
    // (2) a fresh process continues it.
    g2 = createGnl({ storage: st2, agents: { a: { model, tools: tools(false), maxSteps: 4 } } } as any);
    const end = Date.now() + 15_000;
    let status: string | undefined;
    while (Date.now() < end) {
      status = (await readRunOutcome(st2.runs as any, runId))?.status;
      if (status === 'completed' || status === 'failed') break;
      await new Promise((r) => setTimeout(r, 200));
    }
    return { pays, woken, status, inDoubtBefore, answered };
  } finally {
    await g2?.close?.();
    if (!w.shared) await st2.close?.();
  }
}

describe.each(WORLDS)('an answer to a call a run is parked on wakes the run: %s', (_name, make) => {
  for (const windowed of [false, true]) {
    for (const answer of ['it ran', 'it did not run'] as const) {
      const cell = `${windowed ? 'windowed (idempotency: args)' : 'non-windowed (control)'} call, answered "${answer}"`;
      it(`${cell}: the run is woken by the answer and a fresh process continues it`, async () => {
        const s = await world(make, windowed, answer);
        expect(s.inDoubtBefore, 'setup: the call is listed in doubt').toBe(true);
        expect(s.answered, 'setup: the answer was taken').toBe(true);
        expect(s.woken, 'the run is marked woken in the answer\'s transaction').toBe(true);
        expect(s.status, 'a fresh process continues the run to its end').toBe('completed');
        // "it ran": no second effect. "it did not run": the call runs again, as the non-windowed call does today.
        expect(s.pays).toBe(answer === 'it ran' ? 1 : 2);
      }, 60_000);
    }
  }
});
