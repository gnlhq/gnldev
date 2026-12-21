// `reads.runsByIds`: the rows of EXACTLY the asked ids in the scope, in one read — the join of a run list with what the
// store holds. Another organization's run of the same id is not returned, and a run whose id only shares a prefix is not.
import { expect } from 'vitest';
import { orgView, personView } from '../../../src/store/views.js';
import { withFreshStore } from '../harness.js';
import { eachLeg, readsOf, runOf } from './fixture.js';

eachLeg('reads: runsByIds', (leg, it) => {
  it('returns exactly the asked ids of the scope: no other organization\'s run of the same id, no prefix match, no other person\'s run', () => withFreshStore(leg, async (s) => {
    for (const [o, r, p] of [['org-a', 'r1', 'ann'], ['org-a', 'r10', 'ann'], ['org-a', 'r2', 'bob'], ['org-b', 'r1', 'ann'], ['org-b', 'rb', 'ann']] as const) await runOf(s, o, r, p);
    const r = readsOf(s);
    const ids = (xs: ReadonlyArray<{ runId: string }>) => xs.map((x) => x.runId).sort();
    expect(ids(await r.runsByIds({ orgId: 'org-a', runIds: ['r1', 'r2', 'nope'] }))).toEqual(['r1', 'r2']);
    // 'r1' is a prefix of 'r10': asking for r1 does not read r10; asking for r10 does not read r1.
    expect(ids(await r.runsByIds({ orgId: 'org-a', runIds: ['r1'] }))).toEqual(['r1']);
    expect(ids(await r.runsByIds({ orgId: 'org-a', runIds: ['r10'] }))).toEqual(['r10']);
    // Another organization's run of the same id is that organization's.
    expect(ids(await r.runsByIds({ orgId: 'org-b', runIds: ['r1', 'r2', 'rb'] }))).toEqual(['r1', 'rb']);
    expect(await r.runsByIds({ orgId: 'org-a', runIds: ['rb'] })).toEqual([]);
    // A person's view reads that person's runs only; an organization's view its own.
    const va = orgView(s, 'org-a');
    expect(ids(await r.runsByIds({ via: personView(va, 'ann'), runIds: ['r1', 'r2', 'r10'] }))).toEqual(['r1', 'r10']);
    expect(ids(await r.runsByIds({ via: va, runIds: ['r1', 'r1', 'r2'] }))).toEqual(['r1', 'r2']);
    expect(await r.runsByIds({ orgId: 'org-a', runIds: [] })).toEqual([]);
    // More ids than one statement carries: chunked, every present one returned.
    const many = Array.from({ length: 1201 }, (_, i) => `x${i}`);
    expect(ids(await r.runsByIds({ orgId: 'org-a', runIds: [...many, 'r2'] }))).toEqual(['r2']);
  }));
});
