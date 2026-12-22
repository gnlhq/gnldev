// S-2 gate scope (the product owner, 2026-11-19, option 1): the store's format check guards every BIRTH and every
// CONTINUATION of a run of any kind on a store whose recorded format is not this version's. A new run is refused with
// `StoreFormatError` (CHANGELOG "A store of an earlier format is not served at all"; `UpgradeRequiredError` is no longer
// thrown by the engine); a run that already exists — born before the format stopped being this version's — is refused when
// something tries to continue it, and no step, tool or router body runs. After the upgrade the same run continues and its
// body runs exactly once.
//
// The store: a real store this version created, whose recorded format fact (`schema_version`) is then set to what an
// earlier release left (`unmark`); the "upgrade" restores it (the store's own `upgrade()` converts a 0.18 database, which the
// k7a-* tests drive; here the cell is the refusal, not the conversion). Each phase opens a NEW store object (a process keeps the
// format it opened with).
//
// Kinds here: agent, workflow, batch, network, the detached executor's sweep. The scheduler, the queue and MCP have their
// own files in their packages. MySQL is not covered: the K-7a fixture (due-store) has no MySQL store.
// Real stores: SQLite file always, Postgres when GNL_PG_URL is set (a database of its own per test).
//
// PROPOSED SURFACE: none new. `UpgradeRequiredError` (name; code `upgrade_required`); `storage.upgrade()`.
import { describe, it, expect, afterEach, afterAll, vi, beforeAll } from 'vitest';
import { workflow, step, waitFor } from '@gnldev/workflow';
import {
  createGnl, toJournal, runDurable, user, claimRunOwner, DetachedRuns, inMemoryLiveness,
  type Storage, type Journal,
} from '../src/index.js';
import { createBatch } from '../src/batch.js';
import { seedExec, execRowOf } from './fixtures/exec-store.js';
import { lowerStoreFormat, restoreStoreFormat } from './k7a/lower-format.js';
import { newDueStore, attempt, kindsAvailable, closeAdmin, type DueStore, type Kind } from './k7a/due-store.js';
import { createMockModel, finalTextResult } from './mock.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const stores: DueStore[] = [];
afterEach(async () => { for (const s of stores.splice(0)) await s.drop(); });
afterAll(async () => { await closeAdmin(); });

const T = { timeout: 60_000 };
const outcomeOf = (p: Promise<unknown>): Promise<string> => p.then(() => 'ran', (e: { name?: string }) => e?.name ?? 'error');
/** A store this version created (its schema and its mark written by one birth), released. */
async function freshStore(kind: Kind): Promise<DueStore> {
  const s = await newDueStore(kind); stores.push(s);
  await claimRunOwner(toJournal(s.open().runs) as never, 'store-created', user('ayse'));
  await s.release();
  return s;
}
const FACTS = '"gnl_store_facts"';
const formats = new WeakMap<DueStore, number>();
/** The store's recorded format stops being this version's: what an earlier release left, as a NEW store object reads it. */
async function unmark(store: DueStore): Promise<void> { await store.release(); formats.set(store, await lowerStoreFormat(store)); }
/** `gnl upgrade`: the store records this version's format again. */
async function upgrade(store: DueStore): Promise<void> { await restoreStoreFormat(store, formats.get(store)!); }

