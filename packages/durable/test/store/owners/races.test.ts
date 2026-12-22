// The owners domain's races, under THE INTERLEAVING STEPPER (plan §2.8 "Races"; stepper.ts): one call held before its
// statement N, for EVERY N of its path, while the other runs inside its window; then released. On every store
// (SQLite, with one writer, runs the second call after the first's window: its own serialization).
//   - registration of a never-used id against a mark reader's first-use insert (both ways): one row, registered;
//   - registration of a used id against the purge's mark upsert (both ways): either a registered row (that the purge
//     then marks) or a purge that refuses the registration, never a registration written after the mark;
//   - two registrations of one id at once: one row, one "registered" and one "already registered".
import { expect } from 'vitest';
import { countRows, eachLeg } from './fixture.js';
import { openRecorded, type RecordedStore } from '../recorder.js';
import { stepAt } from '../stepper.js';
import { OrganizationNotFoundError, OwnerMarkPendingError } from '../../../src/store/errors.js';
import type { RegisterResult } from '../../../src/store/owners/types.js';

/** How many statements one call of `op` sends, measured by the recorder on a scratch call. */
async function statementsOf(r: RecordedStore, op: string, call: () => Promise<unknown>): Promise<number> {
  const m = r.mark();
  await call().catch(() => undefined);
  return r.since(op, m).length;
}

const value = <T>(s: PromiseSettledResult<T>): T => {
  if (s.status === 'rejected') throw s.reason;
  return s.value;
};

