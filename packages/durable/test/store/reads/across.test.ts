// A read ACROSS ORGANIZATIONS (`across`, the raw store only) and a page placed by a RUN (`after`): what a root journal's
// run list reads, whose ids name every organization's runs (`org:<o>:<runId>`) and whose cursor names a run, not a row
// of the store. The order is `(created_at, org_id, run_id)`; a binding (an organization, a person) refuses the read.
import { expect } from 'vitest';
import { orgView, personView } from '../../../src/store/views.js';
import { withFreshStore } from '../harness.js';
import { engineOf, type Store } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import type { MongoEngine } from '../../../src/store/mongo-engine.js';
import { eachLeg, readsOf, runOf } from './fixture.js';

/** A run's `created_at` set to another organization's run's exact stored value (a tie of the order across organizations). */
async function tieAcross(s: Store, orgId: string, runId: string, fromOrg: string, fromRunId: string): Promise<void> {
  const e = engineOf(s);
  if (e.family !== 'sql') {
    const m = e as MongoEngine;
    const src = (await m.coll('runs').findOne({ org_id: fromOrg, run_id: fromRunId }))!;
    await m.coll('runs').updateOne({ org_id: orgId, run_id: runId }, { $set: { created_at: src.created_at } });
    return;
  }
  const q = e as SqlEngine;
  const d = q.dialect;
  const t = (await q.query(`SELECT ${d.exactTimeRead('created_at')} AS t FROM ${d.table('runs')} WHERE org_id = $1 AND run_id = $2`, [fromOrg, fromRunId])).rows[0]!.t;
  await q.query(`UPDATE ${d.table('runs')} SET created_at = ${d.exactTimeBind('$1')} WHERE org_id = $2 AND run_id = $3`, [d.bindTime(d.readTime(t)!), orgId, runId]);
}

type Item = { runId: string; orgId?: string; createdAt: number };
const key = (x: Item) => `${x.orgId ?? '?'}/${x.runId}`;

