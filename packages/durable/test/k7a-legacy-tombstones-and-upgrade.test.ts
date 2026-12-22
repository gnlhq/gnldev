// K-7a, rulings T3 and T4: a store that carries 0.18-style tombstones (`<runId>:swept`, plain id in the key).
//
// The 0.18 world is real: written by the published 0.18 package (`legacy-018.ts`, through `k7a/due-store.ts`) and left
// un-upgraded where the test needs it. CHANGELOG: the per-birth marker and the `run-tombstones` step are gone; a database
// holding 0.18's tables is refused (`StoreUpgradeRequiredError`) until `gnl upgrade`, whose `legacy-tombstones` step carries
// 0.18's plain-id tombstones onto the store ("an id swept before the upgrade stays refused; nothing reads the journal keys
// afterwards", so the 0.18 keys are not left in place and are not asserted).
//
//   T3 until the upgrade has run, starting the framework on such a store is REFUSED with the instruction to run
//      `gnl upgrade`; after it the ids are refused with RunSweptError. A fresh store has nothing due.
//   T4 what the step must not do: a workflow step whose id is `swept`, a user record ending in `:swept` on a live run and
//      values that are not `{ at: <number> }` do not make their run refused: the run still answers (R-C15) and the
//      workflow replays without running its step again. The step killed (SIGKILL) at any write and run again: every 0.18
//      tombstone converted, nothing lost.
//
// THE GATE IS UNIVERSAL (ruling U2): on a 0.18 database EVERY way of giving birth to a run is refused with the `gnl upgrade`
// instruction until the upgrade has run: an agent (`runDurable`, `gnl.run`), `gnl.runWorkflow`, a direct `durableTool`,
// `claimRunOwner` itself.
// Real stores: SQLite file always, Postgres when GNL_PG_URL is set (a database of its own per test).
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { stepCountIs } from 'ai';
import { createGnl, toJournal, runDurable, durableTool, claimRunOwner, user, type Storage } from '../src/index.js';
import { workflow, step } from '@gnldev/workflow';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { newDueStore, seedRuns, attempt, tombstoneRows, kindsAvailable, closeAdmin, type DueStore, type Kind } from './k7a/due-store.js';
import { legacy018 } from './legacy-018.js';

vi.spyOn(console, 'warn').mockImplementation(() => {});
const stores: DueStore[] = [];
afterEach(async () => { for (const s of stores.splice(0)) await s.drop(); });
afterAll(async () => { await closeAdmin(); });

const messageOf = (p: Promise<unknown>): Promise<string> => p.then(() => '', (e: { message?: string }) => e?.message ?? '');
const state = { effects: 0 };
const tools = { charge: { description: 'charge', sideEffect: true, recover: async () => ({ done: false as const }), execute: async () => { state.effects++; return { ok: 1 }; } } };
const model = () => createMockModel(async ({ prompt }: any) => countToolResults(prompt) === 0 ? toolCallResult('charge', 'c-0', {}) : finalTextResult('done'));
const call = (j: unknown, id: string) => runDurable({ journal: j, runId: id, model: model(), tools, prompt: 'pay once', stopWhen: stepCountIs(4) } as never);
const tablesOf = async (store: DueStore) => (await store.rows(store.kind === 'sqlite' ? 'SELECT name FROM sqlite_master ORDER BY name' : "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1")).map((r) => String(r.name));
const fresh = async (kind: Kind, ids: { live: string[]; swept: string[] }, opts: { upgrade?: boolean } = { upgrade: false }) => {
  const store = await newDueStore(kind); stores.push(store);
  await seedRuns(store, ids, opts);
  return store;
};
/** The root's `run_tombstones` rows read on a raw connection (no store is opened, so an unserved store does not refuse it). */
const rawTombstones = async (store: DueStore) => Number((await store.rows(`SELECT COUNT(*) AS n FROM gnl_run_tombstones WHERE org_id = ''`))[0]!.n);
const gnlOn = (storage: Storage) => createGnl({ storage, agents: { a: { model: model(), tools: tools as never, maxSteps: 4 } } } as never) as any;

