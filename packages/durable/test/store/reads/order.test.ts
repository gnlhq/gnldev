// THE ORDER AND THE PAGING of every list of the read side (plan A14; §9b package 5 1, 2, 6): each list in its key's
// order, ties of the time broken by the id (byte order), a walk page by page that neither repeats nor skips a row, a
// row inserted or removed between two pages that moves nothing, the keyset after an exact stored time (Postgres and
// MySQL keep microseconds: the cursor holds the store's own value, not a millisecond). Rows written through the new
// store's own writes; ties forced by copying one row's exact time onto another.
import { expect } from 'vitest';
import { StoreValueError } from '../../../src/store/errors.js';
import type { Store } from '../../../src/store/port.js';
import type { ReadsOps } from '../../../src/store/reads/types.js';
import { withFreshStore } from '../harness.js';
import { ask, eachLeg, facts, readsOf, runOf, tick, tieChangedAt, tieCreatedAt } from './fixture.js';

const O = 'org-o';

/** Every page of a list, through its cursors. */
async function walk<T>(page: (cursor?: string) => Promise<{ items: T[]; nextCursor?: string }>): Promise<{ items: T[]; pages: number }> {
  const items: T[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const p = await page(cursor);
    items.push(...p.items);
    cursor = p.nextCursor;
    pages++;
    if (pages > 100) throw new Error('the walk does not end');
  } while (cursor);
  return { items, pages };
}

/** Seven runs, `b`…`f` sharing `a`'s exact `created_at` (a tie), `g` and `h` later. Ids chosen so byte order is not insertion order. */
async function seedTies(s: Store): Promise<void> {
  for (const id of ['a', 'f', 'c', 'e', 'b', 'd']) await runOf(s, O, id, 'ann');
  for (const id of ['f', 'c', 'e', 'b', 'd']) await tieCreatedAt(s, O, id, 'a');
  await tick();
  await runOf(s, O, 'h', 'ann');
  await tick();
  await runOf(s, O, 'g', 'ann');
}

const runIds = (r: ReadsOps) => async (q: Parameters<ReadsOps['listRuns']>[0]) => (await walk((cursor) => r.listRuns({ ...q, ...(cursor ? { cursor } : {}) }))).items.map((x) => x.runId);