describe.each(kindsAvailable())('S-2: every run kind is refused on an un-upgraded store — %s', (kind: Kind) => {
  // ── agent ──────────────────────────────────────────────────────────────────────────────────────────────────────────
  it('agent: a new run is refused with StoreFormatError and its tool body does not run', T, async () => {
    const store = await freshStore(kind);
    await unmark(store);
    const a = await attempt(store, 'agent-new');
    expect(a.outcome, `the birth was not refused: ${a.message.slice(0, 120)}`).toBe('StoreFormatError');
    expect(a.added, 'no tool body ran').toBe(0);
  });

  it('agent: an existing run whose model failed is refused on continuation, the model is not called; after the upgrade it continues once', T, async () => {
    const store = await freshStore(kind);
    const runId = 'agent-existing';
    const seen = { phase: 'seed' as 'seed' | 'after', calls: 0 };
    const model = () => createMockModel(async () => { if (seen.phase === 'seed') throw new Error('model unavailable'); seen.calls++; return finalTextResult('done'); });
    const drive = (s: Storage) => runDurable({ journal: toJournal(s.runs), runId, model: model(), prompt: 'go', caller: user('ayse') } as never);
    expect(await outcomeOf(drive(store.open())), 'setup: the first attempt fails in the model').not.toBe('ran');
    await unmark(store);
    seen.phase = 'after';
    expect(await outcomeOf(drive(store.open())), 'the continuation of an existing agent run is refused').toBe('StoreFormatError');
    expect(seen.calls, 'no model call on an un-upgraded store').toBe(0);
    await upgrade(store);
    const r: any = await drive(store.open());
    expect(r?.text, 'after the upgrade the run continues').toBe('done');
    expect(seen.calls, 'exactly one model call after the upgrade').toBe(1);
  });

  // ── workflow ───────────────────────────────────────────────────────────────────────────────────────────────────────
  const waitingWorkflow = (gate: { open: boolean }, bodies: { n: number }) =>
    workflow<{ order: string }>()
      .then(waitFor('gate', async () => (gate.open ? { open: true } : null)))
      .then(step('charge', async () => { bodies.n++; return { charged: true }; }));

  it('workflow: a new run is refused with StoreFormatError and no step body runs', T, async () => {
    const store = await freshStore(kind);
    await unmark(store);
    const bodies = { n: 0 };
    const gnl = createGnl({ storage: store.open(), workflows: { w: waitingWorkflow({ open: true }, bodies) } } as never);
    expect(await outcomeOf(gnl.runWorkflow('w', { order: 'o-1' }, { runId: 'wf-new', caller: user('ayse') } as never))).toBe('StoreFormatError');
    expect(bodies.n, 'no step body ran').toBe(0);
  });

  it('workflow: an existing suspended run is refused on continuation and its next step does not run; after the upgrade it runs exactly once', T, async () => {
    const store = await freshStore(kind);
    const runId = 'wf-existing';
    const gate = { open: false }; const bodies = { n: 0 };
    const call = (s: Storage) => (createGnl({ storage: s, workflows: { w: waitingWorkflow(gate, bodies) } } as never) as any)
      .runWorkflow('w', { order: 'o-1' }, { runId, caller: user('ayse') });
    const first: any = await call(store.open());
    expect(first?.suspended, 'setup: the run suspends at its gate').toBe(true);
    await unmark(store);
    gate.open = true;
    expect(await outcomeOf(call(store.open())), 'the continuation of an existing workflow run is refused').toBe('StoreFormatError');
    expect(bodies.n, 'no step body ran on an un-upgraded store').toBe(0);
    await upgrade(store);
    const done: any = await call(store.open());
    expect(done?.suspended, 'after the upgrade the run continues').toBe(false);
    expect(bodies.n, 'the step body ran exactly once').toBe(1);
  });

  // ── batch ──────────────────────────────────────────────────────────────────────────────────────────────────────────
  const payTool = (state: { n: number }) => ({
    description: 'pay', sideEffect: true,
    recover: async () => ({ done: false as const }),
    semanticIdentity: { keys: ['ref'], amountFields: ['amount'] },
    effectClass: 'transactional' as const,
    execute: async (args: unknown) => { state.n += 1; return { paid: true, args }; },
  });
  const batchOf = (s: Storage, state: { n: number }) => createBatch(toJournal(s.runs) as never, {
    tool: payTool(state) as never, toolName: 'pay', itemKey: (i: unknown) => (i as { ref: string }).ref, resourceId: 'acct-1', onDuplicate: 'suspend-item',
  });

  it('batch: a new batch is refused with StoreFormatError and no item body runs', T, async () => {
    const store = await freshStore(kind);
    await unmark(store);
    const state = { n: 0 };
    const b = batchOf(store.open(), state);
    const list = [{ ref: 'F-1', amount: 10 }];
    expect(await outcomeOf((async () => b.run('b-new', list, { planToken: (await b.preflight('b-new', list)).token }))())).toBe('StoreFormatError');
    expect(state.n, 'no item body ran').toBe(0);
  });

  it('batch: an existing suspended item answered "approve" is refused on continuation and does not run; after the upgrade it runs exactly once', T, async () => {
    const store = await freshStore(kind);
    const state = { n: 0 };
    const l1 = [{ ref: 'F-1', amount: 10 }];
    {
      const b = batchOf(store.open(), state);
      await b.run('b1', l1, { planToken: (await b.preflight('b1', l1)).token });
      const r2 = await b.run('b2', l1, { planToken: (await b.preflight('b2', l1)).token });
      expect(r2.summary.suspended, 'setup: the repeat of F-1 in a second batch suspends').toBe(1);
      expect(state.n, 'setup: one body so far').toBe(1);
    }
    await unmark(store);
    {
      const b = batchOf(store.open(), state);
      expect(await outcomeOf((async () => b.run('b2', l1, { planToken: (await b.preflight('b2', l1)).token, approvals: { 'item:F-1': true } }))()), 'the continuation of an existing batch item is refused').toBe('StoreFormatError');
      expect(state.n, 'the approved item did not run on an un-upgraded store').toBe(1);
    }
    await upgrade(store);
    {
      const b = batchOf(store.open(), state);
      const token = (await b.preflight('b2', l1)).token;
      const r = await b.run('b2', l1, { planToken: token, approvals: { 'item:F-1': true } });
      expect(r.summary.done, 'after the upgrade the approved item runs').toBe(1);
      expect(state.n, 'exactly one more body').toBe(2);
    }
  });

  // ── network ────────────────────────────────────────────────────────────────────────────────────────────────────────
  function networkRig() {
    const seen = { phase: 'seed' as 'seed' | 'after', router: 0, member: 0 };
    const router = createMockModel(async () => {
      if (seen.phase === 'seed') throw new Error('router unavailable');
      seen.router++;
      return finalTextResult(JSON.stringify({ action: 'final', answer: 'done' }));
    });
    const member = createMockModel(async () => { seen.member++; return finalTextResult('member done'); });
    const gnlOn = (s: Storage) => createGnl({ storage: s, agents: { m: { model: member, description: 'member' } }, networks: { n: { router, agents: ['m'], maxIterations: 2 } } } as never) as any;
    return { seen, gnlOn };
  }

  it('network: a new run is refused with StoreFormatError and its router is not called', T, async () => {
    const store = await freshStore(kind);
    await unmark(store);
    const { seen, gnlOn } = networkRig();
    seen.phase = 'after';
    expect(await outcomeOf(gnlOn(store.open()).runNetwork('n', { runId: 'net-new', task: 'go', caller: user('ayse') }))).toBe('StoreFormatError');
    expect(seen.router + seen.member, 'no router or member call').toBe(0);
  });

  it('network: an existing run whose router failed is refused on continuation, the router is not called; after the upgrade it continues once', T, async () => {
    const store = await freshStore(kind);
    const { seen, gnlOn } = networkRig();
    const call = (s: Storage) => gnlOn(s).runNetwork('n', { runId: 'net-existing', task: 'go', caller: user('ayse') });
    expect(await outcomeOf(call(store.open())), 'setup: the first attempt fails in the router').not.toBe('ran');
    await unmark(store);
    seen.phase = 'after';
    expect(await outcomeOf(call(store.open())), 'the continuation of an existing network run is refused').toBe('StoreFormatError');
    expect(seen.router + seen.member, 'no router or member call on an un-upgraded store').toBe(0);
    await upgrade(store);
    await call(store.open());
    expect(seen.router, 'exactly one router call after the upgrade').toBe(1);
  });

  // ── detached executor ──────────────────────────────────────────────────────────────────────────────────────────────
  // The sweep takes over a run whose process is gone. The launch below is the engine's continuation as the executor's
  // `resume` hands it (it reads the run's record on the store first: the store's format check, as `resumeRun`/`streamDurable`
  // meet it), then the body.
  it('detached: the sweep does not continue a run on an un-upgraded store; after the upgrade the sweep continues it and the body runs exactly once', T, async () => {
    const store = await freshStore(kind);
    const runId = 'det-existing';
    {
      const s = store.open(); const j = toJournal(s.runs) as unknown as Journal;
      await seedExec(j, runId, { agent: 'support', past: true, caller: user('ayse') }); // a run that had begun, held by a process that died
    }
    await unmark(store);
    let bodies = 0;
    const executorOn = (s: Storage, id: string) => new DetachedRuns({
      journal: s.runs as unknown as Journal, liveness: inMemoryLiveness(id), sweepMs: 0,
      resume: (_rec: any, runJournal: any) => async () => { await execRowOf(runJournal as never, runId); bodies++; return { fullStream: (async function* () { /* the run's end */ })() }; },
    });
    {
      const b = executorOn(store.open(), 'B-unupgraded');
      // The executor's own store refuses at its first read: the sweep meets the refusal and takes nothing over.
      expect(await outcomeOf(b.sweep()), 'the sweep meets the store\'s refusal').toBe('StoreFormatError');
      await b.close();
      expect(bodies, 'no body ran on an un-upgraded store').toBe(0);
    }
    await upgrade(store);
    {
      const c = executorOn(store.open(), 'C-upgraded');
      await c.sweep();
      await vi.waitFor(() => { expect(bodies).toBeGreaterThan(0); }, { timeout: 10_000 }).catch(() => undefined);
      await c.close();
      expect(bodies, 'after the upgrade the sweep continues the run and its body runs exactly once').toBe(1);
    }
  });
});
