// H7 — `readRun` hands a run's records back in the order they were first written, not in the order of a
// millisecond clock with the key as tie-break.
//
// It used to be `ORDER BY created_at, key`, `created_at` read from the WRITER's clock. Measured on Sqlite,
// pg-mem and a real Postgres (raporlar/2026-10-07-db-yapisi/ekler/h7-readrun-order/):
//   - records of one run written in the same millisecond came back by key: `model:10` before `model:2`,
//     every tool record after every step. A fast run on Sqlite did that with no clock mocked at all.
//     reconstructState then showed all assistant turns, then all tool results, and called settled tool
//     calls pending; forkRun(step 3) copied model:10 instead of model:2; rollover carried the scrambled
//     conversation; compensateRun undid charge → notify → reserve instead of notify → reserve → charge;
//   - a worker whose clock was 5 s behind resumed a run, and its steps came back BEFORE the first worker's.
// The stores now number each new row (`gnl_run_journal.ord`), and readRun orders by that number.
//
// Clock control is `vi.spyOn(Date, 'now')` — the adapters stamp `created_at` with `Date.now()`, so a
// frozen clock is every write in one millisecond, and a clock moved back is a second worker behind.
import { describe, it, expect, afterEach, vi } from 'vitest';
import pg from 'pg';
import { stepCountIs } from 'ai';
import { z } from 'zod';
import { InMemoryJournal } from '../src/journal.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { toJournal } from '../src/storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { runDurable } from '../src/run.js';
import { gnlTool } from '../src/index.js';
import { reconstructState, forkRun } from '../src/time-travel.js';
import { compensateRun } from '../src/compensation.js';
import { rolloverRun } from '../src/rollover.js';
import { mintCallId } from '../src/call-identity.js';
import { serialize } from '../src/serialize.js';
import { upgraded018, seedRun, seedModelStep, seedToolCall } from './store-seed.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';

const PG_URL = process.env.GNL_PG_URL;
const ends: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const e of ends.splice(0).reverse()) await e(); });

