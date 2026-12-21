// THE LEAK TEST PER LIST (plan A14 DONE, P36; §2.8 Isolation): two persons in each of two organizations that share run
// ids, every published read of the read side through the raw store, an organization's view, and each person's view over
// it (THE COMPOSITION RULE's restrictions applied). One person's rows are shown only to that person, one organization's
// only to it; the counts, the feed and the usage are refused through a person's port, as today's subject view leaves
// them out (`subject-view.ts:136-141`). Rows written through the new store's own writes.
import { expect } from 'vitest';
import { StoreViewRefusedError } from '../../../src/store/errors.js';
import type { Store } from '../../../src/store/port.js';
import { orgView, personView } from '../../../src/store/views.js';
import { withFreshStore } from '../harness.js';
import { ask, eachLeg, facts, readsOf, runOf, setExec } from './fixture.js';

const A = 'org-a';
const B = 'org-b';

/** org-a: r1 (ann), r2 (bob), r3 (ann); org-b: r1 (bob), r2 (ann), rb (ann). r1 and r2 of each are suspended on a question; every run is executing. */
async function seed(s: Store): Promise<void> {
  const plan: Array<[string, string, string]> = [[A, 'r1', 'ann'], [A, 'r2', 'bob'], [A, 'r3', 'ann'], [B, 'r1', 'bob'], [B, 'r2', 'ann'], [B, 'rb', 'ann']];
  for (const [o, r, p] of plan) {
    const e = await runOf(s, o, r, p);
    if (r !== 'r3' && r !== 'rb') await s.toolCalls.askPerson(ask(o, r, e, facts(r, 't1', { subjectId: p })));
    await setExec(s, o, r, { status: 'running', processId: `p-${o}-${r}`, holdId: 'h' });
  }
}

const ids = (xs: ReadonlyArray<{ runId: string }>) => xs.map((x) => x.runId).sort();

