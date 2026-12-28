// How a batch reports an item whose call gave no plain answer, what the next run of the batch does with it, and what the
// store keeps for it, on every store. The rule is one: a side effect that may have happened is not done again until a
// person says that it did not. So an item is
//   `in-doubt` when its body started and left no answer: not executed by a re-run; after a person's "it happened" it is
//              `replayed`, after "it did not" it runs once; the plan names it (`BatchPlan.inDoubt`);
//   `canceled` when its run was canceled before its call was answered (an answered call stands);
//   `not-run`  when another live worker holds it: nothing is written for it here, that worker's own report stands;
//   `failed`   when every attempt it may have failed.
// Every item is counted once, in the summary's own name for its outcome.
//
// ORDER, NOT TIMING: a worker "holds" an item while its body waits on a latch.
import { describe, it, expect } from 'vitest';
import { createBatch, cancelAgentRun, pendingWork, declareInDoubtDone, declareInDoubtNotDone, ToolDidNotRunError, toJournal, user, type BatchItemOutcome, type Storage } from '../src/index.js';
import { BATCH_ITEM_OUTCOMES } from '../src/store/queue/rules.js';
import { scopeOf } from '../src/store-scope.js';
import type { Store } from '../src/store/port.js';
import { STORES } from './cancel-test-stores.js';
import { everything, runRow } from './flagged-run.js';
import { rowOf } from './store/admission/fixture.js';

const latch = () => { let enter!: () => void; let open!: () => void; const entered = new Promise<void>((r) => { enter = r; }); const opened = new Promise<void>((r) => { open = r; }); return { entered, open, pass: async () => { enter(); await opened; } }; };
type Item = { ref: string; amount?: number };
const items = (...refs: string[]): Item[] => refs.map((ref) => ({ ref }));

async function rig(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as any;
  const scope = await scopeOf(journal, 'batch-item-endings');
  const store = scope.store as unknown as Store;
  const org = (scope.at as { orgId?: string }).orgId ?? '';
  const bodies: Record<string, number> = {};
  /** What the body of an item does this time; else it pays. */
  const acts: Record<string, (() => Promise<unknown>) | undefined> = {};
  const batch = (tool: object = {}, cfg: object = {}) => createBatch(storage.runs as never, {
    toolName: 'pay', itemKey: (i: unknown) => (i as Item).ref, caller: user('ann'), resourceId: 'ann', ...cfg,
    tool: { description: 'pay', sideEffect: true, execute: async (i: Item) => { bodies[i.ref] = (bodies[i.ref] ?? 0) + 1; return acts[i.ref] ? acts[i.ref]!() : { paid: i.ref }; }, ...tool },
  } as never);
  const stored = async (batchId: string, itemKey: string) => (await rowOf(store, 'batch_items', { org_id: org, batch_id: batchId, item_key: itemKey }, { outcome: 'text' }))?.outcome;
  /** One run of the batch as a host makes it (plan, then run): the items' outcomes, checked against the summary and the runs. */
  const run = async (b: ReturnType<typeof batch>, id: string, list: Item[], opts: object = {}) => {
    const r = await b.run(id, list, { planToken: (await b.preflight(id, list)).token, ...opts });
    expect(Object.keys(r.summary).sort()).toEqual([...BATCH_ITEM_OUTCOMES].sort());
    for (const o of BATCH_ITEM_OUTCOMES) expect(r.summary[o], o).toBe(r.items.filter((i) => i.outcome === o).length);
    expect(Object.values(r.summary).reduce((a, n) => a + n, 0)).toBe(list.length);
    return Object.fromEntries(r.items.map((i) => [i.itemKey, i.outcome])) as Record<string, BatchItemOutcome>;
  };
  const plan = async (b: ReturnType<typeof batch>, id: string, list: Item[]) => {
    const p = await b.preflight(id, list);
    return { fresh: p.fresh, done: p.exactRepeats.map((x) => x.itemKey), suspended: p.suspended.map((x) => x.itemKey), inDoubt: p.inDoubt.map((x) => x.itemKey) };
  };
  const row = async (batchId: string, key: string) => (await runRow(journal, `batch:${batchId}:${key}`))?.status;
  return { storage, journal, store, org, bodies, acts, batch, stored, run, plan, row };
}
type Rig = Awaited<ReturnType<typeof rig>>;
const hangUp = async () => { throw new Error('socket hang up'); };

