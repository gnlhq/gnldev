// "erase a person" and "purge an organization" WHOLE on the new store (plan A13; design §7, §7d, §9g.4 (9)): only the
// rules today's 0.18 code does not have (the owner's decision of 29 Nov 2026): the receipt and its find, the anonymised
// audit lines, the dump with no trace of the person, every run's `erased` tombstone and no rebirth (BL2), another
// owner's job ended by the run batch (Q8), the never-seen person's receipt (K7), the purge's dump by `org_id` with its
// kept rows, the refusal of an unknown organization (E7), and THE KEY's boot check.
import { expect } from 'vitest';
import { OrganizationNotFoundError, StoreKeyUnknownError } from '../../../src/store/errors.js';
import { engineOf } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import type { MongoEngine } from '../../../src/store/mongo-engine.js';
import { user } from '../../../src/contract/identity.js';
import { tombOf } from '../cancel/fixture.js';
import { TEST_KEY } from '../harness.js';
import { setAdoptedRoot, rowOf } from '../admission/fixture.js';
import { O, countRows, dumpHits, eachLeg, openErasure, runOf, seedPerson } from './fixture.js';

const ANN = 'zed7ann';
const BOB = 'zed7bob';

eachLeg('erasure: erase a person, purge an organization', (leg, it) => {
  it('a person erased whole: the dump holds no trace of her, the other person is untouched, her runs are fenced, the receipt is found', async () => {
    const t = await leg.fresh();
    const { store: s } = await openErasure(t);
    await seedPerson(s, O, ANN);
    await seedPerson(s, O, BOB);
    const before = await dumpHits(s, BOB);
    const r = await s.erasure.eraseSubject({ orgId: O, subjectId: ANN, erasedBy: 'operator' });
    // THE DUMP: no row of any table holds her id (every run, thread and record id carried it).
    expect(await dumpHits(s, ANN)).toEqual({});
    // Bob's rows are all still there (his audit line naming his own runs included).
    expect(await dumpHits(s, BOB)).toEqual(before);
    // Every run the erasure removed has its `erased` tombstone, and its id is not born again (BL2).
    for (const id of [`${ANN}-run1`, `${ANN}-run1.child`, `${ANN}-run2`]) expect(await tombOf(s, O, id)).toBe('erased');
    await expect(runOf(s, O, `${ANN}-run2`, BOB)).rejects.toThrow();
    // The report: today's fields kept; the counts are the rows the dump shows gone.
    expect(r).toMatchObject({ memoryThreads: 1, workingMemory: 1, unreachedThreads: [], byEraser: {}, workRecords: 1 });
    expect(r.keptCrossRunCalls).toBeUndefined();
    expect(r.counts).toMatchObject({ runs: 3, threads: 1, messages: 1, person_records: 1, ext_records: 1, counters: 1, vectors: 1, working_memory: 1, jobs: 1, triggers: 1, audit_log: 3 });
    expect(r.journalRows).toBeGreaterThan(10);
    // The developer's counter (`user`) and an unlabelled record are not hers: kept.
    expect(await countRows(s, 'counters', { org_id: O, namespace: 'user' })).toBe(2);
    expect(await countRows(s, 'counters', { org_id: O, namespace: 'suggstats' })).toBe(1);
    expect(await countRows(s, 'ext_records', { org_id: O, record_key: 'unlabelled' })).toBe(1);
    // Her three audit lines stay, anonymised: found by her digest, with no reason or detail.
    const lines = await s.system.listAudit({ orgId: O, limit: 50 });
    const hers = lines.items.filter((x) => JSON.stringify(x).includes('hmac:'));
    expect(hers.length).toBe(3);
    // `gnl erasures find`: the receipt by her id, under the current key, naming who asked; never her id.
    const found = await s.erasure.findErasures({ orgId: O, subjectId: ANN });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ orgId: O, erasureId: r.erasureId, erasedBy: 'operator', keyKnown: true });
    expect(JSON.stringify(found)).not.toContain(ANN);
    expect(await s.erasure.findErasures({ orgId: O, subjectId: BOB })).toEqual([]);
    // Erased again (a second request): a new life gets a new receipt; the first stays.
    await s.erasure.eraseSubject({ orgId: O, subjectId: ANN });
    expect(await s.erasure.findErasures({ orgId: O, subjectId: ANN })).toHaveLength(2);
    await s.close();
  }, 120_000);

  it('K7: a never-seen person leaves only the receipt', async () => {
    const t = await leg.fresh();
    const { store: s } = await openErasure(t);
    const r = await s.erasure.eraseSubject({ orgId: O, subjectId: 'nobody' });
    expect(await countRows(s, 'subjects', { org_id: O })).toBe(0);
    expect(await countRows(s, 'erasures', { org_id: O })).toBe(1);
    expect((await s.erasure.findErasures({ orgId: O, subjectId: 'nobody' }))[0]?.erasureId).toBe(r.erasureId);
    await s.close();
  }, 60_000);

  it('Q8: a staff job on her run is ended `cancelled` (run_erased) by the run batch; her own job is deleted', async () => {
    const t = await leg.fresh();
    const { store: s } = await openErasure(t);
    await runOf(s, O, `${ANN}-r`, ANN, `${ANN}-t`);
    await s.queue.enqueueJob({ orgId: O, ownerKind: 'staff', jobId: 'staff-job', kind: 'mail', payload: {}, runId: `${ANN}-r` });
    await s.erasure.eraseSubject({ orgId: O, subjectId: ANN });
    // Read through the dialect: MySQL/MariaDB hold these text columns as bytes (a raw driver row has Buffers).
    const status = await rowOf(s, 'jobs', { org_id: O, job_id: 'staff-job' }, { status: 'text', last_error: 'text' });
    expect(status).toMatchObject({ status: 'cancelled', last_error: 'run_erased' });
    expect(await countRows(s, 'runs', { org_id: O, run_id: `${ANN}-r` })).toBe(0);
    await s.close();
  }, 60_000);

  it('a held run of hers (a job\'s) does not stop the erasure (purgeRun would refuse it, D2)', async () => {
    const t = await leg.fresh();
    const { store: s } = await openErasure(t);
    await s.queue.enqueueJob({ orgId: O, ownerKey: ANN, ownerKind: 'user', jobId: 'j', kind: 'mail', payload: {} });
    const taken = await s.queue.takeJob({ owner: 'w1', leaseMs: 30_000 });
    expect(taken.job?.runId).toBeDefined();
    await s.erasure.eraseSubject({ orgId: O, subjectId: ANN });
    expect(await countRows(s, 'runs', { org_id: O })).toBe(0);
    expect(await countRows(s, 'run_holds', { org_id: O })).toBe(0);
    expect(await dumpHits(s, ANN)).toEqual({});
    await s.close();
  }, 60_000);

  it('an organization purged whole: nothing of it is left by `org_id` but the kept rows; another organization is untouched', async () => {
    const t = await leg.fresh();
    const { store: s } = await openErasure(t);
    await s.owners.registerOrganization({ orgId: O, label: 'Acme' });
    await seedPerson(s, O, ANN);
    await seedPerson(s, 'org-other', ANN);
    const other = await dumpHits(s, 'org-other');
    await expect(s.erasure.purgeOrganization({ orgId: 'no-such-org' })).rejects.toBeInstanceOf(OrganizationNotFoundError);
    const r = await s.erasure.purgeOrganization({ orgId: O });
    expect(r.purged).toBe(true);
    const org = await s.owners.readOrganization({ orgId: O });
    expect(org).toMatchObject({ status: 'purged' });
    expect(org?.label).toBeUndefined();
    expect(org?.registeredAt).toBeUndefined();
    // By `org_id`, only `organizations` (purged) and the anonymised audit lines are left.
    const hits = await dumpHits(s, O);
    expect(Object.keys(hits).sort()).toEqual(['audit_log', 'organizations']);
    const e = engineOf(s);
    const lines: Array<Record<string, unknown>> = e.family === 'sql'
      ? (await (e as SqlEngine).query(`SELECT * FROM ${(e as SqlEngine).dialect.table('audit_log')} WHERE org_id = $1`, [O])).rows
      : await (e as MongoEngine).coll('audit_log').find({ org_id: O }).toArray();
    expect(lines).toHaveLength(3);
    expect(JSON.stringify(lines, (_k, x) => (typeof x === 'bigint' ? String(x) : x))).not.toContain(ANN);
    // The other organization (same person id) is whole.
    expect(await dumpHits(s, 'org-other')).toEqual(other);
    // A second purge does nothing. (A run born in a purged organization without registering is the org-purge cells' own.)
    expect((await s.erasure.purgeOrganization({ orgId: O })).purged).toBe(false);
    // 0.18 behaviour kept: the id can be registered again, and the organization starts EMPTY (nothing of the old tenancy).
    expect((await s.owners.registerOrganization({ orgId: O })).kind).toBe('registered');
    expect(await s.owners.readOrganization({ orgId: O })).toMatchObject({ status: 'active' });
    expect(Object.keys(await dumpHits(s, O)).sort(), 'the re-registered organization started with rows of the old tenancy').toEqual(['audit_log', 'organizations']);
    await s.close();
  }, 120_000);

  it('the purge refuses, writing nothing, an eraser that cannot erase an organization (today\'s rule)', async () => {
    const t = await leg.fresh();
    const { store: s } = await openErasure(t);
    await s.owners.registerOrganization({ orgId: O });
    await expect(s.erasure.purgeOrganization({ orgId: O, erasers: [{ name: 'x', erase: async () => 0 }] })).rejects.toThrow(/eraseOrganization/);
    expect((await s.owners.readOrganization({ orgId: O }))?.status).toBe('active');
    await s.close();
  }, 60_000);

  it('AD5 (BL17\'s read): in an organization whose `adopted_root` is true, `gnl erasures find` reaches the root\'s receipt and the root\'s erased run id is refused at admission; an organization that never adopted does not', async () => {
    const t = await leg.fresh();
    const { store: s } = await openErasure(t);
    await runOf(s, '', `${ANN}-root-run`, ANN);
    await s.erasure.eraseSubject({ orgId: '', subjectId: ANN });
    for (const o of ['adopter', 'plain']) await s.owners.registerOrganization({ orgId: o });
    await setAdoptedRoot(s, 'adopter');
    expect(await s.erasure.findErasures({ orgId: 'plain', subjectId: ANN })).toEqual([]);
    const found = await s.erasure.findErasures({ orgId: 'adopter', subjectId: ANN });
    expect(found.map((r) => r.orgId)).toEqual(['']);
    // THE TOMBSTONE CHECK's root hit at a birth (A2's check, A3's read).
    await expect(runOf(s, 'adopter', `${ANN}-root-run`, BOB)).rejects.toThrow();
    await runOf(s, 'plain', `${ANN}-root-run`, BOB);
    await s.close();
  }, 60_000);

  it('THE KEY\'s boot check: a tombstone or a receipt under a key id this process does not know refuses the boot; given the key again, it opens', async () => {
    const t = await leg.fresh();
    if (leg.memory) return;
    const other = 'another-key-0123456789abcdef-012345';
    // The claim key is the first opener's (TEST_KEY); the digests below are made under `other`, then `other` is dropped.
    await (await t.open({ packages: ['queue'] })).close();
    const s1 = await t.open({ hmacKey: other, previousHmacKeys: [TEST_KEY], packages: ['queue'] });
    await s1.erasure.eraseSubject({ orgId: O, subjectId: ANN });
    await runOf(s1, O, 'r', ANN);
    await s1.cancel.purgeRun({ orgId: O, runId: 'r', allowUnfinished: true });
    await s1.close();
    const err = await t.open({ packages: ['queue'] }).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(StoreKeyUnknownError);
    expect((err as StoreKeyUnknownError).rows.map((r) => r.table).sort()).toEqual(['erasures', 'run_tombstones']);
    const s2 = await t.open({ packages: ['queue'], previousHmacKeys: [other] });
    expect(await s2.erasure.unknownKeyIds()).toEqual([]);
    expect(await s2.erasure.findErasures({ orgId: O, subjectId: ANN })).toHaveLength(1);
    await s2.close();
  }, 60_000);
});
