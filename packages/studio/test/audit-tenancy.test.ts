// An org-scoped audit view must start at that org's CURRENT tenancy.
//
// `__audit__` lives at the root and is deliberately not org-prefixed, so `purgeOrganization` does not
// touch it — an audit log that can be erased by the operation it is meant to record is not an audit
// log, and the operator's own history has to survive the deletion too.
//
// The consequence, measured: purge removes the org's data and leaves every record tagged
// `org: 'acme'` in place. Org ids are strings a human chooses — a company slug — so the same id going
// to a different tenant later is ordinary rather than exotic. The next tenant of that id then opened
// /audit and read who did what during the previous tenancy: actors, actions, targets.
//
// Fixed with a boundary marker rather than a deletion. `purgeOrganization` records when the id was
// released, and an org-scoped view only shows what happened after. The operator's unscoped view is
// unchanged and still shows everything, including the purge.
import { describe, it, expect, vi } from 'vitest';
import { InMemoryJournal, InMemoryStorage, toJournal, appendAuditLine, readAuditPage, withOrg, purgeOrganization, orgPurgedAt, registerOrganizationOnStore } from '@gnldev/durable';
import { seedRun } from '../../durable/test/store-seed.js';
import { scopeOf } from '../../durable/src/store-scope.js';
import { engineOf } from '../../durable/src/store/port.js';
import { createStudioApi } from '../src/server.js';
import { call } from './call.js';

// ONE copy of durable: the journals, the seed helper and the code under test share one store link.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

type Row = { actor: string; action: string; org?: string };

const audit = async (app: unknown, headers: Record<string, string> = {}) =>
  ((await (await call(app as never, '/audit', { headers })).json()) as { items: Row[] }).items;

/** One audit line about `target` in organization `org`, written through the store (the audit table). */
const line = (journal: object, actor: string, action: string, target: string, org?: string) =>
  appendAuditLine(journal, { actor, action, targetKind: 'run', targetId: target, ...(org !== undefined ? { orgId: org } : {}) });

/** Seeds an org with one run and one audit record naming `actor`. */
async function seedTenant(journal: InMemoryJournal | ReturnType<typeof toJournal>, org: string, actor: string, runId: string) {
  await seedRun(withOrg(journal, org), runId);
  await line(journal, actor, 'run.cancel', runId, org);
}

/**
 * Moves audit lines in time. The store stamps a line with its own clock and a test cannot steer it, so the passage of
 * time is written the way the store's own tests write it: the `at` column of the lines `actor` wrote.
 */
async function setAuditAt(journal: object, actor: string, to: { at: number } | { agedByMs: number }): Promise<number> {
  const s = await scopeOf(journal, 'audit-tenancy');
  const e: any = engineOf(s.store);
  if (e.family !== 'sql') throw new Error('this file moves audit time on the SQL engines only');
  const d = e.dialect;
  const set = 'at' in to ? `${d.id('at')} = ${d.exactTimeBind('$1')}` : `${d.id('at')} = ${d.plusMs(d.id('at'), String(-to.agedByMs))}`;
  const res = await e.query(`UPDATE ${d.table('audit_log')} SET ${set} WHERE actor = ${'at' in to ? '$2' : '$1'}`, 'at' in to ? [d.bindTime(d.readTime(BigInt(Math.trunc(to.at)))), actor] : [actor]);
  return res.rowCount ?? 0;
}

