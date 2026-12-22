// Increment 3: a storage-backed server builds per-organization instances with `withOrgStorage`.
//
// The failure mode this file exists for is not a missing wrapper — it is a wrapper that is built and
// then BYPASSED. A call site that reaches the root `config.storage` or `baseJournal` on a
// per-organization request path leaves no error and no leak in the response; it leaves an UNPREFIXED
// KEY in the store. So the central assertion is not about any one route: after org-scoped traffic,
// every run key must carry an organization prefix, except the handful that are deliberately global.
//
// The other half of the lens is asserted alongside it, because a wrapper that isolates perfectly and
// hides the owner's own data passes every leak test ever written.
import { describe, it, expect, vi } from 'vitest';
import { InMemoryStorage, orgStorageScopeOf, listAgentRegistry, withOrg } from '@gnldev/durable';
import { scopeOf } from '../../durable/src/store-scope.js';
import { engineOf } from '../../durable/src/store/port.js';
import { createRestApi } from '../src/index.js';
import { call } from './call.js';

// ONE copy of durable: the storage this file makes, the store reads it asks and the code under test that writes it must
// share one store link (a second copy refuses the first copy's journal by design), so `@gnldev/durable` is the source
// copy for the whole module graph of this file.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

/**
 * Every run row the store holds, as `<org>/<runId>` (the root scope is the empty organization): where a run LANDED.
 * The probe is the store's own table, below any wrapper: a call site that bypassed the scoped port writes under the
 * wrong organization (or the root) here, whatever the response said.
 */
async function runRows(storage: InMemoryStorage): Promise<string[]> {
  const s = await scopeOf(storage.runs, 'org-wiring-test');
  const e: any = engineOf(s.store);
  const rows: Array<{ org_id: string; run_id: string }> = (await e.query(`SELECT org_id, run_id FROM ${e.dialect.table('runs')}`, [])).rows;
  return rows.map((r) => `${r.org_id}/${r.run_id}`).sort();
}

const usage = { inputTokens: { total: 1, text: 1 }, outputTokens: { total: 1, text: 1, reasoning: undefined }, totalTokens: 2 };
const model: any = {
  specificationVersion: 'v2', provider: 'mock', modelId: 'm', supportedUrls: {},
  doGenerate: async () => ({ content: [{ type: 'text', text: 'ok' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }),
};

const authProvider = {
  authenticate: (req: Request) => {
    const t = req.headers.get('authorization')?.replace('Bearer ', '');
    if (t === 'acme') return { kind: 'operator', roles: ['admin'], id: 'u-acme', orgId: 'acme' };
    if (t === 'globex') return { kind: 'operator', roles: ['admin'], id: 'u-globex', orgId: 'globex' };
    // the platform operator: unbound, with the explicit platform-admin grant
    if (t === 'root') return { kind: 'operator', roles: ['admin', 'platform-admin'], id: 'u-root' };
    return null;
  },
  authorize: () => ({ allow: true }),
  capabilities: () => ({ sso: false, rbac: false, audit: false, multiOrganization: false, users: false }),
};
const AS = { acme: { authorization: 'Bearer acme' }, globex: { authorization: 'Bearer globex' } };

function mkApi() {
  const storage = new InMemoryStorage();
  const api = createRestApi(
    { storage, agents: { a: { model } } } as never,
    { org: {}, auth: authProvider } as never,
  );
  return { api, storage };
}

const runAs = (api: any, who: Record<string, string>, runId: string, prompt = 'hi') =>
  call(api, '/agents/a/run', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...who },
    body: JSON.stringify({ runId, prompt }),
  });

/**
 * (The journal key prefixes below are 0.18's layout, kept as the record of what is root by design: a run's rows are the
 * store's now, and the isolation is asserted on the store's rows, `runRows`.)
 * Keys the deployment writes at the ROOT on purpose, confirmed against the source rather than assumed:
 *   `__audit__`   — the audit contract is explicitly root-only ("ALWAYS the ROOT journal, NEVER an
 *                   org-scoped view"), so one tamper-evident log covers every organization;
 *   `__agent__`   — the agent-approval registry: "may this agent serve at all" is a platform decision,
 *                   never a per-organization one, and every route that touches it is platform-admin;
 *   `__org__`     — organization registration records, which by definition cannot live inside an org;
 *   `__gnl_`      — the readiness probe and other framework-internal markers.
 * Anything else appearing unprefixed after org-scoped traffic is a call site that reached the root.
 */