eachLeg('owners races', (leg, it) => {
  it('registration of a never-used id against a mark reader\'s first-use insert, stepped at every statement, both ways', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const regN = await statementsOf(r, 'owners.registerOrganization', () => s.owners.registerOrganization({ orgId: 'scratch-a', label: 'x' }));
    const readN = await statementsOf(r, 'owners.readOwnerMarks', () => s.owners.readOwnerMarks({ orgId: 'scratch-b', subjectId: 'p' }));
    expect(regN).toBeGreaterThan(1);
    expect(readN).toBeGreaterThan(1);
    const check = async (orgId: string, reg: PromiseSettledResult<RegisterResult>, read: PromiseSettledResult<unknown>) => {
      expect(value(reg).kind).toBe('registered');
      expect(value(read)).toMatchObject({ person: { state: 'active' }, organization: { status: 'active', adoptedRoot: false } });
      expect(await countRows(s, 'organizations', { org_id: orgId })).toBe(1);
      expect(await s.owners.readOrganization({ orgId })).toMatchObject({ status: 'active', label: `L-${orgId}`, registeredAt: expect.anything() });
    };
    for (let n = 1; n <= regN; n++) {
      const orgId = `reg-first-${n}`;
      const out = await stepAt(r, 'owners.registerOrganization', n,
        () => s.owners.registerOrganization({ orgId, label: `L-${orgId}` }), () => s.owners.readOwnerMarks({ orgId, subjectId: 'p' }));
      expect(out.reachedHold).toBe(true);
      await check(orgId, out.first, out.second);
    }
    for (let n = 1; n <= readN; n++) {
      const orgId = `read-first-${n}`;
      const out = await stepAt(r, 'owners.readOwnerMarks', n,
        () => s.owners.readOwnerMarks({ orgId, subjectId: 'p' }), () => s.owners.registerOrganization({ orgId, label: `L-${orgId}` }));
      expect(out.reachedHold).toBe(true);
      await check(orgId, out.second, out.first);
    }
    await s.close();
  });

  it('registration of a used id against the purge\'s mark, stepped at every statement, both ways: a registered row or a refused registration', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    await s.owners.readOwnerMarks({ orgId: 'scratch-a' });
    await s.owners.readOwnerMarks({ orgId: 'scratch-b' });
    const regN = await statementsOf(r, 'owners.registerOrganization', () => s.owners.registerOrganization({ orgId: 'scratch-a' }));
    const purgeN = await statementsOf(r, 'owners.beginOrganizationPurge', () => s.owners.beginOrganizationPurge({ orgId: 'scratch-b' }));
    expect(purgeN).toBeGreaterThan(2);
    const check = async (orgId: string, reg: PromiseSettledResult<RegisterResult>, purge: PromiseSettledResult<unknown>) => {
      expect(value(purge)).toEqual({ started: true, status: 'purging' });
      const row = (await s.owners.readOrganization({ orgId }))!;
      expect(row.status).toBe('purging');
      expect(await countRows(s, 'organizations', { org_id: orgId })).toBe(1);
      if (reg.status === 'fulfilled' && reg.value.kind === 'registered') {
        // Registered while the row was live; the purge then marked it.
        expect(row).toMatchObject({ label: `L-${orgId}`, registeredAt: reg.value.registeredAt });
      } else {
        // The purge refused it: a live intent (retryable) or the mark; nothing of the registration was written.
        if (reg.status === 'fulfilled') expect(reg.value).toEqual({ kind: 'refused', status: 'purging' });
        else expect(reg.reason).toBeInstanceOf(OwnerMarkPendingError);
        expect(row.registeredAt).toBeUndefined();
        expect(row.label).toBeUndefined();
      }
      expect(await countRows(s, 'mark_intents', { org_id: orgId })).toBe(0);
    };
    for (let n = 1; n <= regN; n++) {
      const orgId = `used-reg-${n}`;
      await s.owners.readOwnerMarks({ orgId });
      const out = await stepAt(r, 'owners.registerOrganization', n,
        () => s.owners.registerOrganization({ orgId, label: `L-${orgId}` }), () => s.owners.beginOrganizationPurge({ orgId }));
      expect(out.reachedHold).toBe(true);
      await check(orgId, out.first, out.second);
    }
    for (let n = 1; n <= purgeN; n++) {
      const orgId = `used-purge-${n}`;
      await s.owners.readOwnerMarks({ orgId });
      const out = await stepAt(r, 'owners.beginOrganizationPurge', n,
        () => s.owners.beginOrganizationPurge({ orgId }), () => s.owners.registerOrganization({ orgId, label: `L-${orgId}` }));
      expect(out.reachedHold).toBe(true);
      await check(orgId, out.second, out.first);
    }
    // A never-used id: the purge finds no row (refused, nothing written) or comes after the registration.
    for (let n = 1; n <= regN; n++) {
      const orgId = `new-reg-${n}`;
      const out = await stepAt(r, 'owners.registerOrganization', n,
        () => s.owners.registerOrganization({ orgId, label: 'L' }), () => s.owners.beginOrganizationPurge({ orgId }));
      expect(value(out.first).kind).toBe('registered');
      const row = (await s.owners.readOrganization({ orgId }))!;
      if (out.second.status === 'rejected') {
        expect(out.second.reason).toBeInstanceOf(OrganizationNotFoundError);
        expect(row.status).toBe('active');
      } else expect(row.status).toBe('purging');
      expect(row.registeredAt).toBeDefined();
      expect(await countRows(s, 'mark_intents', { org_id: orgId })).toBe(0);
    }
    await s.close();
  });

  it('two registrations of one id at once, stepped at every statement: one row, one "registered", one "already registered"', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    const regN = await statementsOf(r, 'owners.registerOrganization', () => s.owners.registerOrganization({ orgId: 'scratch', label: 'x' }));
    for (const used of [false, true]) {
      for (let n = 1; n <= regN; n++) {
        const orgId = `twice-${used ? 'used' : 'new'}-${n}`;
        if (used) await s.owners.readOwnerMarks({ orgId });
        const out = await stepAt(r, 'owners.registerOrganization', n,
          () => s.owners.registerOrganization({ orgId, label: 'A' }), () => s.owners.registerOrganization({ orgId, label: 'B' }));
        const kinds = [value(out.first).kind, value(out.second).kind].sort();
        expect(kinds).toEqual(['already-registered', 'registered']);
        const winner = value(out.first).kind === 'registered' ? 'A' : 'B';
        expect(await countRows(s, 'organizations', { org_id: orgId })).toBe(1);
        expect((await s.owners.readOrganization({ orgId }))?.label).toBe(winner);
      }
    }
    await s.close();
  });
});