eachLeg('reads: the leak test per list', (leg, it) => {
  it('the run lists, the search and the metrics rows: one organization\'s runs only to it, one person\'s only to that person', () => withFreshStore(leg, async (s) => {
    await seed(s);
    const r = readsOf(s);
    const va = orgView(s, A);
    const vb = orgView(s, B);
    const cases: Array<[unknown, string[]]> = [
      [va, ['r1', 'r2', 'r3']], [vb, ['r1', 'r2', 'rb']],
      [personView(va, 'ann'), ['r1', 'r3']], [personView(va, 'bob'), ['r2']],
      [personView(vb, 'ann'), ['r2', 'rb']], [personView(vb, 'bob'), ['r1']],
      [personView(va, 'eve'), []],
      // Two persons both apply: nothing is any one run's of both.
      [personView(personView(va, 'ann'), 'bob'), []],
    ];
    for (const [via, want] of cases) {
      expect(ids((await r.listRuns({ via })).items)).toEqual(want);
      expect(ids(await r.listAllRuns({ via }))).toEqual(want);
      expect(ids((await r.searchRuns({ via, text: 'R', mode: 'text' })).items)).toEqual(want);
      expect(ids((await r.searchRuns({ via, text: 'r', mode: 'id' })).items)).toEqual(want);
      expect((await r.searchRuns({ via, text: 'r', mode: 'id' })).total).toBe(want.length);
      expect(ids(await r.listMetricsRuns({ via }))).toEqual(want);
      // A person's own filter cannot reach another person's runs through the person's port.
      expect(ids((await r.listRuns({ via, resourceId: 'bob' })).items).every((x) => want.includes(x))).toBe(true);
    }
    // The raw store reads one organization, named.
    expect(ids((await r.listRuns({ orgId: A })).items)).toEqual(['r1', 'r2', 'r3']);
    expect(ids((await r.listRuns({ orgId: A, resourceId: 'ann' })).items)).toEqual(['r1', 'r3']);
    // A bound port does not read another organization by naming it.
    await expect(r.listRuns({ via: va, orgId: B })).rejects.toThrow(StoreViewRefusedError);
  }));

  it('the inbox: a person sees the questions of the person\'s runs only; an organization its own', () => withFreshStore(leg, async (s) => {
    await seed(s);
    const r = readsOf(s);
    const va = orgView(s, A);
    const vb = orgView(s, B);
    const inbox = async (via: unknown) => (await r.listInbox({ via })).items.map((i) => `${i.runId}/${i.owner}`).sort();
    expect(await inbox(va)).toEqual(['r1/ann', 'r2/bob']);
    expect(await inbox(vb)).toEqual(['r1/bob', 'r2/ann']);
    expect(await inbox(personView(va, 'ann'))).toEqual(['r1/ann']);
    expect(await inbox(personView(vb, 'ann'))).toEqual(['r2/ann']);
    expect(await inbox(personView(va, 'eve'))).toEqual([]);
  }));

  it('"read a run", its statistics and "executing": another person\'s run of the same id reads as no run', () => withFreshStore(leg, async (s) => {
    await seed(s);
    const r = readsOf(s);
    const va = orgView(s, A);
    const vb = orgView(s, B);
    // r1 is ann's in org-a and bob's in org-b.
    expect((await r.readRun({ via: personView(va, 'ann'), runId: 'r1' })).map((e) => e.key)).toEqual(['r1:tool:t1']);
    expect(await r.readRun({ via: personView(vb, 'ann'), runId: 'r1' })).toEqual([]);
    expect(await r.readRun({ via: personView(va, 'bob'), runId: 'r1' })).toEqual([]);
    expect((await r.readRunStats({ via: personView(va, 'ann'), runId: 'r1' })).entries).toBe(1);
    expect(await r.readRunStats({ via: personView(va, 'bob'), runId: 'r1' })).toEqual({ entries: 0, bytes: 0 });
    expect(await r.readRunStats({ via: va, runId: 'rb' })).toEqual({ entries: 0, bytes: 0 });
    expect(await r.isExecuting({ via: personView(va, 'ann'), runId: 'r1' })).toBe(true);
    expect(await r.isExecuting({ via: personView(va, 'bob'), runId: 'r1' })).toBe(false);
    expect(await r.isExecuting({ via: va, runId: 'rb' })).toBe(false);
  }));

  it('the counts, the feed and the usage: an organization\'s own; refused through a person\'s port, nothing read', () => withFreshStore(leg, async (s) => {
    await seed(s);
    const r = readsOf(s);
    const va = orgView(s, A);
    expect(await r.countRuns({ via: va })).toBe(3);
    expect(await r.countRuns({ via: va, runIdPrefix: 'r' })).toBe(3);
    expect(await r.countRuns({ orgId: B, runIdPrefix: 'rb' })).toBe(1);
    expect(await r.countRunsByStatus({ via: va })).toEqual({ suspended: 2, running: 1 });
    expect(ids((await r.listRunsChangedSince({ via: va })).items)).toEqual(['r1', 'r2', 'r3']);
    expect((await r.readUsage({ via: va })).runs).toBe(3);
    const p = personView(va, 'ann');
    for (const call of [() => r.countRuns({ via: p }), () => r.countRunsByStatus({ via: p }), () => r.listRunsChangedSince({ via: p }), () => r.readUsage({ via: p }), () => r.pendingExecutions({ via: p })]) {
      await expect(call()).rejects.toThrow(StoreViewRefusedError);
    }
  }));

  it('the executor\'s pending list: the raw store every organization, by `(org_id, run_id)`; a bound port its own; the root scope has no `scope`', () => withFreshStore(leg, async (s) => {
    await seed(s);
    await runOf(s, '', 'root-run', 'ann');
    await setExec(s, '', 'root-run', { status: 'running', processId: 'p-root', holdId: 'h' });
    const r = readsOf(s);
    const all = await r.pendingExecutions({});
    expect(all.map((x) => `${x.scope ?? '<root>'}/${x.runId}`)).toEqual(['<root>/root-run', 'org-a/r1', 'org-a/r2', 'org-a/r3', 'org-b/r1', 'org-b/r2', 'org-b/rb']);
    expect(all[0]).not.toHaveProperty('scope');
    expect((await r.pendingExecutions({ via: orgView(s, B) })).map((x) => x.owner)).toEqual(['p-org-b-r1', 'p-org-b-r2', 'p-org-b-rb']);
  }));
});
