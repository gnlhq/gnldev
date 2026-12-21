// `actingAs` — the field that separates "acme's own admin did this" from "the operator did this
// inside acme".
//
// `org` answers "which organization was this about", and it fills from the actor's own binding OR from
// the scope the request resolved into. Both give `acme` for a platform operator working inside acme, so
// the record could not tell the two apart — and the second is the event a customer asks about.
//
// THE TRAP THIS FILE IS BUILT AROUND. In the case that motivated the field, `actingAs` and `org` hold
// the SAME value, so a test that only asserts `actingAs === 'acme'` passes on an implementation that
// simply copies `org`. The distinguishing case is the BOUND identity: `org` set, `actingAs` ABSENT.
// Every test here is paired against that case, and `actingAs = org` is mutated to prove it.
import { describe, it, expect, vi } from 'vitest';
import { InMemoryStorage, toJournal, withOrg, readAuditPage } from '@gnldev/durable';
import { seedModelStep } from '../../durable/test/store-seed.js';
import { PLATFORM_ADMIN_ROLE } from '@gnldev/auth';
import { createRestApi } from '../src/index.js';
import { call } from './call.js';

// ONE copy of durable: the journal this file seeds (and the helper that seeds it) and the code under test that reads it
// must share one store link, so `@gnldev/durable` is the source copy for the whole module graph of this file.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

type AuditRecord = { actor?: string; action?: string; target?: string; org?: string; actingAs?: string; reason?: string };

const authProvider = {
  authenticate: (req: Request) => {
    const t = req.headers.get('authorization')?.replace('Bearer ', '');
    if (t === 'acme-adm') return { kind: 'operator', roles: ['admin'], id: 'u-acme', orgId: 'acme' };
    if (t === 'globex-adm') return { kind: 'operator', roles: ['admin'], id: 'u-globex', orgId: 'globex' };
    // The unbound platform operator, now SAYING so — see scope.ts: the platform scope is an explicit
    // grant, never inferred from a missing orgId.
    if (t === 'ops') return { kind: 'operator', roles: ['admin', PLATFORM_ADMIN_ROLE], id: 'u-ops' };
    return null;
  },
  authorize: () => ({ allow: true }),
  capabilities: () => ({ sso: false, rbac: false, audit: false, multiOrganization: false, users: false }),
};
const AS = {
  acme: { authorization: 'Bearer acme-adm' },
  globex: { authorization: 'Bearer globex-adm' },
  ops: { authorization: 'Bearer ops' },
};

async function mkApi() {
  const journal = toJournal(new InMemoryStorage());
  // A run in each organization, so a cancel has something real to act on (born, one model step, completed: what the
  // route checks for existence — without it the route answers 404 and never reaches the audit line, so the whole file
  // would assert on records that were never written).
  for (const [org, run] of [['acme', 'r-acme'], ['globex', 'r-globex']] as const) {
    await seedModelStep(withOrg(journal, org), run, { content: [{ type: 'text', text: 'x' }], finishReason: 'stop' });
  }
  // A run in the SHARED (org-less) scope, for the operator-acting-outside-any-organization case.
  await seedModelStep(journal, 'r-shared', { content: [{ type: 'text', text: 'x' }], finishReason: 'stop' });
  const api = createRestApi(
    { journal, agents: {} } as never,
    { org: {}, auth: authProvider } as never,
  );
  return { api, journal };
}

/** Every audit line the store holds (the root's view: every organization's and the root's), by id. */
const auditLines = async (journal: unknown): Promise<Array<AuditRecord & { id?: string }>> =>
  (await readAuditPage(journal, { limit: 100 })).items as never;

/** Cancels a run and returns the audit record it wrote. */
async function cancelAndAudit(
  api: unknown, journal: unknown, runId: string, headers: Record<string, string>,
): Promise<AuditRecord | undefined> {
  const before = new Set((await auditLines(journal)).map((l: any) => l.id));
  await call(api as never, `/runs/${runId}/cancel`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}',
  });
  const fresh = (await auditLines(journal)).filter((l: any) => !before.has(l.id));
  expect(fresh.length, 'one cancel writes one audit line').toBeLessThanOrEqual(1);
  return fresh[0];
}

