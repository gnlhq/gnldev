// ONE RULE — which `<runId>:wf:` keys a workflow fork copies is @gnldev/workflow's `forkedStepKeys`.
// The studio core keeps a pinned copy (`forkedWorkflowStepKeys`) because it does not import the
// optional peer; this file holds the copy to the owner, and the Studio fork door to the engine's
// `forkWorkflowRun`, on real workflows.
//
// Before: the door decided ownership itself — the FIRST step id the key started with — so a fork
// keeping `a` took `a:x` (a step of its own) and replayed it, it copied retry counters and side-effect
// claims the engine leaves behind, and a key under a '/'-carrying id belonged to no step at all.
import { describe, it, expect, vi } from 'vitest';
import { InMemoryJournal, claimRunOwner, listWorkflowStepRows, STAFF } from '@gnldev/durable';
import { scopeOf } from '../../durable/src/store-scope.js';
import { workflow, step, retry, asStep, forkWorkflowRun, forkedStepKeys } from '@gnldev/workflow';
import { createStudioApi, forkedWorkflowStepKeys } from '../src/server.js';
import { call } from './call.js';

// ONE copy of durable: the journals this file makes, the store reads below and the code under test share one store link.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

// A run's steps are the store's workflow rows (CHANGELOG: no journal is read or written by key, K34): a fork's "keys" are
// the step rows it copied (`listWorkflowStepRows`: each step's key after `wf:`, composite parts included), and a step's
// bookkeeping (retry counter, side-effect claim, fallback marker) is the row's own columns, read with `readStep`.
const rowOf = async (journal: object, runId: string, id: string) => {
  const s = await scopeOf(journal, 'workflow-fork-parity test');
  return await s.store.workflow.readStep({ ...s.at, runId, stepKey: `wf:${id}` } as never) as { state: string; attempts: number; fallbackStepKey?: string; output?: { value: unknown } } | undefined;
};

type Wf = { build(): { id: string }[]; run(input: number, opts: never): Promise<unknown> };

async function forkBoth(journal: InMemoryJournal, wf: Wf, src: string, upto: number, tag = '') {
  const ids = wf.build().map((s) => s.id);
  const app = createStudioApi({
    allowOpenAccess: true,
    reader: journal,
    gnl: { listAgents: () => [], run: async () => ({}), listWorkflows: () => [{ name: 'w', steps: ids.map((id) => ({ id })) }] },
  } as never);
  const res = await call(app, `/workflows/w/runs/${src}/fork`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ upto, newRunId: `${src}-studio${tag}` }),
  });
  expect(res.status).toBe(200);
  await forkWorkflowRun(journal, wf, src, ids[upto]!, `${src}-engine${tag}`);
  const tails = async (p: string) => (await listWorkflowStepRows(journal, p)).map((r) => r.stepId).sort();
  return { studio: await tails(`${src}-studio${tag}`), engine: await tails(`${src}-engine${tag}`) };
}

describe('the pinned copy answers what @gnldev/workflow answers', () => {
  const ids = ['a', 'a:x', 'p', 'loop', 'f', 'pay', 'n/b', 'tail'];
  const keys = [
    'a', 'a:x', 'a:x:inner', 'a:y', 'a:_claim', 'a:attempts', 'a:_fallback', 'a:x:_fallback',
    'p', 'p/leg1', 'p/leg2', 'p/leg1:_claim', 'loop', 'loop#0', 'loop#1', 'f', 'f[0]', 'f[1]',
    'pay', 'pay:c', 'pay:c:_fallback', 'pay:c:attempts', 'pay:v:_claim', 'pay:_fallback',
    'n', 'n/b', 'n/b:z', 'tail', 'tail:_fallback', 'fb', '_suspend', '_canceled', '_input', '_resume:ok',
    'orphan:_fallback', 'ab', ':', '',
  ];
  for (let upto = 0; upto <= ids.length; upto++) {
    it(`keep ${upto}`, () => {
      const kept = ids.slice(0, upto);
      expect(forkedWorkflowStepKeys(keys, ids, kept).sort()).toEqual(forkedStepKeys(keys, ids, kept).sort());
    });
  }
});

