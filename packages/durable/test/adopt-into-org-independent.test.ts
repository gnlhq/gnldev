// `adoptIntoOrg` — the upgrade path from a free, org-less deployment to a paid one.
//
// The dangerous half is the platform-key rule. Move too much and the deployment breaks: `schema_version`
// under an org prefix leaves it looking unversioned, `__org__:acme` makes every organization stop
// resolving, the paid token rows make nobody able to log in. Move too little and the adopting
// organization silently loses data that was theirs — no error, no leak, the cemented failure at
// deployment scale, which is the thing this feature exists to prevent.
//
// So the rule is attacked from both sides: every platform key must stay, and every reserved key family
// the PRODUCT writes under an org prefix must move.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, isPlatformKey } from '../src/index.js';
import { registerOrganizationOnStore, isOrganizationRegistered, toJournal, withOrgStorage } from '../src/index.js';
import { seedModelStep, modelRecord } from './store-seed.js';

/** Reserved keys that are platform state — moving any of these breaks the deployment. */
const PLATFORM = [
  '__org__:acme',              // registration records; moving it makes requireRegistration reject everyone
  '__agent_registry__:bot',    // "may this code-agent serve at all" — never a per-organization decision
  '__eeuser__:u1',             // paid user store
  '__eetoken__:t1',            // …and its tokens: move these and nobody can authenticate
  '__eeaudit__:a1',
  '__budget__:acme',           // set BY the operator, already keyed by organization
  '__policy__',
  '__pricing__',
];

/** Reserved keys that ARE an organization's data and must travel with it. */
const ADOPTABLE = ['__usage__:acme', '__metrics__:all', '__metrics__run:r1'];

  // The organization is REGISTERED first, because `adoptIntoOrg` refuses an unregistered id — a
  // one-keystroke typo would otherwise move every row under `org:<typo>:` and running it again with
  // the right name would fix nothing, since those rows now count as already-scoped. Registering here
  // rather than passing `allowUnregistered` keeps these tests on the path a real upgrade takes.
// The root's data is finished runs (a run still executing at the root blocks adoption) and a usage counter.
const seedRoot = async (s: InMemoryStorage, runIds: string[], orgId = 'acme') => {
  for (const id of runIds) await seedModelStep(s.runs, id, modelRecord(2));
  await registerOrganizationOnStore(toJournal(s.runs), orgId);
};
const idsOf = async (runs: unknown): Promise<string[]> => {
  const page = (await (runs as any).listRuns({ limit: 1000 })) as Array<{ runId: string }> | { items: Array<{ runId: string }> };
  return (Array.isArray(page) ? page : page.items).map((r) => r.runId).sort();
};

describe('the platform-key rule, from the side that breaks the deployment', () => {
  it.each(PLATFORM)('%s is classified as platform and left at the root', (key) => {
    expect(isPlatformKey(key),
      `${key} would be moved into an organization. Depending on which one, that ends as "no organization `
      + 'resolves" or "nobody can authenticate" — on the deployment being migrated, at the moment of '
      + 'migration.').toBe(true);
  });

  it.each(ADOPTABLE)('%s is classified as organization data', (key) => {
    expect(isPlatformKey(key), `${key} is the adopting organization's own data and would be left behind`).toBe(false);
  });

  it('an ordinary key is never mistaken for platform state', () => {
    for (const k of ['r-1:model:0', 'mem:t-1', 'anything']) expect(isPlatformKey(k)).toBe(false);
  });
});

/**
 * FINDING — two reserved key families that ARE organization data are classified as platform.
 *
 * `ADOPTABLE_RESERVED_PREFIXES` is `['__usage__', '__metrics__']`, described as the only reserved keys
 * ever seen written under an `org:<id>:` prefix. Measured against @gnldev/studio, driving its own routes
 * as an organization-bound admin on an org-scoped journal:
 *
 *   POST /workflows       -> org:acme:__studio_wf__wf1        (managed workflow definitions)
 *   POST /managed-agents  -> org:acme:__studio_agent__:bot    (managed agent versions)
 *
 * Both are written through the ALS-scoped reader — `rw.put(WF_STORE_PRE + …)` and the agent store's
 * `p(AGENT_STORE_PRE + …)` — so on a paid deployment they are per-organization by construction, and
 * `GET /workflows` / `GET /managed-agents` read them back through the same scope.
 *
 * On upgrade, a free deployment's managed workflows and promoted agent versions therefore stay at the
 * root, where nothing org-scoped will ever read them again. The definitions are not deleted; they
 * become unreachable, which is worse than an error because the operator sees an empty list and
 * concludes the upgrade simply did not carry them.
 *
 * The allow-list design is right — a forgotten DENY entry moves platform state, a forgotten ALLOW entry
 * only leaves data behind. These two are forgotten ALLOW entries.
 */
