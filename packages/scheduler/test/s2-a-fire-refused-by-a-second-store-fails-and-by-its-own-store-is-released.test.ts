// S-2 at the scheduler, who refused decides (CHANGELOG: "A fire, job, delivery or launch refused by another database that is not
// upgraded is an ordinary failed attempt; only the worker's own store releases it"). Both halves use real SQLite stores whose
// recorded format (`schema_version`) is lowered, so they refuse with the store's own StoreFormatError:
//   - a SECOND store refuses while the scheduler's own store serves: an ordinary failed attempt (counted, backed off, `failed` at
//     `maxAttempts`), and the triggers behind it fire;
//   - the scheduler's OWN store refuses (its format lowered at runtime): the fire is released, no attempt is spent, the trigger
//     is not failed, it says once that it waits for `gnl upgrade`, and the fire runs exactly once after the upgrade.
// SQLite files (the Postgres cell is for the server: it needs the durable due-store with one module copy of durable).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createGnl, runDurable, toJournal, user } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { workflow, step } from '@gnldev/workflow';
import { createMockModel, finalTextResult } from '../../durable/test/mock.js';
import { tmpDir, removeNow } from '../../durable/test/k7a/tmp.js';
import { scheduleWorkflow, createScheduler, listTriggers, type WorkflowRunner } from '../src/index.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) removeNow(d); });
beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}); });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The store's recorded format (`schema_version`) set to `to` (undefined: left as it is); returns what it was. */
function setFormat(file: string, to: number | undefined): number {
  const db = new DatabaseSync(file);
  try {
    const was = Number((db.prepare(`SELECT value_number AS v FROM gnl_store_facts WHERE fact_key = 'schema_version'`).get() as { v: number }).v);
    if (to !== undefined) db.prepare(`UPDATE gnl_store_facts SET value_number = ? WHERE fact_key = 'schema_version'`).run(to);
    return was;
  } finally { db.close(); }
}

describe('S-2: who refused decides — SQLite (real files)', () => {
  /** A scheduler's own store and a second store (made by this version, each seeded once); the workflow's step starts a run on the second. */
  async function world() {
    const dir = tmpDir('s2fire'); dirs.push(dir);
    const ownFile = join(dir, 'sched.db'); const secondFile = join(dir, 'second.db');
    const opened: any[] = [];
    const open = (f: string) => { const s = new SqliteStorage(f); opened.push(s); return s; };
    const closeAll = async () => { for (const s of opened.splice(0)) await s.close?.().catch(() => undefined); };
    // `effects` counts what the SECOND store's run did (its model is asked only when that store serves).
    let effects = 0;
    const onSecond = async (runId: string) => runDurable({ journal: toJournal(open(secondFile).runs), runId, model: createMockModel(async () => { effects++; return finalTextResult('done'); }), prompt: 'go', caller: user('ayse') } as never);
    const runnerOn = (f: string): WorkflowRunner => {
      const g = createGnl({ storage: open(f), workflows: { wf: workflow<{ n?: number }>().then(step('charge', async (_i: unknown, ctx: any) => { await onSecond(`second-of-${String(ctx?.runId ?? '?').replace(/[^a-z0-9]/gi, '-')}`); return { ok: true }; })) as any } } as any) as any;
      return { runWorkflow: (n: string, i: unknown, o: any) => g.runWorkflow(n, i, o) } as WorkflowRunner;
    };
    await onSecond('seed');
    await closeAll();
    // The own store is made by this version too (one birth) before the scheduler uses it.
    open(ownFile); await closeAll();
    effects = 0;
    return { ownFile, secondFile, open, closeAll, runnerOn, effects: () => effects };
  }

  it('a SECOND store that is not upgraded while the own store serves: an ordinary failed attempt — attempts counted, `failed` at maxAttempts', { timeout: 60_000 }, async () => {
    const w = await world();
    const was = setFormat(w.secondFile, 0);
    expect(was, 'setup: the second store recorded its format').toBeGreaterThan(0);
    const own = w.open(w.ownFile);
    const j = toJournal(own.runs);
    const runner = w.runnerOn(w.ownFile);
    const MAX = 3;
    const t0 = Date.now() - 50;
    await scheduleWorkflow(j, { id: 'bad', name: 'wf', at: t0, maxAttempts: MAX }, t0 - 10);
    const sched = createScheduler(j, runner, { pollMs: 20 });
    for (let i = 0; i < MAX + 4; i++) {
      await sched.poll().catch(() => undefined);
      const b: any = (await listTriggers(j)).find((t) => t.id === 'bad');
      if (b?.status === 'pending') await sleep(Math.max(0, b.nextRunAt - Date.now()) + 50);
    }
    const t: any = (await listTriggers(j)).find((x) => x.id === 'bad');
    expect(w.effects(), 'the second store ran nothing while it refused').toBe(0);
    expect(t?.attempts, 'the refusal of ANOTHER store spent no attempt').toBe(MAX);
    expect(t?.status, 'the trigger did not fail at its ceiling: it is retried for ever').toBe('failed');
    await w.closeAll();
  });

  it('the OWN store refuses (its format lowered at runtime): released — no attempt spent, the trigger not failed, it says once that it waits for `gnl upgrade`, and the fire runs exactly once after the upgrade', { timeout: 60_000 }, async () => {
    const warns: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { warns.push(String(a[0])); });
    const w = await world();
    const own = w.open(w.ownFile);
    const j = toJournal(own.runs);
    const refusing = w.runnerOn(w.ownFile);
    await scheduleWorkflow(j, { id: 't', every: 1_000, name: 'wf' }, Date.now() - 1_050);
    const before: any = (await listTriggers(j)).find((t) => t.id === 't');
    const was = setFormat(w.ownFile, 0);
    expect(was, 'setup: the own store recorded its format').toBeGreaterThan(0);
    // ONE scheduler (its slots, its backoff and its say-once state are per scheduler), polled past its doubling gaps.
    const sched = createScheduler(j, refusing, { pollMs: 20 });
    for (let i = 0; i < 12; i++) { await sched.poll().catch(() => undefined); await sleep(25); }
    expect(warns.some((x) => x.includes('gnl upgrade')), 'setup: the refusal happened').toBe(true);
    setFormat(w.ownFile, was);
    const during: any = (await listTriggers(j)).find((t) => t.id === 't');
    expect(w.effects(), 'the second store ran nothing while the own store refused').toBe(0);
    expect(during?.attempts, 'a refusal by the own store spent an attempt').toBe(before.attempts);
    expect(during?.fireCount, 'the fire count moved although nothing fired').toBe(before.fireCount);
    expect(during?.status, 'the trigger was failed by a release').not.toBe('failed');
    expect(warns.filter((x) => x.includes('gnl upgrade')).length, `it says once that it waits for gnl upgrade: ${warns.join(' | ').slice(0, 300)}`).toBe(1);

    await w.closeAll();
    const own2 = w.open(w.ownFile);
    const j2 = toJournal(own2.runs);
    const sched2 = createScheduler(j2, w.runnerOn(w.ownFile), { pollMs: 20 });
    for (let i = 0; i < 40 && w.effects() === 0; i++) { await sched2.poll().catch(() => undefined); await sleep(100); }
    expect(w.effects(), 'after the upgrade the fire ran exactly once').toBe(1);
    const after: any = (await listTriggers(j2)).find((t) => t.id === 't');
    expect(after?.attempts, 'the carried trigger has no spent attempt').toBe(0);
    await w.closeAll();
  });
});
