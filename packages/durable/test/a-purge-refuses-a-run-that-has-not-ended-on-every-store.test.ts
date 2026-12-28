// `purgeRun` refuses a tree with a run whose fate is not known (no recorded ending, waiting, or with an effect a person has
// yet to tell): nothing is deleted, and the error names each such run with its state, its last activity and its unknown
// effects. `allowUnfinished: true` is the caller's word for it. An ERASURE is another request and is never refused by this:
// everything of the person, the thread or the organization goes, unfinished runs included.
import { describe, it, expect } from 'vitest';
import { completeRunOnStore, purgeRun, purgeResource, purgeThread, purgeOrganization, eraseSubject, unfinishedRuns, describeUnfinished, PurgeUnfinishedRunError, withOrg, registerOrganizationOnStore, type Storage } from '../src/index.js';
import { engineOf } from '../src/store/port.js';
import { scopeOf } from '../src/store-scope.js';
import { STORES } from './cancel-test-stores.js';
import { everything } from './flagged-run.js';
import { countRows, tombOf } from './store/cancel/fixture.js';
import { claimed, facts } from './store/tool-calls/fixture.js';
import { seedModelStep } from './store-seed.js';
import { KINDS, endedOverCalls, unfinishedRig, type UnfinishedRig } from './unfinished-runs.js';

const rig = (make: () => Promise<Storage>) => unfinishedRig(make);
const refusalOf = async (p: Promise<unknown>): Promise<PurgeUnfinishedRunError> => {
  const e = await p.then((n) => new Error(`deleted ${String(n)}`), (x: unknown) => x);
  expect(e).toBeInstanceOf(PurgeUnfinishedRunError);
  return e as PurgeUnfinishedRunError;
};
/** Acts once, before the removal's transaction begins: the tree was read, nothing of it is locked. */
function beforeTheRemoval(r: UnfinishedRig, act: () => Promise<unknown>) {
  const e = engineOf(r.store) as unknown as { transaction(fn: unknown, o?: { label?: string }): Promise<unknown> };
  const transaction = e.transaction.bind(e);
  let done = false;
  e.transaction = async (fn, o) => { if (o?.label === 'cancel.removeRun' && !done) { done = true; await act(); } return transaction(fn, o); };
  return () => done;
}