describe('a storage-backed server scopes every port per organization', () => {
  it('writes nothing unprefixed while serving organization-scoped requests', async () => {
    const { api, storage } = mkApi();

    const acme = await runAs(api, AS.acme, 'r-acme');
    const globex = await runAs(api, AS.globex, 'r-globex');
    expect(acme.status, await acme.text()).toBe(200);
    expect(globex.status).toBe(200);

    // Where every run landed, read from the store's rows: each is under an organization, none at the root.
    const rows = await runRows(storage);
    const unscoped = rows.filter((r) => r.startsWith('/'));

    expect(rows.length, 'nothing was written at all — the probe proves nothing').toBeGreaterThan(0);
    expect(unscoped,
      'an organization-scoped request wrote a root row: some call site reached the root storage '
      + 'instead of the scoped one. That is the wiring failure — a wrapper built and then bypassed.')
      .toEqual([]);
  });

  it('and each organization\'s keys carry its own prefix', async () => {
    const { api, storage } = mkApi();
    await runAs(api, AS.acme, 'r-acme');
    await runAs(api, AS.globex, 'r-globex');

    const rows = await runRows(storage);
    expect(rows.includes('acme/r-acme'), 'acme\'s run did not land under acme').toBe(true);
    expect(rows.includes('globex/r-globex'), 'globex\'s run did not land under globex').toBe(true);
    expect(rows.filter((r) => r === 'acme/r-globex' || r === 'globex/r-acme'), 'a run landed in the wrong organization').toEqual([]);
    // And through the organization's own scoped reader: it sees its run, not the other's.
    const acmeSees = (await withOrg(storage.runs as never, 'acme').listRuns!()) as { items: Array<{ runId: string }> } | Array<{ runId: string }>;
    const acmeIds = (Array.isArray(acmeSees) ? acmeSees : acmeSees.items).map((r) => r.runId);
    expect(acmeIds).toContain('r-acme');
    expect(acmeIds).not.toContain('r-globex');
  });
});

describe('the keys that are deliberately at the root', () => {
  /**
   * Confirmed rather than assumed, and not by timing: `recordAgent` is kicked off at construction but
   * lands after the first await point, so "written at boot" is not observable. The claim that matters
   * is what the key is keyed BY. The agent-approval registry is per-AGENT — "may this agent serve at
   * all" is a platform decision — so serving more organizations must not grow it, and its key must
   * carry the agent's name rather than any organization's.
   */
  it('the agent registry is keyed by agent, and does not grow with organizations', async () => {
    // B2: the registry is a store family (`registry:agent`), read at the root scope through the public reader.
    // The platform operator's GET /agents/registry waits for the boot recording, so the read below is not a race.
    const rootRegistry = async (api: any, s: InMemoryStorage) => {
      expect((await call(api, '/agents/registry', { headers: { authorization: 'Bearer root' } })).status).toBe(200);
      return (await listAgentRegistry(s.runs as never)).map((r) => r.name).sort();
    };

    const oneOrg = mkApi();
    await runAs(oneOrg.api, AS.acme, 'r-1');
    const afterOne = await rootRegistry(oneOrg.api, oneOrg.storage);

    const twoOrgs = mkApi();
    await runAs(twoOrgs.api, AS.acme, 'r-1');
    await runAs(twoOrgs.api, AS.globex, 'r-2');
    const afterTwo = await rootRegistry(twoOrgs.api, twoOrgs.storage);

    expect(afterOne, 'the registry record is not what lands at the root — this confirmation is about something else')
      .toEqual(['a']);
    expect(afterTwo,
      'the root registry grew when a second organization was served — the registry is per-organization '
      + 'after all, or something else reached past the wrapper')
      .toEqual(afterOne);
    // and no organization holds a record of its own
    expect(await listAgentRegistry(withOrg(twoOrgs.storage.runs as never, 'acme') as never), 'an organization holds a registry record').toEqual([]);
    expect(await listAgentRegistry(withOrg(twoOrgs.storage.runs as never, 'globex') as never), 'an organization holds a registry record').toEqual([]);
  });

  it('and a second organization adds only its own prefixed keys', async () => {
    const { api, storage } = mkApi();
    await runAs(api, AS.acme, 'r-acme');
    const beforeRoot = (await runRows(storage)).filter((r) => r.startsWith('/'));

    await runAs(api, AS.globex, 'r-globex');
    const after = await runRows(storage);
    const afterRoot = after.filter((r) => r.startsWith('/'));

    expect(afterRoot, 'serving a second organization grew the root row set').toEqual(beforeRoot);
    expect(after.some((r) => r.startsWith('globex/')),
      'the second organization wrote nothing under its own scope').toBe(true);
  });
});

