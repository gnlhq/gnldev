// The capped scans (GET /semantic-guard: newest 500 runs; GET /metrics/runs?limit=N: the N newest) ask the store for
// the newest runs. They must not depend on the order `listRuns()` happens to return, must not read the whole list
// when the reader can page, and must take `totalRuns` from the store's own count when it has one.
import { describe, it, expect, vi } from 'vitest';
import { InMemoryJournal, withOrg, claimRunOwner, recordIncident, STAFF } from '@gnldev/durable';
import { seedModelStep } from '../../durable/test/store-seed.js';
import { createStudioApi } from '../src/server.js';
import { call } from './call.js';

// One copy of durable for the whole module graph of this file (see metrics-endpoint.test.ts).
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

const id = (i: number) => `run-${String(i).padStart(4, '0')}`;
const incident = (toolCallId: string, message: string) =>
  ({ at: Date.now(), source: 'semantic-guard' as const, action: 'suspend' as const, toolName: 'refund', toolCallId, message });

type Order = 'ascending' | 'descending' | 'shuffled';
type Counting = 'countRuns' | 'countRunsByStatus' | 'neither';
interface Shape { order: Order; paged: boolean; counting: Counting }

/** A fixed permutation of 0..n-1 (written out for 12; i*7919 mod n for the large store: 7919 is prime and does not divide n). */
const PERMUTATION_12 = [7, 2, 11, 0, 9, 4, 10, 1, 6, 3, 8, 5];
const permute = <T,>(xs: T[]): T[] => (xs.length === 12 ? PERMUTATION_12.map((i) => xs[i]!) : xs.map((_, i) => xs[(i * 7919) % xs.length]!));

/**
 * The SAME journal object (so its store link stays: incidents and metrics rows are read from it), with how its listing
 * answers replaced, and a call counter on `listRuns()`. A shape that hides a method assigns `undefined` over it, the
 * way the audit scripts do. NOTE what that does and does not do: the journal is a Proxy over its store, and Studio
 * builds its scoped reader from that store, so Studio still has a paged listing over it that walks `listRuns()`. A
 * reader that LACKS `listRunsPaged` outright cannot carry a store port in a test, so Studio's own array-paging branch
 * (`pageRunsFromArray` in newestRuns) is not reachable through these two routes here; see the report.
 */
function shaped(journal: InMemoryJournal, base: { runId: string }[], s: Shape) {
  const j: any = journal;
  const counter = { listRuns: 0 };
  const listed = s.order === 'ascending' ? base : s.order === 'descending' ? base.slice().reverse() : permute(base);
  j.listRuns = async () => { counter.listRuns++; return listed.slice(); };
  if (!s.paged) j.listRunsPaged = undefined;
  if (s.counting !== 'countRuns') j.countRuns = undefined;
  if (s.counting === 'neither') j.countRunsByStatus = undefined;
  return { reader: journal, counter };
}

const SHAPES: Shape[] = [];
for (const order of ['ascending', 'descending', 'shuffled'] as const) for (const paged of [true, false]) SHAPES.push({ order, paged, counting: 'countRuns' });
const label = (s: Shape) => `${s.order} listing, ${s.paged ? 'journal pages natively' : 'journal\'s listRunsPaged hidden (the scoped view pages over listRuns())'}, counted by ${s.counting}`;

