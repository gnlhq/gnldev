// `GET /metrics` answered 500 to every organization-scoped caller while the unscoped operator got 200.
//
// The bridge is correct and its own comment predicts this: `countRunsByStatus` is deliberately NOT
// bridged per-organization (`organization.ts`), so under an active org `scopedNow()` returns a view
// that genuinely lacks the method and the bridge resolves the call to `undefined`. The CALL SITE broke
// the contract by doing `.catch()` on the result before awaiting it — `undefined.catch` throws.
//
// WHY NOTHING CAUGHT IT, which is the part worth keeping: the guard is a SETUP-TIME `typeof` check
// against the bridge object, and the bridge always carries the method. Whether the call RESOLVES to a
// promise depends on the ALS scope at call time. So a unit test with an unscoped reader passes, and
// only an organization-scoped request fails. A guard checked against one object while the behaviour
// depends on another.
import { describe, it, expect, vi } from 'vitest';
import { InMemoryJournal, withOrg } from '@gnldev/durable';
import { seedModelStep } from '../../durable/test/store-seed.js';
import { PLATFORM_ADMIN_ROLE } from '@gnldev/auth';
import { createStudioApi } from '../src/server.js';

// ONE copy of durable: the journal this file makes, the helper that seeds it and the code under test that reads it
// must share one store link, so `@gnldev/durable` is the source copy for the whole module graph of this file.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

const authProvider = {
  authenticate: (req: Request) => {
    const t = req.headers.get('authorization')?.replace('Bearer ', '');
    if (t === 'acme') return { kind: 'operator', roles: ['admin'], id: 'u-acme', orgId: 'acme' };
    if (t === 'globex') return { kind: 'operator', roles: ['admin'], id: 'u-globex', orgId: 'globex' };
    // The unscoped operator, now SAYING so (scope.ts: explicit grant, never inferred).
    if (t === 'ops') return { kind: 'operator', roles: ['admin', PLATFORM_ADMIN_ROLE], id: 'u-ops' };
    return null;
  },
  authorize: () => ({ allow: true }),
  capabilities: () => ({ sso: false, rbac: false, audit: false, multiOrganization: false, users: false }),
};
const AS = {
  acme: { authorization: 'Bearer acme' },
  globex: { authorization: 'Bearer globex' },
  ops: { authorization: 'Bearer ops' },
};

/**
 * One run per organization, with different token counts so the numbers cannot be confused. Each is a run the store
 * admitted and the engine's finish ended, so the counters `GET /metrics` reads are the ones that ending wrote.
 */
async function seeded() {
  const j = new InMemoryJournal();
  const put = async (org: string, run: string, tokens: number) => {
    await seedModelStep(withOrg(j, org), run, {
      content: [{ type: 'text', text: 'ok' }], finishReason: 'stop',
      usage: { inputTokens: tokens, outputTokens: 0, totalTokens: tokens },
    }, { spend: { inputTokens: tokens, outputTokens: 0 } });
  };
  await put('acme', 'r-acme', 1453);
  await put('globex', 'r-globex', 2754);
  return j;
}

const mkApi = async () =>
  createStudioApi({ reader: await seeded(), auth: authProvider, org: {} } as never) as unknown as
    (r: Request) => Promise<Response>;

const metrics = async (api: (r: Request) => Promise<Response>, who: Record<string, string>) => {
  const res = await api(new Request('http://x/metrics', { headers: who }));
  return { status: res.status, body: await res.json().catch(() => null) as Record<string, unknown> | null };
};