// The runs here are staff's (born `STAFF`, forks inherit it): they are run as staff — a call that names
// nobody may not act on a staff run (run-identity.ts `decideRunAccess`), for a workflow as for an agent.
describe('Studio fork door = forkWorkflowRun on real workflows', () => {
  it("'a' then 'a:x': a fork keeping 'a' runs 'a:x' again (the engine's answer)", async () => {
    const journal = new InMemoryJournal();
    const runs = { ax: 0 };
    const wf = workflow<number>()
      .then(step('a', async (n: number) => n + 1))
      .then(step('a:x', async (n: number) => { runs.ax++; return n * 10; }))
      .then(step('tail', async (n: number) => n));
    await claimRunOwner(journal, 'src', STAFF, { workflow: 'w' });
    await wf.run(1, { journal, runId: 'src', identity: { kind: 'staff', runId: 'src' } } as never);
    const { studio, engine } = await forkBoth(journal, wf, 'src', 1);
    expect(studio).toEqual(['a']);
    expect(studio).toEqual(engine);
    const before = runs.ax;
    await wf.run(1, { journal, runId: 'src-studio', identity: { kind: 'staff', runId: 'src-studio' } } as never);
    expect(runs.ax - before).toBe(1);
  });

  it('a kept step leaves its retry counter and side-effect claim behind (fresh budget, fresh claim)', async () => {
    const journal = new InMemoryJournal();
    let flaky = 0;
    const wf = workflow<number>()
      .then(retry(step('pay', async (n: number) => { if (++flaky < 2) throw new Error('blip'); return n; }), { attempts: 3 }))
      .then(step('charge', async (n: number) => n, { sideEffect: true }))
      .then(step('after', async (n: number) => n));
    await claimRunOwner(journal, 'src2', STAFF, { workflow: 'w' });
    for (let i = 0; i < 4; i++) { try { await wf.run(1, { journal, runId: 'src2', identity: { kind: 'staff', runId: 'src2' } } as never); break; } catch { /* retry */ } }
    const { studio, engine } = await forkBoth(journal, wf, 'src2', 2);
    expect(studio).toEqual(['charge', 'pay']);
    expect(studio).toEqual(engine);
    // Fresh budget, fresh claim, in the store's units: the source's retry counter is spent (it took a failed try), and
    // each door's fork starts the kept step with none; the kept side-effect step is an answered row, not a held claim.
    expect(await rowOf(journal, 'src2', 'pay'), 'the source spent a retry').toMatchObject({ attempts: 1 });
    for (const dst of ['src2-studio', 'src2-engine']) {
      expect(await rowOf(journal, dst, 'pay'), `${dst}: fresh budget`).toMatchObject({ state: 'succeeded', attempts: 0, output: { value: 1 } });
      expect(await rowOf(journal, dst, 'charge'), `${dst}: no claim held`).toMatchObject({ state: 'succeeded', attempts: 0, output: { value: 1 } });
    }
  });

  // Sibling: composite keys of a kept step that never finished in the source — loop rounds and
  // foreach items travel with it on BOTH doors (before, the engine left them and Studio took them),
  // so the fork resumes the composite from the rounds that already ran.
  it('a loop that crashed mid-way: the finished rounds travel, the fork runs only the rest', async () => {
    const journal = new InMemoryJournal();
    let rounds = 0; let crash = true;
    const wf = workflow<number>()
      .then(step('a', async (n: number) => n))
      .foreach([1, 2], async (x: number) => x * 2, 'f')
      .loop(async (n: unknown, iter: number) => { rounds++; if (iter === 2 && crash) { crash = false; throw new Error('crash'); } return iter as never; }, (_o, iter) => iter < 3, { id: 'loop' })
      .then(step('tail', async (n: number) => n));
    await claimRunOwner(journal, 'src3', STAFF, { workflow: 'w' });
    await wf.run(1, { journal, runId: 'src3', identity: { kind: 'staff', runId: 'src3' } } as never).catch(() => undefined);
    const { studio, engine } = await forkBoth(journal, wf as never, 'src3', 3);
    expect(studio).toEqual(['a', 'f', 'f[0]', 'f[1]', 'loop#0', 'loop#1']);
    expect(studio).toEqual(engine);
    const before = rounds;
    await wf.run(1, { journal, runId: 'src3-studio', identity: { kind: 'staff', runId: 'src3-studio' } } as never);
    expect(rounds - before).toBe(2); // rounds 2 and 3, not 0..3
  });

  // Sibling: a nested retry that fell back — the inner marker travels with the inner output it
  // describes; the nested side-effect claim stays behind. And an id carrying '/' is a step of its own.
  it("inside an asStep: 'pay:c:_fallback' travels with 'pay:c', 'pay:v:_claim' does not; 'n/b' is its own step", async () => {
    const journal = new InMemoryJournal();
    const inner = workflow<number>()
      .then(step('v', async (n: number) => n, { sideEffect: true }))
      .then(retry(step('c', async () => { throw new Error('down'); }), { attempts: 2, fallback: step('fb', async () => 7) }));
    const wf = workflow<number>()
      .then(asStep('pay', inner))
      .then(step('n', async (n: number) => n))
      .then(step('n/b', async (n: number) => n + 1))
      .then(step('tail', async (n: number) => n));
    await claimRunOwner(journal, 'src4', STAFF, { workflow: 'w' });
    await wf.run(1, { journal, runId: 'src4', identity: { kind: 'staff', runId: 'src4' } } as never);
    // The inner retry's fallback marker is a column of the inner step's row; the nested side-effect claim is a column of its own row.
    expect(await rowOf(journal, 'src4', 'pay:c'), 'the source has the fallback marker').toMatchObject({ fallbackStepKey: 'wf:pay:fb' });
    expect(await rowOf(journal, 'src4', 'pay:v'), 'the source has the nested side-effect claim').toMatchObject({ state: 'succeeded' });
    const two = await forkBoth(journal, wf as never, 'src4', 2);
    expect(two.studio).toEqual(two.engine);
    expect(two.studio).toContain('pay:c');
    for (const dst of ['src4-studio', 'src4-engine']) {
      expect(await rowOf(journal, dst, 'pay:c'), `${dst}: the marker travels with the output it describes`).toMatchObject({ fallbackStepKey: 'wf:pay:fb', output: { value: 7 } });
      expect(await rowOf(journal, dst, 'pay:v'), `${dst}: the nested claim is not carried (an answered row, nothing held)`).toMatchObject({ state: 'succeeded', attempts: 0 });
    }
    expect(two.studio).not.toContain('n/b');
    const three = await forkBoth(journal, wf as never, 'src4', 3, '-3');
    expect(three.studio).toEqual(three.engine);
    expect(three.studio).toContain('n/b');
  });

  // Sibling: the source crashed between writing a fallback marker and the output it describes. A
  // listed key holding nothing is not a record, so the marker stays behind on both doors.
  it('a fallback marker whose output is gone is copied by neither door', async () => {
    const journal = new InMemoryJournal();
    const wf = workflow<number>()
      .then(retry(step('charge', async () => { throw new Error('down'); }), { attempts: 2, fallback: step('viaB', async () => 2) }))
      .then(step('ship', async (n: number) => n));
    await claimRunOwner(journal, 'src5', STAFF, { workflow: 'w' });
    // The state a crash leaves between writing a fallback marker and the output it describes: the step's row is
    // claimed and carries the marker, and holds no output (written through the store's own doors).
    const sc = await scopeOf(journal, 'workflow-fork-parity test');
    const ref = { ...sc.at, runId: 'src5', stepKey: 'wf:charge' };
    expect(await sc.store.workflow.claimStep({ ...ref, claimTtlMs: 60_000 } as never)).toEqual({ outcome: 'claimed' });
    expect(await sc.store.workflow.markFallback({ ...ref, fallbackStepKey: 'wf:viaB' } as never)).toBe(true);
    expect(await rowOf(journal, 'src5', 'charge'), 'the source holds the marker and no output').toMatchObject({ fallbackStepKey: 'wf:viaB' });
    expect((await rowOf(journal, 'src5', 'charge'))?.output).toBeUndefined();
    const { studio, engine } = await forkBoth(journal, wf as never, 'src5', 1);
    expect(studio).toEqual(engine);
    expect(studio, 'no step row of the half-written step was copied').not.toContain('charge');
    for (const dst of ['src5-studio', 'src5-engine']) {
      expect((await rowOf(journal, dst, 'charge'))?.fallbackStepKey, `${dst}: the marker stays behind`).toBeUndefined();
    }
  });
});
