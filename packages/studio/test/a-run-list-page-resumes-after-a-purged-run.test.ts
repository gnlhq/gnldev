// GET /runs builds its list from `listRuns()` whenever it cannot push the page down: an `agent` or `q`
// filter, a reader with no cheap status count (every organization's view). That array was paged by the
// cursor's run, then the run after it, then a COUNT of runs handed out (audit AR-3): purging the
// cursor's run, the next one and one already shown skipped survivors, and new runs arriving made a run
// repeat. It now pages by the key the tables do, `(createdAt, runId)`, so either branch resumes right
// after the last run it showed — and a cursor from one branch is read by the other.
import { describe, it, expect, vi } from 'vitest';
import { InMemoryStorage, toJournal, purgeRun } from '@gnldev/durable';
import { seedModelStep } from '../../durable/test/store-seed.js';
import { createStudioApi } from '../src/server.js';
import { call } from './call.js';

// ONE copy of durable: the journal this file makes (and the helper that seeds it) and the code under test that reads it
// must share one store link, so `@gnldev/durable` is the source copy for the whole module graph of this file.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

const IDS = ['d0', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7', 'd8', 'd9'];

type Journal = ReturnType<typeof toJournal>;

/** A store-made journal: its runs are admitted, answered and completed through the store, under the agent `a`. */
const newJournal = (): Journal => toJournal(new InMemoryStorage());

async function seed(journal: Journal, ids: string[]) {
  for (const id of ids) await seedModelStep(journal, id, { content: [{ type: 'text', text: 'x' }], finishReason: 'stop' }, { entityName: 'a' });
}

const ids = (page: { items: Array<{ runId: string }> }) => page.items.map((r) => r.runId);

async function walk(app: ReturnType<typeof createStudioApi>, query: string, cursor: string | undefined): Promise<string[]> {
  const out: string[] = [];
  for (let guard = 0; cursor && guard < 50; guard++) {
    const page = await (await call(app, `/runs?${query}&cursor=${encodeURIComponent(cursor)}`)).json();
    out.push(...ids(page));
    cursor = page.nextCursor;
  }
  return out;
}

/**
 * The same store-made journal whose status count answers only `counts` times, then not — as an organization's view does.
 * The count is shadowed as an own property over the method, so the store link stays.
 */
function countingFor(journal: Journal, counts: number): Journal {
  let left = counts;
  const real = (journal as any).countRunsByStatus.bind(journal);
  Object.defineProperty(journal, 'countRunsByStatus', { value: async () => (left-- > 0 ? real() : undefined), configurable: true, writable: true });
  return journal;
}

describe('GET /runs from listRuns(): the next page starts right after the last run shown', () => {
  for (const [label, query, reader] of [
    ['a `q` filter', 'limit=4&q=d', (j: Journal) => j],
    ['an `agent` filter', 'limit=4&agent=a', (j: Journal) => j],
    ['a reader with no status count', 'limit=4', (j: Journal) => countingFor(j, 0)],
  ] as const) {
    it(`${label}: the cursor's run, the next one and one already shown are purged — no survivor is skipped`, async () => {
      const journal = newJournal();
      await seed(journal, IDS);
      const app = createStudioApi({ allowOpenAccess: true, reader: reader(journal) });
      const p1 = await (await call(app, `/runs?${query}`)).json();
      expect(ids(p1)).toEqual(['d9', 'd8', 'd7', 'd6']);
      for (const id of ['d6', 'd5', 'd9']) await purgeRun(journal, id);
      expect(await walk(app, query, p1.nextCursor)).toEqual(['d4', 'd3', 'd2', 'd1', 'd0']);
    });

    it(`${label}: the cursor's run and the next one are purged while new runs arrive — no run repeats`, async () => {
      const journal = newJournal();
      await seed(journal, IDS);
      const app = createStudioApi({ allowOpenAccess: true, reader: reader(journal) });
      const p1 = await (await call(app, `/runs?${query}`)).json();
      for (const id of ['d6', 'd5']) await purgeRun(journal, id);
      await seed(journal, ['n1', 'n2']);
      const rest = await walk(app, query, p1.nextCursor);
      expect(rest).toEqual(['d4', 'd3', 'd2', 'd1', 'd0']);
    });
  }

  it('a list that starts pushed down and continues from listRuns() resumes after the same run', async () => {
    const journal = newJournal();
    await seed(journal, IDS);
    // Page one is pushed down (the count answers); every later page is built from listRuns() (it does not).
    const app = createStudioApi({ allowOpenAccess: true, reader: countingFor(journal, 1) });
    const p1 = await (await call(app, '/runs?limit=4')).json();
    expect(ids(p1)).toEqual(['d9', 'd8', 'd7', 'd6']);
    for (const id of ['d6', 'd5', 'd9']) await purgeRun(journal, id);
    expect(await walk(app, 'limit=4', p1.nextCursor)).toEqual(['d4', 'd3', 'd2', 'd1', 'd0']);
  });
});
