// "append, put, delete an extension record" (§8, §7b; IN7) and RECORDS STORED WHOLE (§9g.4 (5)), on every store:
// `appendLog`'s first-wins insert, a put's `rev`, the conditional put `WHERE rev = :seen` (`gnl pricing set`),
// `listLog`'s newest N returned oldest first, `countLog`, a key range, the labels, and the scope of a bound port.
import { expect } from 'vitest';
import { countRows, eachLeg, tick } from './fixture.js';
import { displayMillis } from '../../../src/store/time.js';
import { handleOf, orgView, personView, rootView } from '../../../src/store/views.js';
import { StoreValueError } from '../../../src/store/errors.js';

// Today's records, each as its writer puts it (pricing, the refusal ledger, a 0.6 working-memory record).
const PRICING = { version: 3, models: { 'model-a': { input: 0.0000025, output: 1e-5 } }, updatedAt: 1764331200000, replace: false };
const IDEM = { at: 1764331200123, runId: 'run-1', code: 'IDEMPOTENCY_CONFLICT', actor: 'svc', detail: { a: [1, 2, null], 'ünï': '🚀' } };
const LEGACY_WM = { content: 'line one\nline "two"', updatedAt: 1, nested: { deep: { deeper: [true, false] } } };

eachLeg('extension records', (leg, it) => {
  it('records stored whole: each read by its key as it was written (pricing, the refusal ledger, legacy-working-memory)', async () => {
    const s = await (await leg.fresh()).open();
    await s.owners.putRecord({ orgId: '', namespace: 'registry:pricing', key: '__pricing__', value: PRICING });
    await s.owners.appendRecord({ orgId: 'o', namespace: 'idem:conflict', key: 'run-1:1764331200123-0-ab12cd34', value: IDEM });
    await s.owners.putRecord({ orgId: 'o', namespace: 'legacy-working-memory', key: 'wm:res:maria', value: LEGACY_WM, subjectId: 'maria' });
    expect((await s.owners.getRecord({ orgId: '', namespace: 'registry:pricing', key: '__pricing__' }))?.value).toEqual(PRICING);
    expect((await s.owners.getRecord({ orgId: 'o', namespace: 'idem:conflict', key: 'run-1:1764331200123-0-ab12cd34' }))?.value).toEqual(IDEM);
    const wm = await s.owners.getRecord({ orgId: 'o', namespace: 'legacy-working-memory', key: 'wm:res:maria' });
    expect(wm).toMatchObject({ value: LEGACY_WM, rev: 1, labels: { subjectId: 'maria' } });
    // A key range on the primary key (the ledger's `<run>:`), in byte order; another run's keys are not in it.
    await s.owners.appendRecord({ orgId: 'o', namespace: 'idem:conflict', key: 'run-10:1-0-x', value: { runId: 'run-10' } });
    await s.owners.appendRecord({ orgId: 'o', namespace: 'idem:conflict', key: 'run-1:1764331200999-1-ef56', value: { ...IDEM, at: 1764331200999 } });
    expect((await s.owners.listRecords({ orgId: 'o', namespace: 'idem:conflict', keyPrefix: 'run-1:' })).map((r) => r.key)).toEqual(['run-1:1764331200123-0-ab12cd34', 'run-1:1764331200999-1-ef56']);
    // Byte order: '0' (0x30) sorts before ':' (0x3a).
    expect((await s.owners.listRecords({ orgId: 'o', namespace: 'idem:conflict' })).map((r) => r.key)).toEqual(['run-10:1-0-x', 'run-1:1764331200123-0-ab12cd34', 'run-1:1764331200999-1-ef56']);
    expect(await s.owners.getRecord({ orgId: 'o', namespace: 'registry:pricing', key: '__pricing__' })).toBeUndefined();
    await expect(s.owners.putRecord({ orgId: 'o', namespace: 'n', key: 'k', value: undefined })).rejects.toBeInstanceOf(StoreValueError);
    await s.close();
  });

  it('appendLog is first-wins: a second append of one key says "existed" and the first value stays', async () => {
    const s = await (await leg.fresh()).open();
    expect(await s.owners.appendRecord({ orgId: 'o', namespace: 'log:audit', key: 'a1', value: { n: 1 } })).toBe('inserted');
    expect(await s.owners.appendRecord({ orgId: 'o', namespace: 'log:audit', key: 'a1', value: { n: 2 } })).toBe('existed');
    expect(await s.owners.getRecord({ orgId: 'o', namespace: 'log:audit', key: 'a1' })).toMatchObject({ value: { n: 1 }, rev: 1 });
    await s.close();
  });

  it('a put writes rev 1, every put adds 1 and keeps created_at; a conditional put with a stale rev writes nothing, a fresh one adds 1', async () => {
    const s = await (await leg.fresh()).open();
    const k = { orgId: '', namespace: 'registry:pricing', key: '__pricing__' };
    expect(await s.owners.putRecord({ ...k, value: { version: 1 } })).toBe(1);
    const first = (await s.owners.getRecord(k))!;
    await tick();
    expect(await s.owners.putRecord({ ...k, value: { version: 2 } })).toBe(2);
    const second = (await s.owners.getRecord(k))!;
    expect(second.createdAt).toEqual(first.createdAt);
    expect(displayMillis(second.updatedAt)).toBeGreaterThanOrEqual(displayMillis(first.updatedAt));
    // Stale: the rev another writer already moved past. Nothing is written.
    expect(await s.owners.putRecordIfRev({ ...k, value: { version: 99 }, seenRev: 1 })).toEqual({ outcome: 'stale' });
    expect(await s.owners.getRecord(k)).toMatchObject({ value: { version: 2 }, rev: 2 });
    // Fresh: adds 1.
    expect(await s.owners.putRecordIfRev({ ...k, value: { version: 3 }, seenRev: 2 })).toEqual({ outcome: 'written', rev: 3 });
    expect(await s.owners.getRecord(k)).toMatchObject({ value: { version: 3 }, rev: 3 });
    // The same rev twice: the second is stale (two `gnl pricing set` a second apart: one is told).
    expect(await s.owners.putRecordIfRev({ ...k, value: { version: 4 }, seenRev: 2 })).toEqual({ outcome: 'stale' });
    // A conditional put of a record that does not exist writes nothing (creating it is the first-wins insert).
    expect(await s.owners.putRecordIfRev({ orgId: '', namespace: 'registry:pricing', key: 'absent', value: 1, seenRev: 1 })).toEqual({ outcome: 'stale' });
    expect(await s.owners.getRecord({ orgId: '', namespace: 'registry:pricing', key: 'absent' })).toBeUndefined();
    await s.close();
  });

  it('a delete is by key; a put keeps a label it does not give', async () => {
    const s = await (await leg.fresh()).open();
    const k = { orgId: 'o', namespace: 'lab:exp', key: 'x' };
    await s.owners.putRecord({ ...k, value: 1, runId: 'run-7', subjectId: 'maria' });
    await s.owners.putRecord({ ...k, value: 2 });
    expect((await s.owners.getRecord(k))?.labels).toEqual({ runId: 'run-7', subjectId: 'maria' });
    await s.owners.putRecord({ ...k, value: 3, threadId: 't-1' });
    expect((await s.owners.getRecord(k))?.labels).toEqual({ runId: 'run-7', subjectId: 'maria', threadId: 't-1' });
    expect(await s.owners.deleteRecord(k)).toBe(true);
    expect(await s.owners.deleteRecord(k)).toBe(false);
    expect(await s.owners.getRecord(k)).toBeUndefined();
    await s.close();
  });

  it('listLog: the newest N, returned oldest first; no limit or a negative one: all; 0: none; countLog counts', async () => {
    const s = await (await leg.fresh()).open();
    const keys = ['m-3', 'm-1', 'm-5', 'm-2', 'm-4'];
    for (const key of keys) { await s.owners.appendRecord({ orgId: 'o', namespace: 'log:x', key, value: { key } }); await tick(); }
    await s.owners.appendRecord({ orgId: 'o', namespace: 'log:y', key: 'other', value: {} });
    const ns = { orgId: 'o', namespace: 'log:x' };
    expect((await s.owners.listLog({ ...ns, limit: 3 })).map((r) => r.key)).toEqual(['m-5', 'm-2', 'm-4']);
    expect((await s.owners.listLog(ns)).map((r) => r.key)).toEqual(keys);
    expect((await s.owners.listLog({ ...ns, limit: -1 })).map((r) => r.key)).toEqual(keys);
    expect(await s.owners.listLog({ ...ns, limit: 0 })).toEqual([]);
    expect((await s.owners.listLog({ ...ns, limit: 2.7 })).map((r) => r.key)).toEqual(['m-2', 'm-4']);
    expect(await s.owners.countLog(ns)).toBe(5);
    expect(await s.owners.countLog({ orgId: 'p', namespace: 'log:x' })).toBe(0);
    await s.close();
  });

  it('the same key in two organizations and in the root never mix; the organization comes from the bound port', async () => {
    const s = await (await leg.fresh()).open();
    const runs = handleOf(s, 'runs');
    const a = orgView(runs, 'a');
    await s.owners.putRecord({ via: a, namespace: 'meta', key: 'k', value: 'a' });
    await s.owners.putRecord({ via: orgView(runs, 'b'), namespace: 'meta', key: 'k', value: 'b' });
    await s.owners.putRecord({ via: rootView(runs), namespace: 'meta', key: 'k', value: 'root' });
    expect((await s.owners.getRecord({ via: a, namespace: 'meta', key: 'k' }))?.value).toBe('a');
    expect((await s.owners.getRecord({ orgId: 'b', namespace: 'meta', key: 'k' }))?.value).toBe('b');
    expect((await s.owners.getRecord({ orgId: '', namespace: 'meta', key: 'k' }))?.value).toBe('root');
    expect(await countRows(s, 'ext_records', { namespace: 'meta' })).toBe(3);
    await expect(s.owners.getRecord({ via: a, orgId: 'b', namespace: 'meta', key: 'k' })).rejects.toThrow(/bound to 'a'/);
    // A person's view reaches no extension record (they are not reached through the person's runs); its write lands in the parent's organization.
    const pv = personView(a, 'maria');
    expect(await s.owners.getRecord({ via: pv, namespace: 'meta', key: 'k' })).toBeUndefined();
    expect(await s.owners.listLog({ via: pv, namespace: 'meta' })).toEqual([]);
    await s.owners.putRecord({ via: pv, namespace: 'meta', key: 'from-person', value: 1 });
    expect(await s.owners.getRecord({ orgId: 'a', namespace: 'meta', key: 'from-person' })).toBeDefined();
    // The raw store needs the organization named.
    await expect(s.owners.getRecord({ namespace: 'meta', key: 'k' })).rejects.toThrow(/orgId is required/);
    await s.close();
  });
});