describe('GET /metrics for an organization-scoped caller', () => {
  // The precondition. Without a `countRunsByStatus` on the reader the bridge is never installed and
  // the whole defect is unreachable, so the test would pass having exercised nothing.
  it('the reader offers the aggregate that makes this reachable at all', async () => {
    expect(typeof (await seeded() as unknown as Record<string, unknown>).countRunsByStatus,
      'the fixture reader has no countRunsByStatus — the bridge is never installed and this suite is vacuous')
      .toBe('function');
  });

  it.each([['acme'], ['globex']] as const)('%s gets 200, not 500', async (org) => {
    const api = await mkApi();
    const { status } = await metrics(api, AS[org]);

    expect(status,
      'an organization-scoped caller got an error from the metrics endpoint. The bridge resolves '
      + '`countRunsByStatus` to undefined under an active org — deliberately — and the call site must '
      + 'tolerate that rather than calling `.catch` on a non-promise.')
      .toBe(200);
  });

  it('the unscoped operator still gets 200 — the case that always worked', async () => {
    const api = await mkApi();
    expect((await metrics(api, AS.ops)).status).toBe(200);
  });

  // The stat cards read `Runs 0 · Tokens 0` next to a run list showing one run. A 200 with zeroes is
  // the same defect wearing a different face, so the numbers are asserted, not just the status.
  it('and the numbers are that organization\'s own', async () => {
    const api = await mkApi();
    const acme = await metrics(api, AS.acme);
    const globex = await metrics(api, AS.globex);

    expect(acme.body?.total, 'acme sees no runs — the stat cards read zero next to a non-empty run list').toBe(1);
    expect(globex.body?.total).toBe(1);
    expect(acme.body?.tokens, 'acme\'s token count is not its own').toBe(1453);
    expect(globex.body?.tokens).toBe(2754);
    // `source` is the endpoint's own honesty field, naming which path produced the numbers. Under an
    // organization it must be the listRuns fallback, because the aggregate is deliberately unbridged.
    // `source` names which path produced the numbers. `materialized` means the fast-path block RAN —
    // which is the block containing the defect. If this ever reads `scan`, the fixture has stopped
    // reaching the code under test and the regression guard is vacuous again.
    expect(acme.body?.source, 'the fast path was skipped — this fixture no longer reaches the defect')
      .toBe('materialized');
    expect(JSON.stringify(acme.body), 'acme\'s metrics carry globex\'s token count').toContain('1453');
    expect(JSON.stringify(acme.body), 'acme\'s metrics carry globex\'s token count').not.toContain('2754');
    expect(JSON.stringify(globex.body), 'globex\'s metrics carry acme\'s token count').not.toContain('1453');
  });

  // The ROOT scope hides every organization's rows (ADR-0001), runs and their metrics included: the
  // operator's root view carries neither organization's numbers. It reads one by naming it.
  it('while the operator\'s root view carries no organization\'s numbers, and names one to read it', async () => {
    const api = await mkApi();
    const ops = await metrics(api, AS.ops);
    expect(ops.body?.total, 'the root view counted an organization\'s runs').toBe(0);
    expect(JSON.stringify(ops.body)).not.toContain('1453');
    expect(JSON.stringify(ops.body)).not.toContain('2754');
    const opsInAcme = await metrics(api, { ...AS.ops, 'x-gnl-org': 'acme' });
    expect(opsInAcme.body?.total).toBe(1);
    expect(opsInAcme.body?.tokens).toBe(1453);
  });
});

/**
 * THE SIBLING GUARD — is `countRunsByStatus` the only capability that can vanish at call time?
 *
 * Studio's reader is an ALS-delegating bridge: each capability is installed after a SETUP-TIME
 * `typeof` check against the RAW reader, then delegates through `scopedNow()` at call time. So a call
 * site may treat any of them as always-present. That is safe only while every bridged method also
 * exists on the org-scoped view — and `countRunsByStatus` is deliberately absent from it.
 *
 * It was the ONLY one missing from `withOrg(InMemoryJournal, 'acme')`; since then the view answers it too
 * (counted by the store in the organization only), so the set of missing members is empty — a fact, not a spot-check.
 *
 * Asserted so it stays a fact. The day `withOrg` stops bridging a capability, this fails and
 * every call site that assumes always-present needs the same `Promise.resolve(...)` treatment.
 */
describe('the org-scoped view lacks no bridged capability', () => {
  /**
   * Exactly the set studio installs on its reader bridge (server.ts `const reader`: the members it installs after a
   * `typeof (rawReader as any).X` check). The key-value members (get, put, listKeys, ...) left the journal with the port.
   */
  const BRIDGED = ['countRunsByStatus', 'listRunsPaged', 'listRunsChangedSince', 'listRuns', 'readRun',
    'beginRun', 'incrBy', 'getCounters', 'now'] as const;

  // CHANGELOG: "`withOrg(journal, o)` and `withOrgStorage(storage, o).runs` now answer `countRunsByStatus`, counted by
  // the store in the organization only." So the one member the view used to lack is there: no bridged capability
  // can resolve to `undefined` under an active organization, and the call sites' optional chaining is a spare guard.
  it('so no bridged member can resolve to undefined under an organization', () => {
    const base = new InMemoryJournal() as unknown as Record<string, unknown>;
    const scoped = withOrg(new InMemoryJournal(), 'acme') as unknown as Record<string, unknown>;

    const missing = BRIDGED.filter((m) => typeof base[m] === 'function' && typeof scoped[m] !== 'function');

    expect(BRIDGED.filter((m) => typeof base[m] === 'function'),
      'the base journal offers fewer of these than the bridge installs — the comparison is vacuous').toEqual([...BRIDGED]);
    expect(missing,
      'a SECOND bridged capability is absent from the org-scoped view. Every studio call site that '
      + 'checks `typeof rw.<method> === "function"` and then treats the result as a promise has the '
      + 'same defect as GET /metrics did — the check passes because the bridge carries the method, '
      + 'and the call resolves to undefined only under an active organization.')
      .toEqual([]);
  });
});