describe.each(STORES)('a purge of a run that has not ended — %s', (_name, make) => {
  describe.each(KINDS.map((k) => [k.name, k] as const))('%s', (_kind, k) => {
    it('refused: every row is as it was, and each unfinished run is named with its state; with `allowUnfinished` the tree goes whole', async () => {
      const r = await rig(make);
      await k.make(r, 'x');
      const before = await everything(r.journal);
      const e = await refusalOf(purgeRun(r.journal, 'x'));
      expect(await everything(r.journal)).toEqual(before);
      expect(e.runId).toBe('x');
      expect(e.unfinished.map(({ lastActivity: _at, ...u }) => u)).toEqual(k.open('x'));
      for (const u of e.unfinished) {
        const said = `'${u.runId}' (${u.state === 'unrecorded' ? 'started, no outcome recorded' : u.state}, last activity ${new Date(u.lastActivity).toISOString()}${u.unknownEffects ? '; 1 call whose effect is not known' : ''})`;
        expect(e.message).toContain(said);
        expect(`'${u.runId}' (${describeUnfinished(u)})`).toBe(said);
      }
      expect(e.message).toContain('deleted nothing');
      expect(e.message).toContain('allowUnfinished: true');
      expect(await unfinishedRuns(r.journal, 'x')).toEqual(e.unfinished);
      expect(await everything(r.journal), 'asking which writes nothing').toEqual(before);

      const tree = k.tree('x');
      expect(await purgeRun(r.journal, 'x', undefined, { allowUnfinished: true })).toBe(tree.length);
      await r.expectGone('erased', ...tree);
    });

    it.each([
      ['eraseSubject', (r: UnfinishedRig) => eraseSubject(r.storage, 'ann')],
      ['purgeResource', (r: UnfinishedRig) => purgeResource(r.journal, 'ann')],
    ] as const)('erasing the person (%s) is not refused: it goes', async (_door, erase) => {
      const r = await rig(make);
      await k.make(r, 'x');
      await erase(r);
      expect(await r.ids()).toEqual([]);
      for (const id of k.tree('x')) {
        expect(await countRows(r.store, 'tool_calls', { org_id: r.org, run_id: id }), id).toBe(0);
        expect(await tombOf(r.store, r.org, id), id).toBe('erased');
      }
    });
  });

  it('an ended tree goes without the option, and nothing of it is unfinished', async () => {
    const r = await rig(make);
    await r.ended('x');
    await r.ended('x.c', { parent: 'x' });
    await r.ended('x.t', { parent: 'x', startedBy: 'task' });
    expect(await unfinishedRuns(r.journal, 'x')).toEqual([]);
    expect(await purgeRun(r.journal, 'x')).toBe(3);
    await r.expectGone('erased', 'x', 'x.c', 'x.t');
  });

  it('a canceled run\'s fate is known: it goes without the option, and what its cascade was still to cancel', async () => {
    const r = await rig(make);
    await r.born('x');
    await r.born('x.c', { parent: 'x' });
    await r.store.cancel.cancelRun({ orgId: r.org, runId: 'x' });
    expect(await unfinishedRuns(r.journal, 'x')).toEqual([]);
    expect(await purgeRun(r.journal, 'x')).toBe(2);
    await r.expectGone('erased', 'x', 'x.c');
  });

  it('several unfinished runs, a task of its own among them: each is named, children first', async () => {
    const r = await rig(make);
    await r.ended('x');
    await r.born('x.c', { parent: 'x' });
    await r.born('x.t', { parent: 'x', startedBy: 'task' });
    const before = await everything(r.journal);
    const e = await refusalOf(purgeRun(r.journal, 'x'));
    expect(e.unfinished.map((u) => u.runId)).toEqual(['x.c', 'x.t']);
    expect(e.message).toContain('2 runs have not ended');
    expect(await everything(r.journal)).toEqual(before);
  });

  it('an older version\'s sub-agent, tied to its ended parent only by the call that started it: it keeps the parent too, nothing deleted', async () => {
    const r = await rig(make);
    const attempt = await r.born('x');
    await claimed(r.store, r.org, 'x', attempt, facts('x', 'tc1'));
    expect(await completeRunOnStore(r.journal, 'x', attempt)).toBe('completed');
    await seedModelStep(r.journal, 'agent:tc1', { content: [] }, { end: 'none', mint: true });
    const before = await everything(r.journal);
    const e = await refusalOf(purgeRun(r.journal, 'x'));
    expect(e.unfinished.map((u) => u.runId)).toEqual(['agent:tc1']);
    expect(await everything(r.journal)).toEqual(before);
    expect(await purgeRun(r.journal, 'x', undefined, { allowUnfinished: true })).toBe(2);
    expect(await r.ids()).toEqual([]);
  });

  it('a child tied to an ended parent only by its call: `unfinishedRuns` says so too, the same runs as the refusal', async () => {
    const r = await rig(make);
    await endedOverCalls(r, 'x', ['tc1']);
    const asked = await unfinishedRuns(r.journal, 'x');
    expect(asked.map((u) => u.runId)).toEqual(['agent:tc1']);
    const e = await refusalOf(purgeRun(r.journal, 'x'));
    expect(e.unfinished).toEqual(asked);
    expect(e.message).toContain(`'agent:tc1' (${describeUnfinished(asked[0]!)})`);
  });

  it('several trees (a row-linked child, and two children tied by calls only): one refusal names every unfinished run, and `unfinishedRuns` the same', async () => {
    const r = await rig(make);
    await endedOverCalls(r, 'x', ['tc1', 'tc2'], ['x.c']);
    const before = await everything(r.journal);
    const asked = (await unfinishedRuns(r.journal, 'x')).map((u) => u.runId);
    expect([...asked].sort()).toEqual(['agent:tc1', 'agent:tc2', 'x.c']);
    const e = await refusalOf(purgeRun(r.journal, 'x'));
    expect(e.unfinished.map((u) => u.runId)).toEqual(asked);
    expect(e.message).toContain('3 runs have not ended');
    for (const u of e.unfinished) expect(e.message).toContain(`'${u.runId}' (${describeUnfinished(u)})`);
    expect(await everything(r.journal)).toEqual(before);
    expect(await purgeRun(r.journal, 'x', undefined, { allowUnfinished: true })).toBe(4);
    expect(await r.ids()).toEqual([]);
  });

  it.each(['x', 'x.c'])('%s is entered again after the purge read the tree: refused under the locks, and every row is as the entry left it', async (again) => {
    const r = await rig(make);
    await r.ended('x');
    await r.ended('x.c', { parent: 'x' });
    let left: string[] = [];
    const met = beforeTheRemoval(r, async () => { await r.born(again, again === 'x' ? {} : { parent: 'x' }); left = await everything(r.journal); });
    const e = await refusalOf(purgeRun(r.journal, 'x'));
    expect(met()).toBe(true);
    expect(e.unfinished.map((u) => [u.runId, u.state])).toEqual([[again, 'running']]);
    expect(await everything(r.journal)).toEqual(left);
  });

  it('a run that does not exist has no unfinished run, and its purge deletes nothing', async () => {
    const r = await rig(make);
    expect(await unfinishedRuns(r.journal, 'nobody')).toEqual([]);
    expect(await purgeRun(r.journal, 'nobody')).toBe(0);
  });

  it('a thread purged with `allowInFlight`, and an organization purged: their unfinished runs go', async () => {
    const r = await rig(make);
    await r.store.admission.admit({ orgId: r.org, runId: 'on-thread', caller: { kind: 'user', id: 'ann' }, kind: 'agent', startedBy: 'direct', entityName: 'b', threadId: 'th' } as never);
    await purgeThread(r.journal, 'th', { allowInFlight: true });
    expect(await r.ids()).toEqual([]);
    await registerOrganizationOnStore(r.journal, 'acme');
    const s = await scopeOf(withOrg(r.journal, 'acme') as object, 'org-run');
    await (s.store as any).admission.admit({ ...s.at, runId: 'theirs', caller: { kind: 'staff' }, kind: 'agent', startedBy: 'direct', entityName: 'b' });
    expect(await r.ids()).toEqual(['theirs']);
    await purgeOrganization(r.storage, 'acme');
    expect(await r.ids()).toEqual([]);
  });
});
