// The organization's row and the owners' marks, on every store: REGISTRATION (§8 "register an organization"; IN8,
// IN10, PL54c), THE MARK INTENT and the mark upserts (the first transactions of §7 "erase a person" and "purge an
// organization"; R13), the mark readers' query, THE REGISTRATION AND PURGE MARK'S READERS (§9g.4 (4)), and the
// lock record of each transaction.
import { expect } from 'vitest';
import { ageIntent, countRows, eachLeg, markPurged } from './fixture.js';
import { observeLocks } from '../../../src/store/port.js';
import { displayMillis } from '../../../src/store/time.js';
import { OrganizationNotFoundError, OwnerMarkPendingError } from '../../../src/store/errors.js';
import { handleOf, orgView, personView, rootView } from '../../../src/store/views.js';
import type { Store } from '../../../src/store/port.js';

const orgRows = (s: Store, orgId: string) => countRows(s, 'organizations', { org_id: orgId });

eachLeg('registration', (leg, it) => {
  it('a never-used id: one row created, `active`, label and registered_at set, createdAt the store\'s clock', async () => {
    const s = await (await leg.fresh()).open();
    const r = await s.owners.registerOrganization({ orgId: 'acme', label: 'Acme Inc.' });
    expect(r.kind).toBe('registered');
    if (r.kind !== 'registered') return;
    expect(r.organization).toEqual({ id: 'acme', label: 'Acme Inc.', createdAt: displayMillis(r.registeredAt) });
    const row = (await s.owners.readOrganization({ orgId: 'acme' }))!;
    expect(row).toMatchObject({ orgId: 'acme', status: 'active', label: 'Acme Inc.', adoptedRoot: false });
    expect(row.registeredAt).toEqual(r.registeredAt);
    expect(row.purgedAt).toBeUndefined();
    expect(await s.owners.isOrganizationRegistered({ orgId: 'acme' })).toBe(true);
    // Today a label is kept only when the body gives a non-empty one.
    const r2 = await s.owners.registerOrganization({ orgId: 'bare', label: '' });
    expect(r2.kind === 'registered' && r2.organization).toEqual({ id: 'bare', createdAt: expect.any(Number) });
    expect((await s.owners.readOrganization({ orgId: 'bare' }))?.label).toBeUndefined();
    await s.close();
  });

  it('a used id (a first-use row): the two columns only are set; status, created_at and adopted_root unchanged', async () => {
    const s = await (await leg.fresh()).open();
    await s.owners.readOwnerMarks({ orgId: 'acme', subjectId: 'maria' });
    const before = (await s.owners.readOrganization({ orgId: 'acme' }))!;
    expect(before.registeredAt).toBeUndefined();
    expect(await s.owners.isOrganizationRegistered({ orgId: 'acme' })).toBe(false);
    const r = await s.owners.registerOrganization({ orgId: 'acme', label: 'Acme' });
    expect(r.kind).toBe('registered');
    const after = (await s.owners.readOrganization({ orgId: 'acme' }))!;
    expect(after).toEqual({ ...before, label: 'Acme', registeredAt: after.registeredAt });
    expect(after.registeredAt).toBeDefined();
    expect(await orgRows(s, 'acme')).toBe(1);
    await s.close();
  });

  it('the root scope is never registered and never gets an organizations row (THE ROOT SCOPE)', async () => {
    const s = await (await leg.fresh()).open();
    await expect(s.owners.registerOrganization({ orgId: '' })).rejects.toThrow(/root scope/);
    await expect(s.owners.registerOrganization({ via: rootView(handleOf(s, 'runs')) })).rejects.toThrow(/root scope/);
    expect(await s.owners.readOwnerMarks({ orgId: '', subjectId: 'maria' })).toEqual({ person: { state: 'active' } });
    expect(await orgRows(s, '')).toBe(0);
    await expect(s.owners.registerOrganization({ orgId: 'nul\u0000', label: 'x' })).rejects.toThrow(/U\+0000/);
    await expect(s.owners.registerOrganization({ orgId: 'o', label: 'bad\u0000label' })).rejects.toThrow(/U\+0000/);
    expect(await orgRows(s, 'o')).toBe(0);
    await s.close();
  });

  it('a second registration: "already registered", nothing written', async () => {
    const s = await (await leg.fresh()).open();
    await s.owners.registerOrganization({ orgId: 'acme', label: 'First' });
    const before = await s.owners.readOrganization({ orgId: 'acme' });
    expect(await s.owners.registerOrganization({ orgId: 'acme', label: 'Second' })).toEqual({ kind: 'already-registered' });
    expect(await s.owners.readOrganization({ orgId: 'acme' })).toEqual(before);
    await s.close();
  });

  it('a `purging` organization is refused, nothing written; a `purged` id is registered again, active and empty (CHANGELOG ~559: a purged id becomes a new tenancy)', async () => {
    const s = await (await leg.fresh()).open();
    await s.owners.readOwnerMarks({ orgId: 'p1' });
    await s.owners.beginOrganizationPurge({ orgId: 'p1' });
    const p1 = await s.owners.readOrganization({ orgId: 'p1' });
    expect(p1?.status).toBe('purging');
    expect(await s.owners.registerOrganization({ orgId: 'p1', label: 'x' })).toEqual({ kind: 'refused', status: 'purging' });
    expect(await s.owners.readOrganization({ orgId: 'p1' })).toEqual(p1);
    await s.owners.registerOrganization({ orgId: 'p2', label: 'old' });
    await s.owners.beginOrganizationPurge({ orgId: 'p2' });
    await markPurged(s, 'p2');
    const p2 = await s.owners.readOrganization({ orgId: 'p2' });
    expect(p2).toMatchObject({ status: 'purged' });
    expect(p2?.label).toBeUndefined();
    expect(p2?.purgedAt, 'the purge mark is there').toBeDefined();
    expect(await s.owners.isOrganizationRegistered({ orgId: 'p2' })).toBe(false);
    const again = await s.owners.registerOrganization({ orgId: 'p2', label: 'new' });
    expect(again.kind).toBe('registered');
    const p2b = await s.owners.readOrganization({ orgId: 'p2' });
    expect(p2b).toMatchObject({ orgId: 'p2', status: 'active', label: 'new', adoptedRoot: false });
    expect(p2b?.purgedAt, 'the purge mark is kept: a worker from before the purge still stops on it').toEqual(p2?.purgedAt);
    expect(await s.owners.isOrganizationRegistered({ orgId: 'p2' })).toBe(true);
    expect(await orgRows(s, 'p2')).toBe(1);
    await s.close();
  });

  it('THE MARK INTENT is read first: a live purge intent refuses the registration (retryable), nothing written; an aged one does not', async () => {
    const s = await (await leg.fresh()).open();
    await s.owners.readOwnerMarks({ orgId: 'acme' });
    await s.owners.writeMarkIntent({ orgId: 'acme', subjectId: '', kind: 'purging' });
    const err = await s.owners.registerOrganization({ orgId: 'acme' }).catch((e) => e);
    expect(err).toBeInstanceOf(OwnerMarkPendingError);
    expect(err.retryable).toBe(true);
    expect(await s.owners.isOrganizationRegistered({ orgId: 'acme' })).toBe(false);
    await ageIntent(s, 'acme', '');
    expect((await s.owners.registerOrganization({ orgId: 'acme' })).kind).toBe('registered');
    await s.close();
  });

  it('the lock record: the registration takes the organization\'s row exclusive, and nothing else', async () => {
    const s = await (await leg.fresh()).open();
    await s.owners.readOwnerMarks({ orgId: 'acme' });
    const log = observeLocks(s);
    await s.owners.registerOrganization({ orgId: 'acme' });
    log.stop();
    const tx = log.transactions.filter((t) => t.label === 'registerOrganization' && t.outcome === 'committed');
    expect(tx).toHaveLength(1);
    expect(new Set(tx[0]!.locks.map((l) => `${l.table}:${l.key.join('/')}:${l.mode}`))).toEqual(new Set(['organizations:acme:exclusive']));
    await s.close();
  });

  it('the registration readers: the not-purged rows in today\'s order; a bound port lists its own', async () => {
    const s = await (await leg.fresh()).open();
    for (const id of ['zeta', 'alpha', 'Beta', 'mid']) await s.owners.registerOrganization({ orgId: id });
    await s.owners.readOwnerMarks({ orgId: 'discovered' });
    await s.owners.registerOrganization({ orgId: 'gone' });
    await s.owners.beginOrganizationPurge({ orgId: 'gone' });
    await markPurged(s, 'gone');
    expect((await s.owners.listOrganizations()).map((o) => o.orgId)).toEqual(['Beta', 'alpha', 'discovered', 'mid', 'zeta']);
    const a = orgView(handleOf(s, 'runs'), 'alpha');
    expect((await s.owners.listOrganizations({ via: a })).map((o) => o.orgId)).toEqual(['alpha']);
    expect(await s.owners.listOrganizations({ via: orgView(handleOf(s, 'runs'), 'gone') })).toEqual([]);
    expect(await s.owners.listOrganizations({ via: personView(a, 'maria') })).toEqual([]);
    expect(await s.owners.isOrganizationRegistered({ via: a })).toBe(true);
    expect(await s.owners.isOrganizationRegistered({ orgId: 'discovered' })).toBe(false);
    expect(await s.owners.isOrganizationRegistered({ orgId: 'never' })).toBe(false);
    await expect(s.owners.registerOrganization({ via: a, orgId: 'other' })).rejects.toThrow(/bound to 'alpha'/);
    await s.close();
  });
});