describe('the owner can get in', () => {
  // The regression that made `GET /runs` show an organization NONE of its own runs. It was a `Page`
  // contract mismatch two layers down, and no leak test could see it.
  it('acme sees its own run in GET /runs', async () => {
    const { api } = mkApi();
    await runAs(api, AS.acme, 'r-acme');

    const res = await call(api, '/runs', { headers: AS.acme });
    expect(res.status).toBe(200);
    const runs = await res.json();
    const ids = (Array.isArray(runs) ? runs : runs.items).map((r: any) => r.runId);

    expect(ids, 'the owner was shown none of its own runs — cemented, with no error anywhere').toContain('r-acme');
  });

  it('and by its own unprefixed id, not the internal one', async () => {
    const { api } = mkApi();
    await runAs(api, AS.acme, 'r-acme');

    const runs = await (await call(api, '/runs', { headers: AS.acme })).json();
    const ids = (Array.isArray(runs) ? runs : runs.items).map((r: any) => r.runId);
    expect(ids, 'the owner was handed prefixed run ids it cannot pass back in').not.toContain('org:acme:r-acme');
  });

  it('and can read that run back by the id it was given', async () => {
    const { api } = mkApi();
    await runAs(api, AS.acme, 'r-acme');

    const res = await call(api, '/runs/r-acme', { headers: AS.acme });
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json()), 'the run detail is empty for its owner').not.toBe('[]');
  });
});

describe('a stranger stays out', () => {
  it('globex does not see acme\'s run in its list', async () => {
    const { api } = mkApi();
    await runAs(api, AS.acme, 'r-acme');
    await runAs(api, AS.globex, 'r-globex');

    const runs = await (await call(api, '/runs', { headers: AS.globex })).json();
    const ids = (Array.isArray(runs) ? runs : runs.items).map((r: any) => r.runId);

    expect(ids, 'another organization\'s run appeared in the list').not.toContain('r-acme');
    expect(ids, 'globex lost its own run — this control would pass on a store that shows nobody anything').toContain('r-globex');
  });

  it('and cannot read it by id', async () => {
    const { api } = mkApi();
    await runAs(api, AS.acme, 'r-acme', 'ACME-SECRET-PROMPT');

    const res = await call(api, '/runs/r-acme', { headers: AS.globex });
    expect(await res.text(), 'another organization read the run body').not.toContain('ACME-SECRET-PROMPT');
  });

  /**
   * `GET /runs/:id` answers a stranger `200 []` rather than `404`.
   *
   * No leak — the body is empty. But it is inconsistent with `agentGate`, which answers the SAME 404
   * for "no such agent" and "not yours" precisely so a non-owning organization cannot learn a thing
   * EXISTS. Here the two cases are distinguishable in principle: a run id that exists in another
   * organization and one that exists nowhere both return `[]` today, so nothing leaks YET — but the
   * contract is weaker than the one next door, and any future difference between those two answers
   * becomes an existence oracle.
   *
   * Pinned as it stands, with the equivalence that makes it safe asserted explicitly: the day the two
   * diverge, this fails.
   */
  it('answers a stranger the same way for a foreign run and a nonexistent one', async () => {
    const { api } = mkApi();
    await runAs(api, AS.acme, 'r-acme');

    const foreign = await call(api, '/runs/r-acme', { headers: AS.globex });
    const missing = await call(api, '/runs/never-existed', { headers: AS.globex });

    expect(foreign.status, 'a foreign run and a missing one now answer differently — that is an existence oracle')
      .toBe(missing.status);
    expect(await foreign.text(), 'the bodies differ, so a stranger can tell the run exists')
      .toBe(await missing.text());
  });
});

