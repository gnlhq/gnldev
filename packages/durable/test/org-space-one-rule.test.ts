// Invariant: "this id is in an organization's space" is ONE rule with ONE owner (@gnldev/durable's
// `isOrganizationKey` / `orgSpaceSql`, and `orgPrefix` for every `org:<id>:` built), and the root
// scope's run reader hides every organization's runs (ADR-0001), as its memory reader already did.
//
// Before: the rule was restated in eight places (`startsWith('org:')`, `LIKE 'org:%'`, two local
// `'org:'` constants) and the prefix was built by hand in seven. Two of the restatements had drifted:
//   - SQLite's adopt counted `ORG:x` as already scoped (LIKE ignores case) and never moved it;
//   - `purgeOrganization(journal, '')` swept `org::` and reported success — the id check lived in
//     `orgPrefix`, which the hand-built prefix skipped.
// And the root run reader (`listRuns`, `readRun`) returned `org:acme:r1` (inventory k1-runs-org.ts).
import { describe, it, expect } from 'vitest';
import * as durable from '../src/index.js';
import { InMemoryJournal, InMemoryStorage, withOrg, purgeOrganization, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { user } from '../src/run-identity.js';
import { seedModelStep, modelRecord } from './store-seed.js';

const withRootScope = (j: unknown) => (durable as unknown as { withRootScope: (j: unknown) => any }).withRootScope(j);

describe('the root scope\'s run reader hides every organization\'s runs', () => {
  async function seeded() {
    const root = new InMemoryJournal();
    const acme = withOrg(root as never, 'acme') as any;
    await seedModelStep(acme, 'r1', modelRecord(10, { text: 'acme secret' }), { caller: user('u-acme') });
    await seedModelStep(root, 'r2', modelRecord(10, { text: 'root' }));
    return root;
  }

  it('listRuns, listRunsPaged, readRun and readRunStats answer as if acme\'s rows were not there', async () => {
    const view = withRootScope(await seeded());
    expect((await view.listRuns()).map((r: { runId: string }) => r.runId)).toEqual(['r2']);
    expect((await view.listRunsPaged({ limit: 10 })).items.map((r: { runId: string }) => r.runId)).toEqual(['r2']);
    expect((await view.readRun('r2')).length, 'the root\'s own run is read').toBeGreaterThan(0);
    expect(await view.readRun('r1'), 'acme\'s run is not the root\'s').toEqual([]);
    expect(await view.readRun('org:acme:r1')).toEqual([]);
    expect(await view.readRunStats('org:acme:r1')).toEqual({ entries: 0, bytes: 0 });
    expect(await view.readRunStats('r1')).toEqual({ entries: 0, bytes: 0 });
    expect((await view.readRunStats('r2')).entries).toBeGreaterThan(0);
    // CHANGELOG: "The root view's run counts and change feed hold the root's runs only": one root run (r2), not acme's r1 as well.
    expect(await view.countRunsByStatus()).toEqual({ completed: 1 });
    expect(await view.countRuns()).toBe(1);
  });

  it('CONTROL: with no organization rows, the store\'s cheap count is the root\'s and is kept', async () => {
    const root = new InMemoryJournal();
    await seedModelStep(root, 'r2', modelRecord(10, { text: 'root' }));
    expect(await withRootScope(root).countRunsByStatus()).toEqual(await root.countRunsByStatus());
  });

  it('a page is filled from past other organizations\' runs (no short page, no skipped run)', async () => {
    const root = new InMemoryJournal();
    for (let i = 0; i < 120; i++) await seedModelStep(withOrg(root as never, 'acme') as any, `a${String(i).padStart(3, '0')}`, modelRecord(2));
    for (let i = 0; i < 5; i++) await seedModelStep(root, `z${i}`, modelRecord(2));
    const view = withRootScope(root);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await view.listRunsPaged({ limit: 2, ...(cursor ? { cursor } : {}) });
      seen.push(...page.items.map((r: { runId: string }) => r.runId));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen.sort()).toEqual(['z0', 'z1', 'z2', 'z3', 'z4']);
  });

  it('WAY THROUGH: withOrg over the root view is acme\'s view (it scopes the journal underneath)', async () => {
    const view = withRootScope(await seeded());
    const acme = withOrg(view, 'acme') as any;
    expect((await acme.listRuns()).map((r: { runId: string }) => r.runId)).toEqual(['r1']);
    expect(JSON.stringify(await acme.readRun('r1')), 'acme reads its own run through the root view').toContain('acme secret');
  });

  it('writes pass through unchanged — the view hides, it does not refuse', async () => {
    const root = await seeded();
    const view = withRootScope(root);
    await seedModelStep(view, 'r3', modelRecord(2, { text: 'through the view' }));
    expect(JSON.stringify(await root.readRun('r3')), 'a write through the view is the root\'s').toContain('through the view');
  });
});

describe('one owner for the organization-space rule', () => {
  // `orgSpaceSql` (the SQL half of the rule) is removed with the key-prefix tables it tested (CHANGELOG: "Removed: the
  // key-prefix helpers `orgSpaceSql`, `memoryPartitionOf` and `inMemoryPartition`"); the rule itself stays `isOrganizationKey`.
  it('isOrganizationKey is the one rule: the lower-case `org:` space is an organization\'s, and no other spelling is', () => {
    const { isOrganizationKey, parseOrganizationKey } = durable;
    const keys = ['org:acme:x', 'ORG:acme:x', 'org:🚀team:x', 'orgnotes', 'org', 'Org:y', 'org:'];
    expect(keys.filter(isOrganizationKey)).toEqual(['org:acme:x', 'org:🚀team:x', 'org:']);
    expect(parseOrganizationKey('org:🚀team:x')?.orgId).toBe('🚀team');
    expect(parseOrganizationKey('ORG:acme:x')).toBeUndefined();
  });

  it('SQLite adoptIntoOrg moves a root run whose id is spelled ORG:… (LIKE ignored case and counted it as already scoped)', async () => {
    const s = new SqliteStorage(':memory:');
    await seedModelStep(s.runs, 'ORG:legacy', modelRecord(2, { text: 'legacy' }));
    await seedModelStep(s.runs, 'plain', modelRecord(2));
    const r = await s.adoptIntoOrg!('acme', { allowUnregistered: true });
    const acme = withOrg(s.runs as never, 'acme') as any;
    expect(JSON.stringify(await acme.readRun('ORG:legacy')), 'the run moved into the organization').toContain('legacy');
    expect(await s.runs.readRun('ORG:legacy'), 'and left the root').toEqual([]);
    expect(r.alreadyScoped).toBe(0);
  });

  it.each([
    ['purgeOrganization', (s: Storage, id: string) => purgeOrganization(s, id)],
  ])("%s(store, '') is refused instead of sweeping 'org::'", async (_n, purge) => {
    const s = new InMemoryStorage();
    await expect(purge(s, '')).rejects.toThrow(/invalid orgId ''/);
  });
});