eachLeg('reads: order and paging', (leg, it) => {
  it('"my runs": `(created_at, run_id)` ascending by default, descending on asking; ties by id; every page size walks the same order', () => withFreshStore(leg, async (s) => {
    await seedTies(s);
    const r = readsOf(s);
    const asc = ['a', 'b', 'c', 'd', 'e', 'f', 'h', 'g'];
    expect((await r.listRuns({ orgId: O })).items.map((x) => x.runId)).toEqual(asc);
    expect((await r.listAllRuns({ orgId: O })).map((x) => x.runId)).toEqual(asc);
    for (const limit of [1, 2, 3, 7, 8, 9]) {
      expect(await runIds(r)({ orgId: O, limit })).toEqual(asc);
      expect(await runIds(r)({ orgId: O, limit, order: 'desc' })).toEqual([...asc].reverse());
      // Each filter walks its own index in the same order.
      expect(await runIds(r)({ orgId: O, limit, resourceId: 'ann', topLevel: true })).toEqual(asc);
      expect(await runIds(r)({ orgId: O, limit, agent: 'helper', order: 'desc' })).toEqual([...asc].reverse());
      expect(await runIds(r)({ orgId: O, limit, statuses: ['running', 'suspended'] })).toEqual(asc);
    }
    // The last page carries no cursor (today's `Page` contract), so a page of exactly the rest ends the walk.
    expect((await r.listRuns({ orgId: O, limit: 8 })).nextCursor).toBeUndefined();
    expect((await r.listRuns({ orgId: O, limit: 7 })).nextCursor).toEqual(expect.any(String));
  }));

  it('a keyset, not a position: a run removed or inserted between two pages moves nothing; a cursor of another list is refused', () => withFreshStore(leg, async (s) => {
    await seedTies(s);
    const r = readsOf(s);
    const p1 = await r.listRuns({ orgId: O, limit: 3 });
    expect(p1.items.map((x) => x.runId)).toEqual(['a', 'b', 'c']);
    // `c`, the cursor's own run, is removed; a run is born before the cursor's time (`aa` ties with `a`, byte-before `c`).
    expect((await s.cancel.purgeRun({ orgId: O, runId: 'c', allowUnfinished: true })).deleted).toEqual(['c']);
    await runOf(s, O, 'aa', 'ann');
    await tieCreatedAt(s, O, 'aa', 'a');
    const p2 = await r.listRuns({ orgId: O, limit: 3, cursor: p1.nextCursor! });
    expect(p2.items.map((x) => x.runId)).toEqual(['d', 'e', 'f']);
    await expect(r.listRuns({ orgId: O, cursor: 'r1:0:3:1:c' })).rejects.toThrow(StoreValueError);
    const inbox = await r.listInbox({ orgId: O });
    await expect(r.listRuns({ orgId: O, cursor: inbox.nextCursor ?? 'q1:e30' })).rejects.toThrow(StoreValueError);
    const feed = await r.listRunsChangedSince({ orgId: O, limit: 1 });
    await expect(r.listRuns({ orgId: O, cursor: feed.nextCursor! })).rejects.toThrow(StoreValueError);
  }));

  it('the run-id search: a prefix is a byte range of the key (ids past the BMP and next to the prefix\'s last code point), newest first, an exact total', () => withFreshStore(leg, async (s) => {
    const made = ['ab', 'ab\u{10000}', 'ab\u{FFFF}', 'abc', 'ac', 'aa\u{10FFFF}', 'a', 'b'];
    for (const id of made) { await runOf(s, O, id, 'ann'); await tick(); }
    const r = readsOf(s);
    const found = await r.searchRuns({ orgId: O, text: 'ab', mode: 'id' });
    expect(found.items.map((x) => x.runId)).toEqual(['abc', 'ab\u{FFFF}', 'ab\u{10000}', 'ab']);
    expect(found).toMatchObject({ total: 4, more: false });
    expect(await r.countRuns({ orgId: O, runIdPrefix: 'a' })).toBe(7);
    expect(await r.countRuns({ orgId: O, runIdPrefix: 'aa\u{10FFFF}' })).toBe(1);
    expect(await r.countRuns({ orgId: O, runIdPrefix: 'ab\u{FFFF}' })).toBe(1);
    expect((await r.listRuns({ orgId: O, runIdPrefix: 'ab', order: 'desc', limit: 2 })).items.map((x) => x.runId)).toEqual(['abc', 'ab\u{FFFF}']);
  }));

  it('the text search: newest first, stopped at the page and one more ("N+"), today\'s lower-case match', () => withFreshStore(leg, async (s) => {
    for (let i = 0; i < 6; i++) { await runOf(s, O, `Job-${i}`, 'ann'); await tick(); }
    await runOf(s, O, 'other', 'ann');
    const r = readsOf(s);
    expect(await r.searchRuns({ orgId: O, text: 'jOB', mode: 'text', limit: 4 })).toMatchObject({ total: 5, more: true });
    expect((await r.searchRuns({ orgId: O, text: 'jOB', mode: 'text', limit: 4 })).items.map((x) => x.runId)).toEqual(['Job-5', 'Job-4', 'Job-3', 'Job-2']);
    expect(await r.searchRuns({ orgId: O, text: 'job-1', mode: 'text', limit: 4 })).toMatchObject({ total: 1, more: false });
  }));

  it('the live feed: `(changed_at, run_id)`, ties by id, pages continue after the exact stamp; a change moves its run to the end', () => withFreshStore(leg, async (s) => {
    const epochs: Record<string, number> = {};
    for (const id of ['x', 'w', 'v', 'u']) epochs[id] = await runOf(s, O, id, 'ann');
    for (const id of ['w', 'v', 'u']) await tieChangedAt(s, O, id, 'x');
    const r = readsOf(s);
    const all = await walk((cursor) => r.listRunsChangedSince({ orgId: O, limit: 1, ...(cursor ? { cursor } : {}) }));
    // Each page hands back a cursor (a short page means caught up for now), so the walk ends on an empty page.
    expect(all.items.map((x) => x.runId)).toEqual(['u', 'v', 'w', 'x']);
    expect(all.pages).toBe(5);
    const at = await r.listRunsChangedSince({ orgId: O, limit: 2 });
    await tick();
    // `u` changes (a step's answer moves `run_changes`): it is after every other run, from the same cursor.
    await s.toolCalls.askPerson(ask(O, 'u', epochs.u!, facts('u', 't1')));
    expect((await r.listRunsChangedSince({ orgId: O, cursor: at.nextCursor! })).items.map((x) => x.runId)).toEqual(['w', 'x', 'u']);
    // `since` (display milliseconds, inclusive) and THE CLOCK read with the poll.
    const page = await r.listRunsChangedSince({ orgId: O, since: 0 });
    expect(page.items.length).toBe(4);
    expect(page.storeNow).toBeGreaterThanOrEqual(Math.max(...page.items.map((x) => x.updatedAt)));
    expect((await r.listRunsChangedSince({ orgId: O, since: page.storeNow + 60_000 })).items).toEqual([]);
  }));

  it('the inbox: `(created_at, run_id, call_address_hash, question_no)`, one walk that pages by its cursor', () => withFreshStore(leg, async (s) => {
    const want: string[] = [];
    for (const id of ['q3', 'q1', 'q2']) {
      const e = await runOf(s, O, id, 'ann');
      for (const t of ['t2', 't1']) { await s.toolCalls.askPerson(ask(O, id, e, facts(id, t))); want.push(`${id}/${t}`); }
      await tick();
    }
    const r = readsOf(s);
    const all = (await r.listInbox({ orgId: O, limit: 100 })).items;
    // Within one run's same-millisecond questions the order is the address digest's; across runs, the time then the id.
    const byKey = all.map((i) => `${i.runId}/${i.toolCallId}`);
    expect([...byKey].sort()).toEqual([...want].sort());
    expect([...new Set(all.map((i) => i.runId))]).toEqual(['q3', 'q1', 'q2']);
    for (const limit of [1, 2, 4, 5]) {
      expect((await walk((cursor) => r.listInbox({ orgId: O, limit, ...(cursor ? { cursor } : {}) }))).items.map((i) => `${i.runId}/${i.toolCallId}`)).toEqual(byKey);
    }
  }));
});