eachLeg('reads: across organizations, and a page placed by a run', (leg, it) => {
  const seed = async (s: Parameters<Parameters<typeof withFreshStore>[1]>[0]) => {
    for (const [o, r] of [['', 'r1'], ['org-a', 'a1'], ['', 'r2'], ['org-b', 'b1'], ['org-a', 'a2'], ['', 'o1'], ['org-b', 'b2']] as const) await runOf(s, o, r, 'ann');
    // A tie of the order across organizations: the organization decides it, then the id.
    await tieAcross(s, 'org-b', 'b1', '', 'r2');
    await tieAcross(s, 'org-a', 'a2', '', 'r2');
  };

  it('lists every organization\'s runs in (created_at, org_id, run_id) order, each naming its organization; pages walk it exactly', () => withFreshStore(leg, async (s) => {
    await seed(s);
    const r = readsOf(s);
    const all = await r.listAllRuns({ across: { root: true, orgs: true } });
    expect(all.map(key).sort()).toEqual(['/o1', '/r1', '/r2', 'org-a/a1', 'org-a/a2', 'org-b/b1', 'org-b/b2']);
    const tied = all.filter((x) => ['r2', 'a2', 'b1'].includes(x.runId)).map(key);
    expect(tied).toEqual(['/r2', 'org-a/a2', 'org-b/b1']);
    for (const order of ['asc', 'desc'] as const) {
      const walked: Item[] = [];
      let cursor: string | undefined;
      do {
        const p = await r.listRuns({ across: { root: true, orgs: true }, limit: 2, order, ...(cursor ? { cursor } : {}) });
        walked.push(...p.items);
        cursor = p.nextCursor;
      } while (cursor);
      expect(walked.map(key)).toEqual(order === 'asc' ? all.map(key) : [...all].reverse().map(key));
    }
    // The root's runs alone, a root id range, the organizations alone, an organization id range.
    expect((await r.listAllRuns({ across: { root: true, orgs: false } })).map(key)).toEqual(all.filter((x) => x.orgId === '').map(key));
    expect((await r.listAllRuns({ across: { root: 'o', orgs: false } })).map(key)).toEqual(['/o1']);
    expect((await r.listAllRuns({ across: { root: false, orgs: true } })).map(key)).toEqual(all.filter((x) => x.orgId !== '').map(key));
    expect((await r.listAllRuns({ across: { root: false, orgs: 'org-b' } })).map(key)).toEqual(all.filter((x) => x.orgId === 'org-b').map(key));
    expect(await r.listAllRuns({ across: { root: false, orgs: false } })).toEqual([]);
    // Counted: the rows listed.
    expect(await r.countRuns({ across: { root: true, orgs: true } })).toBe(7);
    expect(await r.countRuns({ across: { root: false, orgs: 'org-a' } })).toBe(2);
    expect(Object.values(await r.countRunsByStatus({ across: true })).reduce((a, b) => a + b, 0)).toBe(7);
  }));

  it('is the raw store\'s own: an organization\'s or a person\'s port is refused, nothing read', () => withFreshStore(leg, async (s) => {
    await seed(s);
    const r = readsOf(s);
    const va = orgView(s, 'org-a');
    await expect(r.listRuns({ via: va, across: { root: true, orgs: true } })).rejects.toThrow(/across organizations/);
    await expect(r.listAllRuns({ via: personView(va, 'ann'), across: { root: true, orgs: true } })).rejects.toThrow(/across organizations/);
    await expect(r.countRunsByStatus({ via: va, across: true })).rejects.toThrow(/across organizations/);
    await expect(r.listRunsChangedSince({ via: va, across: { root: true, orgs: true } })).rejects.toThrow(/across organizations/);
  }));

  it('a page placed by a run: after it when it is there, at its next run when it is gone, else at its millisecond — never a skipped run', () => withFreshStore(leg, async (s) => {
    await seed(s);
    const r = readsOf(s);
    const across = { root: true, orgs: true } as const;
    const all = await r.listAllRuns({ across });
    for (let i = 0; i < all.length; i++) {
      const at = all[i]!;
      // The run is there: exactly the runs after it.
      const here = await r.listRuns({ across, limit: 50, after: { runId: at.runId, orgId: at.orgId!, atMs: at.createdAt } });
      expect(here.items.map(key)).toEqual(all.slice(i + 1).map(key));
      const next = all[i + 1];
      // The run is gone, its next one is there: from that one.
      if (next) {
        const byNext = await r.listRuns({ across, limit: 50, after: { runId: 'gone', orgId: 'nowhere', atMs: at.createdAt, next: { runId: next.runId, orgId: next.orgId! } } });
        expect(byNext.items.map(key)).toEqual(all.slice(i + 1).map(key));
      }
      // Both gone: from the run's millisecond, every later run listed (some of that millisecond again, none skipped).
      const byMs = (await r.listRuns({ across, limit: 50, after: { runId: at.runId + '~gone', orgId: at.orgId!, atMs: at.createdAt } })).items.map(key);
      for (const x of all.slice(i + 1)) expect(byMs).toContain(key(x));
      for (const x of all.slice(0, i)) if (x.createdAt < at.createdAt) expect(byMs).not.toContain(key(x));
      // By time (`byTime`): the run is not looked up even while it is there; the same rule as its millisecond.
      const byTime = (await r.listRuns({ across, limit: 50, after: { runId: at.runId, orgId: at.orgId!, atMs: at.createdAt, byTime: true } })).items.map(key);
      for (const x of all.slice(i + 1)) expect(byTime).toContain(key(x));
      for (const x of all.slice(0, i)) if (x.createdAt < at.createdAt) expect(byTime).not.toContain(key(x));
    }
    // One organization's list placed by its run, as through its own port.
    const a = await r.listAllRuns({ orgId: 'org-a' });
    expect((await r.listRuns({ orgId: 'org-a', after: { runId: a[0]!.runId, atMs: a[0]!.createdAt } })).items.map((x) => x.runId)).toEqual(a.slice(1).map((x) => x.runId));
    await expect(r.listRuns({ orgId: 'org-a', cursor: 'r1:x', after: { runId: 'a1' } })).rejects.toThrow(/in place of `cursor`/);
  }));

  it('the feed across organizations walks every changed run once, and a page placed by a run\'s change continues after it', () => withFreshStore(leg, async (s) => {
    await seed(s);
    const r = readsOf(s);
    const across = { root: true, orgs: true } as const;
    const walked: Array<Item & { updatedAt: number }> = [];
    let cursor: string | undefined;
    for (;;) {
      const p = await r.listRunsChangedSince({ across, limit: 2, ...(cursor ? { cursor } : {}) });
      walked.push(...p.items);
      if (p.items.length < 2) break;
      cursor = p.nextCursor;
    }
    expect(walked.map(key).sort()).toEqual((await r.listAllRuns({ across })).map(key).sort());
    // Placed by a run's change (a journal's change cursor names a run and a millisecond).
    for (let i = 0; i < walked.length; i++) {
      const at = walked[i]!;
      const rest = await r.listRunsChangedSince({ across, limit: 50, after: { runId: at.runId, orgId: at.orgId!, atMs: at.updatedAt } });
      expect(rest.items.map(key)).toEqual(walked.slice(i + 1).map(key));
    }
    // One organization's feed, narrowed by a run-id prefix.
    expect((await r.listRunsChangedSince({ orgId: '', runIdPrefix: 'r' })).items.map((x) => x.runId).sort()).toEqual(['r1', 'r2']);
  }));
});