describe('an org id that is reused after a purge', () => {
  it('does not show the previous tenant\'s audit records to the new one', async () => {
    const storage = new InMemoryStorage();
    const journal = toJournal(storage.runs);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {} });

    await seedTenant(journal, 'acme', 'previous-tenant', 'r1');
    expect(await audit(app, { 'x-gnl-org': 'acme' }), 'the first tenant should see its own record').toHaveLength(1);

    await purgeOrganization(storage, 'acme');
    // The id is handed to somebody else, who then does something of their own.
    await new Promise((r) => setTimeout(r, 5));
    await line(journal, 'new-tenant', 'run.start', 'r9', 'acme');

    const seen = await audit(app, { 'x-gnl-org': 'acme' });
    expect(seen.map((i) => i.actor), 'the new tenant read the previous tenancy\'s history').toEqual(['new-tenant']);
  });

  it('still shows the operator everything, including the purged tenancy', async () => {
    // The other half, and the reason the records are not deleted: whoever runs the platform must be
    // able to answer "what happened to that org" after it is gone.
    const storage = new InMemoryStorage();
    const journal = toJournal(storage.runs);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {} });

    await seedTenant(journal, 'acme', 'previous-tenant', 'r1');
    await purgeOrganization(storage, 'acme');
    await new Promise((r) => setTimeout(r, 5));
    await line(journal, 'new-tenant', 'run.start', 'r9', 'acme');

    const all = await audit(app);
    expect(all.map((i) => i.actor).sort()).toEqual(['new-tenant', 'previous-tenant']);
  });

  it('leaves an org that was never purged completely alone', async () => {
    const journal = new InMemoryJournal();
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {} });
    await seedTenant(journal, 'globex', 'someone', 'r2');

    expect(await audit(app, { 'x-gnl-org': 'globex' })).toHaveLength(1);
    expect(await orgPurgedAt(journal, 'globex'), 'no marker should exist without a purge').toBeUndefined();
  });

  it('purging one org does not shorten another org\'s history', async () => {
    const storage = new InMemoryStorage();
    const journal = toJournal(storage.runs);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {} });
    await seedTenant(journal, 'acme', 'acme-user', 'r1');
    await seedTenant(journal, 'globex', 'globex-user', 'r2');

    await purgeOrganization(storage, 'acme');

    expect((await audit(app, { 'x-gnl-org': 'globex' })).map((i) => i.actor)).toEqual(['globex-user']);
    expect(await audit(app, { 'x-gnl-org': 'acme' })).toHaveLength(0);
  });

  it('hides rather than leaks when a record lands in the same millisecond as the purge', async () => {
    // The tie has to break one way. Entry timestamps are milliseconds and the marker is the store's
    // `purged_at` read in milliseconds, and log ids carry a random suffix, so a record written in the
    // purge's own millisecond cannot be attributed to either tenancy. It is hidden: a suppressed record is
    // a gap in one view, a leaked one is the previous tenant's activity handed to their successor. In
    // production the two events are minutes apart; this pins the direction rather than pretending the tie
    // cannot happen.
    const storage = new InMemoryStorage();
    const journal = toJournal(storage.runs);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {} });

    await registerOrganizationOnStore(journal, 'acme'); // a purge of an id the store has no record of is refused
    await purgeOrganization(storage, 'acme');
    const mark = (await orgPurgedAt(journal, 'acme'))!;
    // A record logged in the purge's own millisecond (a line the store stamped, moved to that time).
    await line(journal, 'same-ms', 'run.start', 'r1', 'acme');
    expect(await setAuditAt(journal, 'same-ms', { at: mark }), 'the line was moved to the purge\'s millisecond').toBe(1);

    expect(await audit(app, { 'x-gnl-org': 'acme' }), 'a record at the boundary was shown to the next tenant').toHaveLength(0);
    // ...while the operator still has it — hidden from one view, not erased.
    expect(await audit(app)).toHaveLength(1);
  });
});