describe.each(kindsAvailable())('legacy tombstones and the upgrade — %s', (kind: Kind) => {
  it('T3: starting the framework on a store with 0.18 tombstones is refused with the instruction to run `gnl upgrade`; nothing runs', async () => {
    const store = await fresh(kind, { live: [], swept: ['lg-1'] });
    expect(await store.ledger.count('lg-1'), 'the 0.18 run ran once').toBe(1);
    state.effects = 0;
    const storage = store.open();
    const message = await messageOf(gnlOn(storage).run('a', { runId: 'lg-1', prompt: 'pay once' }));
    expect(state.effects, 'the old tombstone was ignored and the work ran again').toBe(0);
    expect(await store.ledger.count('lg-1'), 'no ledger row was added').toBe(1);
    expect(message, 'the refusal tells the caller what to run').toMatch(/gnl upgrade/);
  });

  it('T3: a fresh id is refused too while the step is due (the store is not served); a dry run lists the step as pending', async () => {
    const store = await fresh(kind, { live: [], swept: ['lg-2'] });
    const storage = store.open();
    const message = await messageOf(gnlOn(storage).run('a', { runId: 'fresh-id', prompt: 'x' }));
    expect(message).toMatch(/gnl upgrade/);
    const dry = await (storage as any).upgrade({ dryRun: true });
    expect(dry.steps.find((s: any) => s.name === 'legacy-tombstones')).toMatchObject({ pending: true });
  });

  it('T3: after the upgrade the old tombstone refuses its id with RunSweptError and the effect count stays 1', async () => {
    const store = await fresh(kind, { live: [], swept: ['lg-3'] }, { upgrade: true });
    const a = await attempt(store, 'lg-3');
    expect([a.outcome, a.added], 'the id after the upgrade').toEqual(['RunSweptError', 0]);
    expect(await store.ledger.count('lg-3')).toBe(1);
    expect(await tombstoneRows(store), 'one store tombstone').toBe(1);
  });

  it('T3 SIBLING: a fresh store starts and serves with no upgrade, and its upgrade has nothing pending', async () => {
    const store = await newDueStore(kind); stores.push(store);
    const storage = store.open();
    state.effects = 0;
    await gnlOn(storage).run('a', { runId: 'first-run', prompt: 'x' });
    expect(state.effects).toBe(1);
    const dry = await (storage as any).upgrade({ dryRun: true });
    expect(dry.steps.filter((s: any) => s.pending).map((s: any) => s.name), 'a fresh store has no tombstone step due').not.toContain('legacy-tombstones');
  });

  it('T4 (R-C13): the upgrade carries the 0.18 tombstones; a workflow step named `swept` returning { at }, a user `:swept` record on a run that has other records, and values that are not { at: number } do not refuse their runs, the real tombstones refuse their ids, the live runs still answer, and the workflow replays without running its step again', async () => {
    const store = await fresh(kind, { live: ['usr-1', 'odd-1', 'odd-2'], swept: ['real-1', 'real-2'] });
    // The 0.18 package writes the rest of the world: a workflow run whose step is named `swept`, and the odd `:swept` records.
    const old = await legacy018();
    const oldWorkflow = (await old.load('workflow')) as { workflow: any; step: any };
    let stepRuns = 0;
    const defineWf = (w: typeof workflow, st: typeof step) => w<{ n: number }>().then(st('swept', async () => { stepRuns++; return { at: 1234, note: 'my step output' }; })).then(st('b', async () => ({ ok: 2 })));
    const storage018 = store.kind === 'sqlite'
      ? new old.SqliteStorage(store.url)
      : new ((await old.load('durable', 'postgres-storage.js')).PostgresStorage as new (o: object) => any)({ connectionString: store.url });
    try {
      const j = old.toJournal(storage018.runs);
      await old.durable.createGnl({ storage: storage018, workflows: { w: defineWf(oldWorkflow.workflow, oldWorkflow.step) } }).runWorkflow('w', { n: 1 }, { runId: 'wfs-1' });
      expect(stepRuns).toBe(1);
      await j.put('usr-1:swept', { at: 5, mine: true });
      await j.put('odd-1:swept', { at: 'not a number' });
      await j.put('odd-2:swept', 'text');
      await j.put('real-2:swept', { at: Date.now() - 1000, workKeyHash: 'ab12cd34ab12cd34', workScope: 'resource' });
    } finally { await storage018.close(); }
    const effectsBefore = await store.ledger.count();
    const s = store.open();
    let report: any;
    try { report = await (s as any).upgrade(); } finally { await store.release(); }
    const stepReport = report.steps.find((x: any) => x.name === 'legacy-tombstones');
    expect(stepReport, 'the step ran').toMatchObject({ ran: true });
    // R-C1: one current tombstone per key ending in `:swept` (0.18 refused each such id).
    expect(await tombstoneRows(store), `one store tombstone per 0.18 \`:swept\` key (${JSON.stringify(stepReport?.detail)})`).toBe(2 + 4);
    for (const id of ['real-1', 'real-2']) { const a = await attempt(store, id); expect([a.outcome, a.added], `${id} after the upgrade`).toEqual(['RunSweptError', 0]); }
    // R-C15: a run with a record of its own answers with that record (replay), whatever `:swept` key sat under it.
    for (const id of ['usr-1', 'odd-1', 'odd-2']) { const a = await attempt(store, id); expect([a.outcome, a.added], `${id} has its own record`).toEqual(['ran', 0]); }
    expect(await store.ledger.count(), 'no side effect ran again').toBe(effectsBefore);
    // The workflow step is still recorded: replaying the run does not run it again, and the run is not refused.
    const after = store.open();
    const gnl2: any = createGnl({ storage: after, workflows: { w: defineWf(workflow, step) } } as never);
    await gnl2.runWorkflow('w', { n: 1 }, { runId: 'wfs-1' });
    expect(stepRuns, 'the step ran again: its record was taken for a tombstone').toBe(1);
    await gnl2.runWorkflow('w', { n: 1 }, { runId: 'wfs-2' }); // and a new run of the workflow is born
    expect(stepRuns).toBe(2);
  });
});