describe('GET /semantic-guard does not depend on the order listRuns() returns', () => {
  const N = 520; // past the window of 500
  async function guardOf(s: Shape) {
    const journal = new InMemoryJournal();
    for (let i = 0; i < N; i++) await claimRunOwner(journal, id(i), STAFF);
    await recordIncident(journal, id(0), incident('old', 'oldest run'));
    await recordIncident(journal, id(19), incident('edge-out', 'just outside the window'));
    await recordIncident(journal, id(20), incident('edge-in', 'oldest inside the window'));
    await recordIncident(journal, id(N - 1), incident('new', 'newest run'));
    const base = await journal.listRuns();
    const { reader, counter } = shaped(journal, base, s);
    const body: any = await (await call(createStudioApi({ allowOpenAccess: true, reader }), '/semantic-guard')).json();
    return { body, counter };
  }

  for (const s of SHAPES) {
    it(`${label(s)}: the window is the newest 500, counts exact`, async () => {
      const { body } = await guardOf(s);
      expect(body.scannedRuns).toBe(500);
      expect(body.totalRuns).toBe(N);
      expect(body.totals).toEqual({ suspend: 2, warn: 0 });
      expect(body.recent.map((r: any) => r.runId).sort()).toEqual([id(20), id(N - 1)]);
    });
  }

  it('totalRuns comes from countRunsByStatus when the reader has no countRuns', async () => {
    const { body } = await guardOf({ order: 'shuffled', paged: true, counting: 'countRunsByStatus' });
    expect(body.totalRuns).toBe(N);
    expect(body.scannedRuns).toBe(500);
  });

  it('totalRuns falls back to a listing when the reader counts nothing', async () => {
    const { body, counter } = await guardOf({ order: 'descending', paged: true, counting: 'neither' });
    expect(body.totalRuns).toBe(N);
    expect(counter.listRuns).toBe(1);
  });

  it('a journal that pages natively is not asked for the whole list (0 listRuns() calls); with its paging hidden the scoped view walks the listing once, and a reader that counts nothing is listed once more for totalRuns', async () => {
    expect((await guardOf({ order: 'shuffled', paged: true, counting: 'countRuns' })).counter.listRuns).toBe(0);
    expect((await guardOf({ order: 'shuffled', paged: true, counting: 'countRunsByStatus' })).counter.listRuns).toBe(0);
    expect((await guardOf({ order: 'shuffled', paged: false, counting: 'countRuns' })).counter.listRuns).toBe(1);
    expect((await guardOf({ order: 'shuffled', paged: false, counting: 'neither' })).counter.listRuns).toBe(2);
    expect((await guardOf({ order: 'shuffled', paged: true, counting: 'neither' })).counter.listRuns).toBe(1);
  });

  it('fewer runs than the window: nothing is cut in any order, scannedRuns equals totalRuns', async () => {
    const journal = new InMemoryJournal();
    for (let i = 0; i < 12; i++) await claimRunOwner(journal, id(i), STAFF);
    await recordIncident(journal, id(0), incident('a', 'oldest'));
    await recordIncident(journal, id(11), incident('b', 'newest'));
    const { reader } = shaped(journal, await journal.listRuns(), { order: 'shuffled', paged: false, counting: 'neither' });
    const body: any = await (await call(createStudioApi({ allowOpenAccess: true, reader }), '/semantic-guard')).json();
    expect([body.scannedRuns, body.totalRuns, body.totals.suspend]).toEqual([12, 12, 2]);
  });
});

describe('GET /metrics/runs?limit=3 does not depend on the order listRuns() returns', () => {
  async function metricsOf(s: Shape, query: string) {
    const journal = new InMemoryJournal();
    for (let i = 0; i < 12; i++) {
      await seedModelStep(journal, id(i), { usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } }, { spend: { inputTokens: 5, outputTokens: 5 } });
    }
    const { reader, counter } = shaped(journal, await journal.listRuns(), s);
    const body: any = await (await call(createStudioApi({ allowOpenAccess: true, reader }), `/metrics/runs${query}`)).json();
    return { ids: body.runs.map((r: any) => r.runId) as string[], counter };
  }

  for (const s of SHAPES) {
    it(`${label(s)}: exactly the three newest, ascending`, async () => {
      expect((await metricsOf(s, '?limit=3')).ids).toEqual([id(9), id(10), id(11)]);
    });
  }

  it('listRuns() calls: 0 with native paging, 1 with it hidden; with no limit the whole list is read once, in the reader\'s own order', async () => {
    expect((await metricsOf({ order: 'shuffled', paged: true, counting: 'countRuns' }, '?limit=3')).counter.listRuns).toBe(0);
    expect((await metricsOf({ order: 'shuffled', paged: false, counting: 'countRuns' }, '?limit=3')).counter.listRuns).toBe(1);
    const all = await metricsOf({ order: 'ascending', paged: true, counting: 'countRuns' }, '');
    expect(all.counter.listRuns).toBe(1);
    expect(all.ids).toEqual(Array.from({ length: 12 }, (_, i) => id(i)));
  });
});

describe('totalRuns counts only the caller\'s organization (countRuns is bridged on the scoped reader)', () => {
  const auth = {
    authenticate: (req: Request) => {
      const t = req.headers.get('authorization')?.replace('Bearer ', '');
      return t === 'acme' || t === 'globex' ? { kind: 'operator', roles: ['admin'], id: `u-${t}`, orgId: t } : null;
    },
    authorize: () => ({ allow: true }),
    capabilities: () => ({ sso: false, rbac: false, audit: false, multiOrganization: false, users: false }),
  };

  it('two organizations in one store: each sees its own total and window, never the other\'s', async () => {
    const journal = new InMemoryJournal();
    const acme = withOrg(journal, 'acme'); const globex = withOrg(journal, 'globex');
    for (let i = 0; i < 3; i++) await claimRunOwner(acme, `a-${i}`, STAFF);
    for (let i = 0; i < 5; i++) await claimRunOwner(globex, `g-${i}`, STAFF);
    await recordIncident(globex, 'g-4', incident('x', 'globex only'));
    const api = createStudioApi({ reader: journal, auth, org: {} } as any);
    const as = (who: string) => call(api, '/semantic-guard', { headers: { authorization: `Bearer ${who}` } }).then((r) => r.json()) as Promise<any>;
    const a = await as('acme'); const g = await as('globex');
    expect([a.totalRuns, a.scannedRuns, a.totals.suspend]).toEqual([3, 3, 0]);
    expect([g.totalRuns, g.scannedRuns, g.totals.suspend]).toEqual([5, 5, 1]);
  });
});