// Reading the audit log must not cost one round trip per record in the platform's history.
//
// `listLog` is one `journal.get` per record, which was fine while each writer had its own log. Pinning
// every organization's writes to the single root log changed that: measured, a request for `limit=1`
// scoped to one org performed 2001 gets against a 2000-record log. In process that is milliseconds; on
// Postgres it is 2000 round trips to return one row, and nothing sweeps the log, so it only grows.
describe('the audit endpoint on a large log', () => {
  it('reads a bounded window instead of the whole history', async () => {
    const journal = new InMemoryJournal();
    for (let i = 0; i < 2000; i++) await line(journal, 'a', 'run.start', `r${i}`, 'acme');
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {} });

    const res = await (await call(app as never, '/audit?limit=1', { headers: { 'x-gnl-org': 'acme' } })).json();
    expect(res.items).toHaveLength(1);
    // The store's page says how many lines it read (the unit that was a count of journal reads when each line was a key).
    expect(res.scanned, `a one-row page read ${res.scanned} records`).toBeLessThan(600);
  });

  it('says so when the window cut the history short', async () => {
    // A filter that matches nothing inside the window looks exactly like a filter that matches nothing
    // at all, and only one of those is worth changing the query over.
    const journal = new InMemoryJournal();
    for (let i = 0; i < 2000; i++) await line(journal, 'a', 'run.start', `r${i}`, 'acme');
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {} });
    const res = await (await call(app as never, '/audit?limit=1', { headers: { 'x-gnl-org': 'acme' } })).json();

    expect(res.truncated, 'a partial answer was presented as a complete one').toBe(true);
    expect(res.total).toBe(2000);
    expect(res.scanned).toBeLessThan(2000);
  });

  it('does not claim truncation when the whole log fits', async () => {
    const journal = new InMemoryJournal();
    for (let i = 0; i < 5; i++) await line(journal, 'a', 'run.start', `r${i}`, 'acme');
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {} });
    const res = await (await call(app as never, '/audit', { headers: { 'x-gnl-org': 'acme' } })).json();
    expect(res.truncated).toBe(false);
    expect(res.items).toHaveLength(5);
  });

  it('keeps the RECENT end of the log, not an arbitrary slice', async () => {
    // The window is only useful if it is the recent end. Lines written in one millisecond share a time and are
    // ordered by their random id, so the lines get distinct times (the store's clock cannot be steered: each
    // line's time is written afterwards), which is what an audit log looks like in practice.
    const journal = new InMemoryJournal();
    const base = Date.now() - 2000 * 1000;
    for (let i = 0; i < 2000; i++) await line(journal, `actor-${i}`, 'run.start', `r${i}`, 'acme');
    for (let i = 0; i < 2000; i++) await setAuditAt(journal, `actor-${i}`, { at: base + i * 1000 });
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {} });
    const res = await (await call(app as never, '/audit?limit=3', { headers: { 'x-gnl-org': 'acme' } })).json();

    expect((res.items as { actor: string }[]).map((i) => i.actor)).toEqual(['actor-1999', 'actor-1998', 'actor-1997']);
  });

});

// Sweeping the audit log is OPT-IN.
//
// Nothing swept `__audit__` anywhere in the codebase, so it grew forever. But how long an audit trail
// is kept is a compliance decision, not a storage one — deleting it on the same schedule as run data
// would be an answer nobody asked for. It happens only when a period is chosen for it.
describe('retention and the audit log', () => {
  async function seedOldAndNew(journal: InMemoryJournal) {
    for (let i = 0; i < 5; i++) await line(journal, 'a', 'run.start', `r${i}`);
    expect(await setAuditAt(journal, 'a', { agedByMs: 90 * 24 * 3600 * 1000 }), 'five lines were aged 90 days').toBe(5);
    for (let i = 0; i < 3; i++) await line(journal, 'b', 'run.start', `n${i}`);
  }
  const lines = async (journal: object) => (await readAuditPage(journal, { limit: 1000 })).total;
  const sweep = (app: unknown, body: unknown) =>
    call(app as never, '/retention/sweep', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });

  it('leaves the log alone unless a period is given', async () => {
    const journal = new InMemoryJournal();
    await seedOldAndNew(journal);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });

    const res = await (await sweep(app, { olderThanMs: 1000 })).json();
    expect(res.audit, 'the log was swept without being asked').toBeUndefined();
    expect(await lines(journal)).toBeGreaterThanOrEqual(8);
  });

  it('sweeps only what is older than the given period', async () => {
    const journal = new InMemoryJournal();
    await seedOldAndNew(journal);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });

    const res = await (await sweep(app, { olderThanMs: 1000, auditOlderThanMs: 30 * 24 * 3600 * 1000 })).json();
    expect(res.audit.deleted).toBe(5);
    // The three recent records survive — and so does the record the sweep wrote about itself.
    expect(await lines(journal)).toBeGreaterThanOrEqual(4);
  });

  it('never erases the evidence of the sweep itself', async () => {
    const journal = new InMemoryJournal();
    await seedOldAndNew(journal);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });

    await sweep(app, { olderThanMs: 1000, auditOlderThanMs: 1 });
    const rows = await audit(app);
    expect(rows.map((r) => r.action), 'the sweep swept away its own record').toContain('retention.sweep');
  });
});