describe.each(STORES)('how a batch item\'s call ended — %s', (_name, make) => {
  describe('an item whose side effect may have happened', () => {
    /** Item A's body threw after it started; B beside it paid. */
    const doubtful = async (r: Rig) => {
      const b = r.batch();
      r.acts.A = hangUp;
      expect(await r.run(b, 'x', items('A', 'B'))).toEqual({ A: 'in-doubt', B: 'done' });
      r.acts.A = undefined;
      return b;
    };

    it('is in doubt, not failed: a re-run does not execute it, the plan names it, its run waits', async () => {
      const r = await rig(make);
      const b = await doubtful(r);
      expect(await r.stored('x', 'A')).toBe('in-doubt');
      expect(await r.row('x', 'A')).toBe('running');
      expect(await r.plan(b, 'x', items('A', 'B', 'C'))).toEqual({ fresh: 1, done: ['B'], suspended: [], inDoubt: ['A'] });
      for (const _again of [1, 2]) expect(await r.run(b, 'x', items('A', 'B'))).toEqual({ A: 'in-doubt', B: 'replayed' });
      expect(r.bodies).toEqual({ A: 1, B: 1 });
      expect((await pendingWork(r.journal)).inDoubt.map((x) => [x.runId, x.toolCallId])).toEqual([['batch:x:A', 'item:A']]);
      expect(await r.stored('x', 'A')).toBe('in-doubt');
    });

    it('a person says it happened: replayed, never executed again', async () => {
      const r = await rig(make);
      const b = await doubtful(r);
      const [q] = (await pendingWork(r.journal)).inDoubt;
      expect(await declareInDoubtDone(r.journal, q!, { by: 'op', output: { paid: 'by hand' } } as never)).toBe(true);
      expect(await r.plan(b, 'x', items('A', 'B'))).toEqual({ fresh: 0, done: ['A', 'B'], suspended: [], inDoubt: [] });
      for (const _again of [1, 2]) expect(await r.run(b, 'x', items('A', 'B'))).toEqual({ A: 'replayed', B: 'replayed' });
      expect(r.bodies).toEqual({ A: 1, B: 1 });
      expect(await r.row('x', 'A')).toBe('completed');
      expect(await r.stored('x', 'A')).toBe('replayed');
    });

    it('a person says it did not happen: executed once, then replayed', async () => {
      const r = await rig(make);
      const b = await doubtful(r);
      const [q] = (await pendingWork(r.journal)).inDoubt;
      expect(await declareInDoubtNotDone(r.journal, q!, { by: 'op' } as never)).toBe(true);
      expect(await r.plan(b, 'x', items('A', 'B'))).toEqual({ fresh: 1, done: ['B'], suspended: [], inDoubt: [] });
      expect(await r.run(b, 'x', items('A', 'B'))).toEqual({ A: 'done', B: 'replayed' });
      expect(await r.run(b, 'x', items('A', 'B'))).toEqual({ A: 'replayed', B: 'replayed' });
      expect(r.bodies).toEqual({ A: 2, B: 1 });
      expect(await r.row('x', 'A')).toBe('completed');
    });

    it('its run canceled instead: canceled, and no longer a question; not executed', async () => {
      const r = await rig(make);
      const b = await doubtful(r);
      expect(await cancelAgentRun(r.journal, 'batch:x:A', { reason: 'stop' })).toEqual({ canceled: true });
      expect(await r.run(b, 'x', items('A', 'B'))).toEqual({ A: 'canceled', B: 'replayed' });
      expect(r.bodies).toEqual({ A: 1, B: 1 });
      expect(await r.stored('x', 'A')).toBe('canceled');
      expect(await r.row('x', 'A')).toBe('canceled');
    });
  });

  describe('an item whose run is canceled', () => {
    it('while its body runs: a body that then throws is canceled, one that returns is done; the others go on; a re-run executes neither again', async () => {
      const r = await rig(make);
      const b = r.batch();
      r.acts.E = async () => { expect(await cancelAgentRun(r.journal, 'batch:x:E')).toEqual({ canceled: true }); return { paid: 'E' }; };
      r.acts.F = async () => { expect(await cancelAgentRun(r.journal, 'batch:x:F')).toEqual({ canceled: true }); throw new Error('stopped'); };
      expect(await r.run(b, 'x', items('E', 'F', 'G'))).toEqual({ E: 'done', F: 'canceled', G: 'done' });
      expect([await r.row('x', 'E'), await r.row('x', 'F'), await r.row('x', 'G')]).toEqual(['canceled', 'canceled', 'completed']);
      r.acts.E = r.acts.F = undefined;
      expect(await r.run(b, 'x', items('E', 'F', 'G'))).toEqual({ E: 'replayed', F: 'canceled', G: 'replayed' });
      expect(r.bodies).toEqual({ E: 1, F: 1, G: 1 });
      expect([await r.stored('x', 'E'), await r.stored('x', 'F')]).toEqual(['replayed', 'canceled']);
    });

    it('while it waits for an approval: canceled; a yes after that does not execute it', async () => {
      const r = await rig(make);
      const b = r.batch({ confirm: true });
      expect(await r.run(b, 'x', items('H', 'I'))).toEqual({ H: 'suspended', I: 'suspended' });
      expect(await r.plan(b, 'x', items('H', 'I'))).toEqual({ fresh: 0, done: [], suspended: ['H', 'I'], inDoubt: [] });
      await cancelAgentRun(r.journal, 'batch:x:H');
      expect(await r.run(b, 'x', items('H', 'I'), { approvals: { 'item:H': true, 'item:I': true } })).toEqual({ H: 'canceled', I: 'done' });
      expect(r.bodies).toEqual({ I: 1 });
      expect(await r.stored('x', 'H')).toBe('canceled');
    });

    it('after it was done: a cancel says it ended, and it is replayed', async () => {
      const r = await rig(make);
      const b = r.batch();
      await r.run(b, 'x', items('A'));
      expect(await cancelAgentRun(r.journal, 'batch:x:A')).toEqual({ canceled: false, ended: 'completed' });
      expect(await r.run(b, 'x', items('A'))).toEqual({ A: 'replayed' });
      expect(r.bodies).toEqual({ A: 1 });
    });
  });

  it.each(['pays', 'leaves it in doubt'] as const)('an item another live worker holds is not-run here, and nothing is written for it; that worker, which %s, records its own ending', async (then) => {
    const r = await rig(make);
    const b = r.batch();
    const g = latch();
    r.acts.J = async () => { await g.pass(); if (then !== 'pays') throw new Error('socket hang up'); return { paid: 'J' }; };
    const holder = r.run(b, 'x', items('J'));
    await g.entered;
    const mine = async () => (await everything(r.journal)).filter((l) => l.startsWith('batch_items|'));
    const before = await mine();
    expect(await r.plan(b, 'x', items('J')), 'a live claim is no doubt: its worker answers it').toMatchObject({ inDoubt: [] });
    expect(await r.run(b, 'x', items('J'))).toEqual({ J: 'not-run' });
    expect(await mine()).toEqual(before);
    expect(r.bodies).toEqual({ J: 1 });
    g.open();
    const ends = then === 'pays' ? 'done' : 'in-doubt';
    expect(await holder).toEqual({ J: ends });
    expect(await r.stored('x', 'J')).toBe(ends);
    r.acts.J = undefined;
    expect(await r.run(b, 'x', items('J'))).toEqual({ J: then === 'pays' ? 'replayed' : 'in-doubt' });
    expect(r.bodies).toEqual({ J: 1 });
  });

  it('an idempotent tool\'s item is attempted up to its limit, then failed, its run failed with it; a re-run does not go past the limit', async () => {
    const r = await rig(make);
    const b = r.batch({ idempotent: true, maxRetries: 2 });
    r.acts.L = async () => { throw new Error('down'); };
    expect(await r.run(b, 'x', items('L'))).toEqual({ L: 'failed' });
    expect(r.bodies).toEqual({ L: 2 });
    expect(await r.row('x', 'L')).toBe('failed');
    r.acts.L = undefined;
    expect(await r.run(b, 'x', items('L'))).toEqual({ L: 'failed' });
    expect(r.bodies).toEqual({ L: 2 });
    expect(await r.row('x', 'L')).toBe('failed');
    expect(await r.stored('x', 'L')).toBe('failed');
  });

  it('a body that says it did not run is failed, not in doubt, and is executed by the next run', async () => {
    const r = await rig(make);
    const b = r.batch();
    r.acts.K = async () => { throw new ToolDidNotRunError('refused at the door'); };
    expect(await r.run(b, 'x', items('K'))).toEqual({ K: 'failed' });
    expect(await r.plan(b, 'x', items('K'))).toEqual({ fresh: 1, done: [], suspended: [], inDoubt: [] });
    r.acts.K = undefined;
    expect(await r.run(b, 'x', items('K'))).toEqual({ K: 'done' });
    expect(r.bodies).toEqual({ K: 2 });
  });

  it('a tool with recover(): in doubt while recover() cannot tell, and named so by the plan; once it says "it did not happen" the item is executed once more, in all', async () => {
    const r = await rig(make);
    let known = false;
    const b = r.batch({ recover: async () => { if (!known) throw new Error('cannot tell yet'); return { done: false }; } });
    r.acts.R = hangUp;
    expect(await r.run(b, 'x', items('R'))).toEqual({ R: 'in-doubt' });
    r.acts.R = undefined;
    expect(await r.run(b, 'x', items('R'))).toEqual({ R: 'in-doubt' });
    expect(r.bodies).toEqual({ R: 1 });
    known = true;
    const p = await b.preflight('x', items('R'));
    expect(p.inDoubt.map((i) => i.itemKey)).toEqual(['R']);
    expect(p.inDoubt[0]!.detail).toContain('recover()');
    // The run that hears the answer may report the earlier attempt's failure and leave the execution to the next one.
    const heard = await r.run(b, 'x', items('R'));
    expect(['failed', 'done']).toContain(heard.R);
    if (heard.R === 'failed') { expect((await b.preflight('x', items('R'))).inDoubt).toEqual([]); expect(await r.run(b, 'x', items('R'))).toEqual({ R: 'done' }); }
    expect(await r.run(b, 'x', items('R'))).toEqual({ R: 'replayed' });
    expect(r.bodies).toEqual({ R: 2 });
  });

  it('one batch whose items end in every way there is: each is counted once under its own name, and stored as reported', async () => {
    const r = await rig(make);
    const tool = { semanticIdentity: { keys: ['ref'] }, confirm: (i: Item) => i.ref === 'suspended' || i.ref === 'denied' };
    // The same work done before in another batch: a duplicate, which this one skips.
    await r.run(r.batch(tool, { onDuplicate: 'skip' }), 'earlier', items('skipped'));
    const b = r.batch(tool, { onDuplicate: 'skip' });
    const g = latch();
    r.acts['not-run'] = async () => { await g.pass(); return { paid: 1 }; };
    r.acts.failed = async () => { throw new ToolDidNotRunError('refused'); };
    r.acts['in-doubt'] = hangUp;
    r.acts.canceled = async () => { await cancelAgentRun(r.journal, 'batch:x:canceled'); throw new Error('stopped'); };
    const all = items(...BATCH_ITEM_OUTCOMES);
    // `replayed` was done by a run that stopped there: the holder of `not-run` is that same call, still in its body.
    const order = [...BATCH_ITEM_OUTCOMES].sort();
    const holder = b.run('x', all, { planToken: (await b.preflight('x', all)).token, approvals: { 'item:denied': false } });
    await g.entered;
    const early = order.slice(0, order.indexOf('not-run'));
    const seen = await b.run('x', all, { planToken: (await b.preflight('x', all)).token, approvals: { 'item:denied': false } });
    const of = (o: string) => seen.items.find((i) => i.itemKey === o)!.outcome;
    for (const o of ['skipped', 'denied', 'suspended', 'failed', 'not-run', 'in-doubt', 'canceled']) expect(of(o), o).toBe(o);
    expect(early).toContain('done'); // the holder did it before it came to `not-run`: replayed here
    expect([of('done'), of('replayed')]).toEqual(['replayed', 'done']);
    expect(seen.summary).toEqual({ ...Object.fromEntries(BATCH_ITEM_OUTCOMES.map((o) => [o, 1])) });
    for (const o of BATCH_ITEM_OUTCOMES) if (o !== 'not-run') expect(await r.stored('x', o), o).toBe(of(o));
    g.open();
    await holder;
    expect(await r.stored('x', 'not-run')).toBe('done');
  });
});
