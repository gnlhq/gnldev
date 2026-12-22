// THE SWEEP OVER `ext_records` in batches of 1,000 (PL115e) keeps today's prefix-neighbour guard ACROSS a batch's end:
// an expired record whose extensions run on past the batch is decided only when the extension that is kept is read
// (a rule today's whole-namespace read never needed: it read every key first).
import { expect } from 'vitest';
import { eachLeg, openSystem } from './fixture.js';

eachLeg('system sweep batches', (leg, it) => {
  it('an expired key whose kept extension lies in the next batch is kept; its expired extensions go', async () => {
    const r = await openSystem(await leg.fresh());
    const now = 1_000_000;
    const put = (key: string, at: number) => r.store.owners.appendRecord({ orgId: 'o', namespace: 'log:big', key, value: { id: key, payload: null, at } });
    await put('a', now - 10_000);
    for (let k = 0; k < 1_004; k++) await put(`a:${String(k).padStart(4, '0')}`, k === 1_003 ? now : now - 10_000);
    const out = await r.sys.sweepLog({ orgId: 'o', ns: 'big', olderThanMs: 1_000, now });
    expect(out).toEqual({ scanned: 1_005, deleted: 1_003, keptNoTs: 0, deletedMarkers: 0 });
    expect((await r.store.owners.listRecords({ orgId: 'o', namespace: 'log:big' })).map((x) => x.key)).toEqual(['a', 'a:1003']);
    await r.store.close();
  }, 120_000);
});