describe('usage accounting survives the scoping', () => {
  // Written through the SCOPED storage, read from the ROOT with `withOrg` applied by `getOrgUsage`.
  // Those are two different code paths onto the same keys; if they ever disagree, usage reads zero and
  // a budget silently never triggers.
  it('acme\'s usage counts acme\'s runs and not globex\'s', async () => {
    const { api } = mkApi();
    await runAs(api, AS.acme, 'r-a1');
    await runAs(api, AS.acme, 'r-a2');
    await runAs(api, AS.globex, 'r-g1');

    const acme = await (await call(api, '/usage', { headers: AS.acme })).json();
    const globex = await (await call(api, '/usage', { headers: AS.globex })).json();

    expect(acme.usage?.runs, 'usage read zero for an organization that has runs — the write path and the '
      + 'read path disagree about where counters live, and a budget would never trigger').toBe(2);
    expect(globex.usage?.runs, 'usage crossed organizations').toBe(1);
  });
});

/**
 * The five ports OTHER than `runs`, which is what increment 3 is actually for.
 *
 * `runs` alone cannot tell the two build paths apart: the journal-only path
 * (`withOrg(baseJournal, id)`) and the storage path (`withOrgStorage(storage, id).runs`) produce the
 * SAME prefixed keys, so every assertion above passes under either. Measured — forcing the journal-only
 * path leaves all of them green. And `memory`, `vectors`, `work`, `cache` and `meta` are not reachable
 * through any `createRestApi` route, so no HTTP request can distinguish them either.
 *
 * What DOES distinguish the paths is the seam the wiring changed: what the per-organization registry is
 * HANDED. `createGnl` resolves its memory source as `config.storage ?? config.journal`, so a
 * `memoryFactory` sees a scoped `Storage` on one path and a bare journal on the other. That is asserted
 * directly, because it is the only observable difference and it is precisely the claim.
 */
describe('a per-organization registry is handed a scoped Storage, not a bare journal', () => {
  function apiRecordingMemorySource() {
    const storage = new InMemoryStorage();
    const seen: unknown[] = [];
    const api = createRestApi(
      {
        storage,
        agents: { a: { model } },
        memoryFactory: (src: unknown) => { seen.push(src); return { getMessages: async () => [], append: async () => {} }; },
      } as never,
      { org: {}, auth: authProvider } as never,
    );
    return { api, storage, seen };
  }

  it('the source carries all six ports, and is scoped to the organization', async () => {
    const { api, seen } = apiRecordingMemorySource();
    const atBoot = seen.length;
    await runAs(api, AS.acme, 'r-acme');

    const perOrg = seen.slice(atBoot) as Array<Record<string, unknown>>;
    expect(perOrg.length, 'no per-organization registry was built').toBeGreaterThan(0);

    const src = perOrg[0]!;
    for (const port of ['runs', 'memory', 'vectors', 'work', 'cache', 'meta']) {
      expect(src[port],
        `the organization's registry was handed a source with no \`${port}\` — it is a bare journal, so `
        + 'that port is unscoped and every organization shares one set of keys')
        .toBeTruthy();
    }
    expect(orgStorageScopeOf(src), 'the source is not an organization-scoped storage').toBe('acme');
  });

  it('and each organization gets its own scope, not a shared one', async () => {
    const { api, seen } = apiRecordingMemorySource();
    const atBoot = seen.length;
    await runAs(api, AS.acme, 'r-acme');
    await runAs(api, AS.globex, 'r-globex');

    const scopes = (seen.slice(atBoot) as unknown[]).map((s) => orgStorageScopeOf(s));
    expect(scopes, 'two organizations were handed the same scope, or an unscoped source').toEqual(['acme', 'globex']);
  });
});