async function realPg(): Promise<any> {
  const admin = new pg.Client({ connectionString: PG_URL });
  await admin.connect();
  const name = `h7_t_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL!); u.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: u.toString(), max: 2 });
  ends.push(async () => { await pool.end().catch(() => {}); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
  return new PostgresStorage({ pool }).runs;
}

const STORES: Array<[string, () => Promise<any>]> = [
  ['InMemory', async () => new InMemoryJournal()],
  ['Sqlite', async () => new SqliteStorage(':memory:').runs],
];
if (PG_URL) STORES.push(['Postgres (real)', realPg]);

const STEPS = 12;
const model = () => createMockModel(async ({ prompt }: any) => {
  const n = countToolResults(prompt);
  return n < STEPS - 1 ? toolCallResult('lookup', `call-${n}`, { n }) : finalTextResult('done');
});
const tools = () => ({ lookup: { execute: async ({ n }: any) => ({ n }) } });

/** The id GNL gave the mock's `call-<i>` — the call of model step i of the run. */
const gnlCall = (runId: string, i: number) => mintCallId(`call-${i}`, runId, i, 0);

/** The order the run wrote: model:0, tool:call-0, model:1, …, model:11 (each tool key carries the call's GNL id). */
const written = (runId: string, steps = STEPS) => {
  const out: string[] = [];
  for (let i = 0; i < steps; i++) {
    out.push(`${runId}:model:${i}`);
    if (i < STEPS - 1 && i < steps) out.push(`${runId}:tool:${gnlCall(runId, i)}`);
  }
  return out;
};
const keys = async (j: any, runId: string) => (await j.readRun(runId)).map((e: any) => e.key);
const roles = (msgs: any[]) => msgs.map((m) => m.role[0]).join('');

describe.each(STORES)('H7 readRun is first-write order — %s', (_name, make) => {
  it('every record in one millisecond: write order, and the readers that follow it', async () => {
    const j = await make();
    vi.spyOn(Date, 'now').mockReturnValue(1_760_000_000_000);
    await runDurable({ runId: 'r', journal: j, model: model(), tools: tools(), stopWhen: stepCountIs(STEPS + 2), prompt: 'go' });
    vi.restoreAllMocks();
    const entries = await j.readRun('r');
    expect(entries.map((e: any) => e.key)).toEqual(written('r'));
    expect(entries.map((e: any) => e.seq)).toEqual(entries.map((_: unknown, i: number) => i));

    // reconstructState: assistant, tool, assistant, … — and at step 3 only call-1 is still open.
    expect(roles(reconstructState(entries).messages)).toBe('at'.repeat(STEPS - 1) + 'a');
    expect(reconstructState(entries, 3).pending).toEqual([{ toolCallId: gnlCall('r', 1), toolName: 'lookup' }]);

    // forkRun(step 3) copies steps 0–2 and their tools, interleaved as the source wrote them.
    const fork = await forkRun(j, 'r', 3, 'f');
    expect(fork).toMatchObject({ copiedModel: 3, copiedTool: 3 });
    expect(await keys(j, 'f')).toEqual(['f:model:0', `f:tool:${gnlCall('r', 0)}`, 'f:model:1', `f:tool:${gnlCall('r', 1)}`, 'f:model:2', `f:tool:${gnlCall('r', 2)}`]);
    expect(roles(reconstructState(await j.readRun('f')).messages)).toBe('atatat');
  });

  it('a second worker whose clock is 5 s behind resumes the run: its steps come after the first worker\'s', async () => {
    const j = await make();
    // The first worker's run waits for an approval at step 3 (a run that ended is not resumed); the second worker, its clock
    // behind, continues it with the answer.
    const gate = gnlTool({ description: 'gate', inputSchema: z.object({}).passthrough(), execute: async ({ n }: any) => ({ n }) } as any, { sideEffect: true, confirm: true } as any);
    const gated = () => createMockModel(async ({ prompt }: any) => {
      const n = countToolResults(prompt);
      return n === 3 ? toolCallResult('gate', 'call-3', { n }) : n < STEPS - 1 ? toolCallResult('lookup', `call-${n}`, { n }) : finalTextResult('done');
    });
    const t = { ...tools(), gate };
    let now = 1_760_000_100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now++);
    const first: any = await runDurable({ runId: 'r', journal: j, model: gated(), tools: t, stopWhen: stepCountIs(STEPS + 2), prompt: 'go' });
    const id = first.interrupts?.[0]?.toolCallId;
    expect(String(id), 'setup: the first worker stopped at the gate').toBe(gnlCall('r', 3));
    const before = await keys(j, 'r');
    expect(before.length, 'setup: the first worker wrote its steps').toBeGreaterThan(4);
    now -= 5_000;
    await runDurable({ runId: 'r', journal: j, model: gated(), tools: t, stopWhen: stepCountIs(STEPS + 2), prompt: 'go', approvals: { [id]: true } });
    vi.restoreAllMocks();
    const after = await keys(j, 'r');
    expect(after.slice(0, before.length), 'the first worker\'s records keep their place').toEqual(before);
    expect(after).toEqual(written('r'));
  });
});

// ── A store written before `ord` ────────────────────────────────────────────────────────────────────
// Its rows hold 0. They keep the order they always had — `(created_at, key)`, same-millisecond ties
// included, which nothing can recover — and every row written after the column, by this version or by
// an older process still running (OLD statements, which name no `ord`), follows them in write order.

describe('H7 a store written before `ord`, upgraded (Sqlite)', () => {
  it('its rows keep their order and come first after the upgrade; every later write follows in write order', async () => {
    // A 0.18 store: step 0 and its tool at t, step 1 and its tool in ONE later millisecond (that tie reads by key:
    // model:1 before tool:b, and stays so: nothing recorded which came first). The rows carry no `ord` (0).
    const { journal: j } = await upgraded018(async (old, storage) => {
      await old.put('u:model:0', { k: 'u:model:0' });
      await old.put('u:tool:z', { status: 'succeeded', output: { k: 'u:tool:z' } });
      await old.put('u:tool:b', { status: 'succeeded', output: { k: 'u:tool:b' } });
      await old.put('u:model:1', { k: 'u:model:1' });
      const at: Record<string, number> = { 'u:model:0': 1000, 'u:tool:z': 1001, 'u:tool:b': 1002, 'u:model:1': 1002 };
      for (const [k, t] of Object.entries(at)) (storage as any).db.prepare('UPDATE gnl_run_journal SET created_at = ?, ord = 0 WHERE key = ?').run(t, k);
    });
    expect(await keys(j, 'u')).toEqual(['u:model:0', 'u:tool:z', 'u:model:1', 'u:tool:b']);
    // After: this version, with a clock far behind the upgraded rows.
    vi.spyOn(Date, 'now').mockReturnValue(10);
    const epoch = await seedRun(j, 'u');
    await seedModelStep(j, 'u', { k: 2 }, { step: 2, end: 'none' });
    await seedToolCall(j, 'u', epoch, 'a', { ok: 1 });
    vi.restoreAllMocks();
    expect((await keys(j, 'u')).slice(0, 4)).toEqual(['u:model:0', 'u:tool:z', 'u:model:1', 'u:tool:b']);
    expect((await keys(j, 'u')).slice(4)).toEqual(['u:model:2', 'u:tool:a']);
  });
});

// The readers that follow the run's owner read it through the store (B3), so they are handed the journal the store
// made (`toJournal`), as a host hands one: the `runs` port itself is not a journal they accept.
const journalOf = async (make: () => Promise<any>) => { const s = await make(); return s instanceof InMemoryJournal ? s : toJournal(s); };

describe.each(STORES)('H7 readers that act on the order — %s', (_name, make) => {
  // Provider tool-call ids are random: how they sort says nothing about when they were called.
  const ids = ['toolu_9x', 'toolu_2k', 'toolu_5m'];
  const names = ['charge', 'reserve', 'notify'];
  const sagaModel = () => createMockModel(async ({ prompt }: any) => {
    const n = countToolResults(prompt);
    return n < 3 ? toolCallResult(names[n]!, ids[n]!, { id: 'A' }) : finalTextResult('placed');
  });
  const sagaTools = (undone: string[]) => Object.fromEntries(names.map((nm) => [nm, {
    execute: async () => ({ [nm]: true }),
    compensate: async () => { undone.push(nm); return { ok: true }; },
  }]));

  it('compensateRun undoes in reverse execution order (every record in one millisecond)', async () => {
    const j = await journalOf(make);
    const undone: string[] = [];
    vi.spyOn(Date, 'now').mockReturnValue(1_760_000_200_000);
    await runDurable({ runId: 's', journal: j, model: sagaModel(), tools: sagaTools(undone) as any, stopWhen: stepCountIs(6), prompt: 'order' });
    vi.restoreAllMocks();
    await compensateRun('s', { journal: j, tools: sagaTools(undone) as any });
    expect(undone).toEqual(['notify', 'reserve', 'charge']);
  });

  it('rolloverRun carries the conversation in its order (every record in one millisecond)', async () => {
    const j = await journalOf(make);
    vi.spyOn(Date, 'now').mockReturnValue(1_760_000_300_000);
    await runDurable({ runId: 'ro', journal: j, model: sagaModel(), tools: sagaTools([]) as any, stopWhen: stepCountIs(6), prompt: 'order' });
    vi.restoreAllMocks();
    const r = await rolloverRun(j, 'ro');
    const shape = (r.messages as any[]).map((m) => (m.role === 'assistant'
      ? `a(${m.content.map((p: any) => p.toolName ?? 'text').join(',')})`
      : m.role === 'tool' ? `t(${m.content[0].toolName})` : m.role[0])).join(' ');
    expect(shape).toBe('u a(charge) t(charge) a(reserve) t(reserve) a(notify) t(notify) a(text)');
  });
});