eachLeg('the marks', (leg, it) => {
  it('a person\'s mark set by THE MARK INTENT is read back by the mark readers\' query; the intent alone refuses it', async () => {
    const s = await (await leg.fresh()).open();
    expect(await s.owners.readOwnerMarks({ orgId: 'o', subjectId: 'maria' })).toEqual({ person: { state: 'active' }, organization: { status: 'active', adoptedRoot: false } });
    // The intent alone (a writer between its two transactions): a reader refuses, retryably, before its first-use insert.
    await s.owners.writeMarkIntent({ orgId: 'o', subjectId: 'ana', kind: 'erasing' });
    const err = await s.owners.readOwnerMarks({ orgId: 'o', subjectId: 'ana' }).catch((e) => e);
    expect(err).toBeInstanceOf(OwnerMarkPendingError);
    expect(await countRows(s, 'subjects', { org_id: 'o', subject_id: 'ana' })).toBe(0);
    // The mark: the intent row deleted as the mark commits, the reader reads `erasing`.
    expect(await s.owners.beginPersonErasure({ orgId: 'o', subjectId: 'maria', erasureId: 'er-1', erasedBy: 'staff-1' })).toEqual({ started: true, erasureId: 'er-1' });
    expect(await countRows(s, 'mark_intents', { org_id: 'o', subject_id: 'maria' })).toBe(0);
    expect(await s.owners.readOwnerMarks({ orgId: 'o', subjectId: 'maria' })).toEqual({ person: { state: 'erasing', erasureId: 'er-1' }, organization: { status: 'active', adoptedRoot: false } });
    // A never-seen person: the mark upsert inserts the row with the mark.
    expect(await s.owners.beginPersonErasure({ orgId: 'o', subjectId: 'ghost', erasureId: 'er-2' })).toEqual({ started: true, erasureId: 'er-2' });
    expect((await s.owners.readOwnerMarks({ orgId: 'o', subjectId: 'ghost' })).person).toEqual({ state: 'erasing', erasureId: 'er-2' });
    // A second start keeps the first erasure's mark.
    expect(await s.owners.beginPersonErasure({ orgId: 'o', subjectId: 'maria', erasureId: 'er-3' })).toEqual({ started: false, erasureId: 'er-1' });
    // The same person in another organization and in the root is untouched.
    expect((await s.owners.readOwnerMarks({ orgId: 'p', subjectId: 'maria' })).person).toEqual({ state: 'active' });
    expect(await s.owners.readOwnerMarks({ orgId: '', subjectId: 'maria' })).toEqual({ person: { state: 'active' } });
    await s.close();
  });

  it('an organization\'s mark: refused when it has no row; else the intent then `purging`, read back by the readers', async () => {
    const s = await (await leg.fresh()).open();
    await expect(s.owners.beginOrganizationPurge({ orgId: 'nobody' })).rejects.toBeInstanceOf(OrganizationNotFoundError);
    expect(await countRows(s, 'mark_intents', { org_id: 'nobody' })).toBe(0);
    expect(await orgRows(s, 'nobody')).toBe(0);
    await expect(s.owners.beginOrganizationPurge({ orgId: '' })).rejects.toBeInstanceOf(OrganizationNotFoundError);
    await s.owners.readOwnerMarks({ orgId: 'o' });
    expect(await s.owners.beginOrganizationPurge({ orgId: 'o' })).toEqual({ started: true, status: 'purging' });
    expect(await countRows(s, 'mark_intents', { org_id: 'o', subject_id: '' })).toBe(0);
    expect((await s.owners.readOwnerMarks({ orgId: 'o', subjectId: 'maria' })).organization).toEqual({ status: 'purging', adoptedRoot: false });
    expect(await s.owners.beginOrganizationPurge({ orgId: 'o' })).toEqual({ started: false, status: 'purging' });
    await s.close();
  });

  it('an intent older than its life is ignored by readers and overwritten by the next writer', async () => {
    const s = await (await leg.fresh()).open();
    await s.owners.writeMarkIntent({ orgId: 'o', subjectId: 'maria', kind: 'erasing' });
    await ageIntent(s, 'o', 'maria');
    expect((await s.owners.readOwnerMarks({ orgId: 'o', subjectId: 'maria' })).person).toEqual({ state: 'active' });
    await s.owners.writeMarkIntent({ orgId: 'o', subjectId: 'maria', kind: 'erasing' });
    expect(await countRows(s, 'mark_intents', { org_id: 'o', subject_id: 'maria' })).toBe(1);
    await expect(s.owners.readOwnerMarks({ orgId: 'o', subjectId: 'maria' })).rejects.toBeInstanceOf(OwnerMarkPendingError);
    await s.close();
  });

  it('the lock record (R13): the reader share-locks subjects before organizations; a mark upsert holds only its own row', async () => {
    const s = await (await leg.fresh()).open();
    const log = observeLocks(s);
    await s.owners.readOwnerMarks({ orgId: 'o', subjectId: 'maria' });
    await s.owners.beginPersonErasure({ orgId: 'o', subjectId: 'maria', erasureId: 'e' });
    await s.owners.beginOrganizationPurge({ orgId: 'o' });
    log.stop();
    const of = (label: string) => log.transactions.filter((t) => t.label === label && t.outcome === 'committed').map((t) => t.locks.map((l) => `${l.table}:${l.mode}`));
    const reader = of('readOwnerMarks')[0]!;
    // The first-use insert, then the share read, of each row: never exclusive, `subjects` first.
    expect(reader).toEqual(['subjects:shared', 'subjects:shared', 'organizations:shared', 'organizations:shared']);
    for (const t of of('markIntent')) expect(t.every((l) => l.startsWith('mark_intents:'))).toBe(true);
    // The mark's own row, then the intent it deletes as it commits; nothing else.
    for (const t of of('markPerson')) { expect(new Set(t)).toEqual(new Set(['subjects:exclusive', 'mark_intents:exclusive'])); expect(t.at(-1)).toBe('mark_intents:exclusive'); }
    for (const t of of('markOrganization')) expect(t).toEqual(['organizations:exclusive', 'mark_intents:exclusive']);
    expect(of('markPerson')).toHaveLength(1);
    expect(of('markOrganization')).toHaveLength(1);
    await s.close();
  });
});