// ── the gate is universal (ruling U2) ───────────────────────────────────────────────────────────────
describe.each(kindsAvailable())('a 0.18 database whose upgrade is due is not served at all — %s', (kind: Kind) => {
  type Entry = [string, (storage: Storage, fresh: string) => Promise<unknown>];
  const wfDef = () => workflow<{ n: number }>().then(step('s1', async () => { state.effects++; return { ok: 1 }; }));
  const entries: Entry[] = [
    ['runDurable (an agent)', async (st, id) => call(toJournal(st.runs), id)],
    ['gnl.run (an agent through the registry)', async (st, id) => gnlOn(st).run('a', { runId: id, prompt: 'x' })],
    ['gnl.runWorkflow', async (st, id) => (createGnl({ storage: st, workflows: { w: wfDef() } } as never) as any).runWorkflow('w', { n: 1 }, { runId: id })],
    ['durableTool used directly', async (st, id) => (durableTool({ description: 'x', execute: async () => { state.effects++; return { ok: 1 }; } } as never, { journal: toJournal(st.runs), runId: id } as never, 'x') as any).execute({ a: 1 }, { toolCallId: 'c1' })],
    ['claimRunOwner (the birth itself)', async (st, id) => claimRunOwner(toJournal(st.runs) as never, id, user('ayse'))],
  ];
  for (const [name, enter] of entries) {
    it(`${name}: refused with the \`gnl upgrade\` instruction before the upgrade has run; nothing is born or run`, async () => {
      const store = await fresh(kind, { live: [], swept: ['lg-gate'] });
      state.effects = 0;
      expect(await store.ledger.count('lg-gate')).toBe(1);
      const tables = await tablesOf(store);
      const storage = store.open();
      const id = `fresh-${Math.random().toString(36).slice(2, 8)}`;
      const message = await messageOf(enter(storage, id));
      expect(state.effects, 'the entry ran work on a store that is not served').toBe(0);
      expect(message, `what ${name} said`).toMatch(/gnl upgrade/);
      expect(await tablesOf(store), 'nothing was created or written by the refused run').toEqual(tables);
    });
  }

  it('SIBLING: once the upgrade has run, the same entries are served (a fresh id is born) and the old id is refused as swept', async () => {
    const store = await fresh(kind, { live: [], swept: ['lg-gate-2'] }, { upgrade: true });
    const storage = store.open();
    for (const [name, enter] of entries) expect(await messageOf(enter(storage, `fresh-${name.length}-${Math.random().toString(36).slice(2, 6)}`)), name).not.toMatch(/gnl upgrade/);
    expect((await attempt(store, 'lg-gate-2')).outcome).toBe('RunSweptError');
  });
});

// ── killed midway, run again ────────────────────────────────────────────────────────────────────────
interface Child { signal: NodeJS.Signals | null; out: string }
const runProc = (env: Record<string, string>): Promise<Child> => new Promise((resolve) => {
  const c = spawn(process.execPath, ['--import', 'tsx', join(__dirname, 'k7a', 'sweep-proc-multi.ts')], { env: { ...process.env, ACTION: 'upgrade', NOW: '0', ...env }, cwd: join(__dirname, '..') });
  let out = '';
  c.stdout.on('data', (b: Buffer) => { out += b.toString(); });
  c.stderr.on('data', (b: Buffer) => { out += b.toString(); });
  const timer = setTimeout(() => c.kill('SIGKILL'), 90_000);
  c.on('close', (_code, signal) => { clearTimeout(timer); resolve({ signal, out }); });
});