describe('managed workflow and agent stores are adopted, not left behind', () => {
  it.each([
    ['__studio_wf__wf1', 'managed workflow definitions'],
    ['__studio_agent__:bot', 'managed agent versions'],
    // @gnldev/optimizer keeps each replay's outcome through the journal it is handed — through Studio,
    // the caller's org-scoped view — so a paid deployment holds them under `org:<id>:`.
    ['__optimizer__:exp:support:000000000000001-abc', 'optimizer replay history'],
  ])('%s (%s) is organization data, not platform state', (key) => {
    expect(isPlatformKey(key),
      'studio writes this key under `org:<id>:` on a paid deployment — measured through its own routes — '
      + 'so it is the adopting organization\'s data. Classified as platform, it stays at the root on '
      + 'upgrade and the organization silently loses it.')
      .toBe(false);
  });
  // The case that seeded `__studio_wf__` / `__studio_agent__` journal keys and listed `org:acme:` keys is removed: Studio's managed
  // workflows and agents are the store's records now (CHANGELOG: "Studio's managed workflows, managed agent versions and alert
  // markers are the store's records"); the key classification above is what is left of it.
});

describe('adoption moves what belongs to the organization and nothing else', () => {
  async function adopted() {
    const s = new InMemoryStorage();
    await seedRoot(s, ['r-1', 'r-2']);
    const result = await s.adoptIntoOrg!('acme');
    return { s, result };
  }

  it('ordinary run data moves under the organization', async () => {
    const { s } = await adopted();
    expect(await idsOf(withOrgStorage(s, 'acme').runs), 'the runs did not move').toEqual(['r-1', 'r-2']);
    expect(await idsOf(s.runs).then((ids) => ids.filter((i) => i === 'r-1' || i === 'r-2')), 'the originals were copied rather than moved').toEqual([]);
  });

  it('the platform state stays at the root: the organization is still registered, once, at the root', async () => {
    const { s } = await adopted();
    expect(await isOrganizationRegistered(toJournal(s.runs), 'acme'), 'the registration was moved or lost').toBe(true);
  });

  // The result's `skippedPlatformKeys` is always empty now (the store's adoption moves tables, there are no platform journal keys
  // to decline: CHANGELOG, `adoptIntoOrg` moves the store's rows): the case that listed the declined families is removed.

  it('a dry run reports the same plan and changes nothing', async () => {
    const s = new InMemoryStorage();
    await seedRoot(s, ['r-1', 'r-2']);
    const before = await idsOf(s.runs);

    const plan = await s.adoptIntoOrg!('acme', { dryRun: true });
    const after = await idsOf(s.runs);
    const real = await s.adoptIntoOrg!('acme');

    expect(plan.dryRun).toBe(true);
    expect(after, 'a dry run modified the store').toEqual(before);
    expect(plan.moved, 'the dry run predicted a different plan from the one that ran').toEqual(real.moved);
  });
});

describe('running it twice', () => {
  it('moves nothing the second time', async () => {
    const s = new InMemoryStorage();
    await seedRoot(s, ['r-1']);
    const first = await s.adoptIntoOrg!('acme');
    const second = await s.adoptIntoOrg!('acme');

    const total = (r: { moved: Record<string, number> }) => Object.values(r.moved).reduce((a, b) => a + b, 0);
    expect(total(first), 'the first run moved nothing — the test proves nothing').toBeGreaterThan(0);
    expect(total(second), 'a second run moved rows again — adoption is not idempotent').toBe(0);
  });

  it('never nests one organization inside another', async () => {
    const s = new InMemoryStorage();
    await seedRoot(s, ['r-1']);
    await s.adoptIntoOrg!('acme');
    await s.adoptIntoOrg!('acme');
    await registerOrganizationOnStore(toJournal(s.runs), 'globex');
    await s.adoptIntoOrg!('globex'); // a second adoption, of an already-adopted store

    expect((await idsOf(s.runs)).filter((k) => /^org:[^:]+:org:/.test(k)),
      'a run was nested as org:a:org:b: — the second organization swallowed the first')
      .toEqual([]);
    expect(await idsOf(withOrgStorage(s, 'globex').runs), 'the second adoption took the first organization\'s run').toEqual([]);
  });

  it('does not adopt another organization\'s rows into this one', async () => {
    const s = new InMemoryStorage();
    await registerOrganizationOnStore(toJournal(s.runs), 'globex');
    await seedModelStep(withOrgStorage(s, 'globex').runs, 'r-g', modelRecord(2));
    await seedModelStep(s.runs, 'r-shared', modelRecord(2));
    await registerOrganizationOnStore(toJournal(s.runs), 'acme');   // adoption refuses an unregistered organization
    await s.adoptIntoOrg!('acme');

    expect(await idsOf(withOrgStorage(s, 'globex').runs), 'globex\'s run was adopted into acme').toEqual(['r-g']);
    expect(await idsOf(withOrgStorage(s, 'acme').runs), 'the unscoped run was not adopted').toEqual(['r-shared']);
  });
});

describe('the organization id is validated before anything moves', () => {
  it.each(['', 'a:b', 'org:x'])('%s is refused', async (bad) => {
    const s = new InMemoryStorage();
    await seedRoot(s, ['r-1']);
    await expect(s.adoptIntoOrg!(bad), `'${bad}' was accepted as an organization id`).rejects.toThrow();
    // What matters is that nothing moved.
    expect(await idsOf(s.runs), 'rows moved before the id was rejected').toContain('r-1');
    expect(await isOrganizationRegistered(toJournal(s.runs), 'acme'), 'the registration was disturbed').toBe(true);
  });
});