describe('an unbound operator acting inside an organization', () => {
  it('is recorded as acting as that organization', async () => {
    const { api, journal } = await mkApi();
    const rec = await cancelAndAudit(api, journal, 'r-acme', { ...AS.ops, 'x-gnl-org': 'acme' });

    expect(rec, 'no audit record was written at all').toBeTruthy();
    expect(rec!.org, 'the record does not say which organization this was about').toBe('acme');
    expect(rec!.actingAs,
      'the record cannot distinguish the operator acting inside acme from acme\'s own admin — which is '
      + 'the event a customer would ask about')
      .toBe('acme');
  });

  it('carries the reason the operator gave', async () => {
    const { api, journal } = await mkApi();
    const rec = await cancelAndAudit(api, journal, 'r-acme', {
      ...AS.ops, 'x-gnl-org': 'acme', 'x-gnl-reason': 'destek talebi #4712',
    });

    expect(rec!.reason, 'the operator supplied a reason and the trail did not keep it').toBe('destek talebi #4712');
  });

  it('and records the action without one when none is given', async () => {
    const { api, journal } = await mkApi();
    const rec = await cancelAndAudit(api, journal, 'r-acme', { ...AS.ops, 'x-gnl-org': 'acme' });

    expect(rec!.actingAs, 'the record was dropped entirely for want of a reason').toBe('acme');
    expect('reason' in rec!, 'an absent reason was stored as an empty field rather than omitted').toBe(false);
  });
});

/**
 * THE DISCRIMINATING CASE. A bound identity acting in its OWN organization must have `org` and NOT
 * `actingAs` — acting inside your own organization is not acting as anyone.
 *
 * Without these, `actingAs = org` is indistinguishable from the real implementation: in the operator
 * case above the two hold the same value, so copying `org` would satisfy every assertion there.
 */
describe('a bound identity acting in its own organization', () => {
  it.each([['acme', 'r-acme'], ['globex', 'r-globex']] as const)(
    '%s has an org but no actingAs', async (org, runId) => {
      const { api, journal } = await mkApi();
      const rec = await cancelAndAudit(api, journal, runId, AS[org]);

      expect(rec, 'no audit record was written').toBeTruthy();
      expect(rec!.org, 'the record lost the organization entirely').toBe(org);
      expect(rec!.actingAs,
        'a bound identity was recorded as ACTING AS its own organization. Either `actingAs` is just a '
        + 'second name for `org`, or the "no organization of their own" condition was dropped — and the '
        + 'field then says nothing that `org` did not already say.')
        .toBeUndefined();
      expect('actingAs' in rec!, 'actingAs was stored as an empty field rather than omitted').toBe(false);
    });

  // The two fields must not be interchangeable across the whole matrix, not just in one case.
  it('so actingAs is present in exactly one of the two shapes', async () => {
    const { api, journal } = await mkApi();
    const bound = await cancelAndAudit(api, journal, 'r-acme', AS.acme);
    const unbound = await cancelAndAudit(api, journal, 'r-acme', { ...AS.ops, 'x-gnl-org': 'acme' });

    expect(bound!.org, 'the two cases disagree about `org`, so they are not comparable').toBe(unbound!.org);
    expect([bound!.actingAs, unbound!.actingAs],
      'both shapes carry the same actingAs — the field does not discriminate on the only axis it exists for')
      .toEqual([undefined, 'acme']);
  });
});

describe('an operator acting outside any organization', () => {
  it('has neither field', async () => {
    const { api, journal } = await mkApi();
    // No org header: the request resolves into no organization at all.
    await call(api as never, '/runs/r-shared/cancel', {
      method: 'POST', headers: { 'content-type': 'application/json', ...AS.ops }, body: '{}',
    });
    const log = await auditLines(journal);
    const rec = log[0];

    expect(rec, 'no audit record was written for an org-less cancel').toBeTruthy();
    expect(rec!.actingAs, 'an operator acting in no organization was recorded as acting as one').toBeUndefined();
    expect(rec!.org, 'an org appeared from nowhere').toBeUndefined();
  });

  it('and the actor is still recorded, so the trail is not anonymous', async () => {
    const { api, journal } = await mkApi();
    const rec = await cancelAndAudit(api, journal, 'r-acme', { ...AS.ops, 'x-gnl-org': 'acme' });
    expect(rec!.actor, 'the record does not say who did it').toBe('operator:u-ops'); // staff are named operator:<id> in the trail, apart from end users
    expect(rec!.action).toBe('run.cancel');
    expect(rec!.target).toBe('r-acme');
  });
});