describe.each(kindsAvailable())('the legacy-tombstones step killed at every write, then run again — %s', (kind: Kind) => {
  it('after a SIGKILL immediately before or after any write and a second run: every 0.18 tombstone converted, none made for a decoy, the decoy run still answering', { timeout: 590_000 }, async () => {
    const IDS = ['kl-1', 'kl-2', 'kl-3'];
    const seedPlace = async () => fresh(kind, { live: ['decoy'], swept: IDS });
    const procEnv = (store: DueStore) => ({ STORE: store.kind === 'sqlite' ? 'sqlite' : 'pg', URL: store.url });
    // After the kill the store may still be mid-way; what is read is the tombstone rows, never more than one per 0.18 key.
    const verify = async (store: DueStore, label: string, final: boolean): Promise<string[]> => {
      const problems: string[] = [];
      if (final) {
        // The step has run to its end (twice for a killed one), the rest of the upgrade has not: the store is not served for
        // work (unconverted 0.18 runs, the decoy's among them, must not run twice).
        const early = await attempt(store, 'kl-early');
        if (early.outcome !== 'StoreUpgradeRequiredError' || early.added !== 0) problems.push(`${label}: a birth before the upgrade finished said '${early.outcome}' (+${early.added})`);
        // What the step converted, read raw (the store is not served yet); the rest of the upgrade must not change it.
        const converted = await rawTombstones(store);
        // The rest of the upgrade, as a real upgraded store has had; it carries the live decoy run.
        const rest = store.open();
        try { await (rest as any).upgrade(); } finally { await store.release(); }
        const count = await tombstoneRows(store).catch((e: Error) => { problems.push(`${label}: the rows could not be read: ${e.message.slice(0, 80)}`); return 0; });
        if (converted !== count) problems.push(`${label}: the step left ${converted} tombstones, the finished upgrade ${count}`);
        if (count !== IDS.length) problems.push(`${label}: ${count} store tombstones, expected one per 0.18 key (${IDS.length})`);
        for (const id of IDS) { const a = await attempt(store, id); if (a.outcome !== 'RunSweptError' || a.added !== 0) problems.push(`${label}: ${id} said '${a.outcome}' (+${a.added}) after the second run`); }
        const d = await attempt(store, 'decoy'); if (d.outcome !== 'ran' || d.added !== 0) problems.push(`${label}: the decoy's own run said '${d.outcome}' (+${d.added}) (R-C15: its record answers)`);
      } else {
        // A killed step leaves the store unserved (0.18's, or an unfinished upgrade): its rows are read raw. Killed before the
        // build the table is not there yet (nothing converted).
        const count = await rawTombstones(store).catch((e: Error) => { if (/no such table|does not exist/.test(e.message)) return 0; problems.push(`${label}: the rows could not be read: ${e.message.slice(0, 80)}`); return 0; });
        if (count > IDS.length) problems.push(`${label}: ${count} tombstones for ${IDS.length} 0.18 keys`);
      }
      return problems;
    };
    const ref = await seedPlace();
    const refChild = await runProc(procEnv(ref));
    expect(refChild.out, 'the reference run finished').toMatch(/DONE upgrade/);
    const n = refChild.out.split('\n').filter((l) => l.startsWith('STMT ')).length;
    expect(n, 'writes the step sent').toBeGreaterThan(0);
    expect(await verify(ref, 'no-crash', true)).toEqual([]);
    await ref.drop(); stores.splice(stores.indexOf(ref), 1);
    let notKilled = 0;
    // Every point has a store of its own, so points are independent: a few run at once (Postgres: fewer, each point holds a ledger
    // pool and a store beside its child, all under this process's connection budget). Problems are kept per point and joined in
    // point order, so the report reads the same as when the points ran one after another.
    const points: Array<[number, 'before' | 'after']> = [];
    for (let i = 1; i <= n; i++) for (const mode of ['before', 'after'] as const) points.push([i, mode]);
    const perPoint: string[][] = points.map(() => []);
    const runPoint = async (k: number): Promise<void> => {
      const [i, mode] = points[k]!;
      const place = await seedPlace();
      try {
        const child = await runProc({ ...procEnv(place), CRASH: `${i}:${mode}` });
        if (child.signal !== 'SIGKILL') notKilled++;
        perPoint[k]!.push(...await verify(place, `${i}:${mode} (killed)`, false));
        const again = await runProc(procEnv(place));
        expect(again.out, `rerun after ${i}:${mode}`).toMatch(/DONE upgrade/);
        perPoint[k]!.push(...await verify(place, `${i}:${mode} (rerun)`, true));
      } finally { await place.drop(); stores.splice(stores.indexOf(place), 1); }
    };
    let next = 0;
    const lane = async (): Promise<void> => { while (next < points.length) await runPoint(next++); };
    const settled = await Promise.allSettled(Array.from({ length: kind === 'sqlite' ? 3 : 2 }, lane));
    for (const r of settled) if (r.status === 'rejected') throw r.reason;
    const problems = perPoint.flat();
    expect(notKilled, 'crash points that were not reached').toBe(0);
    expect(problems).toEqual([]);
  });
});
