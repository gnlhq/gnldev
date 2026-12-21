// "tombstone" (§7, §8), THE TOMBSTONE CHECK (§7d, PL31, PL65h) and THE TOMBSTONE'S READ (§9g.4 (6),
// `readRunTombstone`), on every store, seeded through the store's own writes (a 0.18 plain row through the fixture,
// as only the upgrade writes one).
import { createHash } from 'node:crypto';
import { expect } from 'vitest';
import { countRows, eachLeg, seedPlainTombstone } from './fixture.js';
import { TEST_KEY } from '../harness.js';
import { openRecorded } from '../recorder.js';
import { keyIdOf } from '../../../src/store/keys.js';
import { displayMillis } from '../../../src/store/time.js';
import { handleOf, orgView, personView, rootView } from '../../../src/store/views.js';
import { StoreViewRefusedError } from '../../../src/store/errors.js';
import type { Store } from '../../../src/store/port.js';

const ROTATED_KEY = 'rotated-key-abcdefghijklmnopqrstuvwxyz-0123';
const rows = (s: Store, orgId: string) => countRows(s, 'run_tombstones', { org_id: orgId });

/** A statement's parameters with every byte value (a Buffer, a BSON Binary) as its hex, the rest as it is. */
function bytesAsHex(v: unknown): unknown {
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return Buffer.from(v).toString('hex');
  if (v && typeof v === 'object') {
    const o = v as { _bsontype?: string; buffer?: Uint8Array };
    if (o._bsontype === 'Binary' && o.buffer) return Buffer.from(o.buffer).toString('hex');
    if (Array.isArray(v)) return v.map(bytesAsHex);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, bytesAsHex(x)]));
  }
  return v;
}

eachLeg('run tombstones', (leg, it) => {
  it('a tombstone written twice for one id keeps one row (swept, then swept again, then erased)', async () => {
    const s = await (await leg.fresh()).open();
    expect(await s.owners.writeTombstone({ orgId: 'o', runId: 'r-1', kind: 'swept' })).toBe('inserted');
    expect(await s.owners.writeTombstone({ orgId: 'o', runId: 'r-1', kind: 'swept' })).toBe('updated');
    expect(await rows(s, 'o')).toBe(1);
    expect(await s.owners.writeTombstone({ orgId: 'o', runId: 'r-1', kind: 'erased' })).toBe('updated');
    expect(await rows(s, 'o')).toBe(1);
    expect((await s.owners.checkTombstone({ orgId: 'o', id: 'r-1' })).own?.kind).toBe('erased');
    // A swept write never lowers an erased row (the fence answers first, as today).
    expect(await s.owners.writeTombstone({ orgId: 'o', runId: 'r-1', kind: 'swept' })).toBe('kept');
    expect((await s.owners.checkTombstone({ orgId: 'o', id: 'r-1' })).own?.kind).toBe('erased');
    expect(await rows(s, 'o')).toBe(1);
    await s.close();
  });

  it('a new tombstone carries THE KEY\'s digest: hmac-sha256 under the current key id, never the id or its plain hash', async () => {
    const s = await (await leg.fresh()).open();
    await s.owners.writeTombstone({ orgId: 'o', runId: 'order-maria@acme.example', kind: 'erased' });
    const hit = (await s.owners.checkTombstone({ orgId: 'o', id: 'order-maria@acme.example' })).own!;
    expect(hit).toMatchObject({ orgId: 'o', kind: 'erased', digestAlg: 'hmac-sha256', keyId: s.keys.currentKeyId });
    const plain = createHash('sha256').update('order-maria@acme.example').digest();
    expect(await countRows(s, 'run_tombstones', { org_id: 'o', run_digest: plain })).toBe(0);
    expect(await countRows(s, 'run_tombstones', { org_id: 'o', run_digest: s.keys.digest('run', 'o', 'order-maria@acme.example').digest })).toBe(1);
    await s.close();
  });

  it('THE TOMBSTONE CHECK finds a plain (0.18) and a keyed tombstone of an id, none for another id or another organization', async () => {
    const s = await (await leg.fresh()).open();
    await seedPlainTombstone(s, 'o', 'old-run');
    await s.owners.writeTombstone({ orgId: 'o', runId: 'new-run', kind: 'swept' });
    const plain = await s.owners.checkTombstone({ orgId: 'o', id: 'old-run' });
    expect(plain.own).toMatchObject({ kind: 'swept', digestAlg: 'sha256', keyId: null });
    expect(plain.root).toBeUndefined();
    expect((await s.owners.checkTombstone({ orgId: 'o', id: 'new-run' })).own).toMatchObject({ kind: 'swept', digestAlg: 'hmac-sha256' });
    expect(await s.owners.checkTombstone({ orgId: 'o', id: 'other-run' })).toEqual({});
    expect(await s.owners.checkTombstone({ orgId: 'o', id: 'old-run ' })).toEqual({}); // byte for byte: a trailing space is another id
    expect(await s.owners.checkTombstone({ orgId: 'p', id: 'new-run' })).toEqual({});
    expect(await s.owners.checkTombstone({ orgId: '', id: 'new-run' })).toEqual({});
    // A write over the 0.18 row rewrites it in place: still one row, its plain digest never rehashed.
    expect(await s.owners.writeTombstone({ orgId: 'o', runId: 'old-run', kind: 'erased' })).toBe('updated');
    expect(await rows(s, 'o')).toBe(2);
    expect((await s.owners.checkTombstone({ orgId: 'o', id: 'old-run' })).own).toMatchObject({ kind: 'erased', digestAlg: 'sha256' });
    await s.close();
  });

  it('THE TOMBSTONE CHECK with adopted_root false: no root-scope read (the statement recorder) and no root hit', async () => {
    const t = await leg.fresh();
    const r = await openRecorded(t);
    const s = r.store;
    // The organization's row exists (first use), never adopted; the root scope holds a tombstone of the same id.
    await s.owners.readOwnerMarks({ orgId: 'o' });
    await s.owners.writeTombstone({ orgId: '', runId: 'shared-id', kind: 'erased' });
    await s.owners.writeTombstone({ orgId: 'o', runId: 'own-id', kind: 'swept' });
    for (const id of ['shared-id', 'own-id']) {
      const m = r.mark();
      const out = await s.owners.checkTombstone({ orgId: 'o', id });
      expect(out.root).toBeUndefined();
      if (id === 'shared-id') expect(out.own).toBeUndefined(); else expect(out.own?.kind).toBe('swept');
      const reads = r.since('owners.checkTombstone', m).filter((x) => x.tables.includes('run_tombstones'));
      expect(reads).toHaveLength(1);
      const own = [createHash('sha256').update(id).digest(), ...s.keys.digestsUnderEveryKey('run', 'o', id).map((d) => d.digest)].map((b) => b.toString('hex'));
      const rootDigests = s.keys.digestsUnderEveryKey('run', '', id).map((d) => d.digest.toString('hex'));
      const read = reads[0]!;
      const hexes = JSON.stringify(bytesAsHex(read.params));
      for (const h of own) expect(hexes).toContain(h);
      for (const h of rootDigests) expect(hexes).not.toContain(h);
      if (s.kind === 'mongodb') expect(hexes).not.toContain('$or');
      else {
        expect(read.params).toHaveLength(1 + own.length);
        expect(read.params).not.toContain('');
      }
    }
    await s.close();
  });

  it('after a key rotation: the row under the earlier key is still found, and a new write updates it (one row)', async () => {
    const t = await leg.fresh();
    const s1 = await t.open();
    await s1.owners.writeTombstone({ orgId: 'o', runId: 'r', kind: 'swept' });
    const first = s1.keys.currentKeyId;
    if (!leg.memory) await s1.close();
    const s2 = leg.memory ? undefined : await t.open({ hmacKey: ROTATED_KEY, previousHmacKeys: [TEST_KEY] });
    if (s2) {
      expect(s2.keys.currentKeyId).toBe(keyIdOf(Buffer.from(ROTATED_KEY)));
      expect((await s2.owners.checkTombstone({ orgId: 'o', id: 'r' })).own?.keyId).toBe(first);
      expect(await s2.owners.writeTombstone({ orgId: 'o', runId: 'r', kind: 'erased' })).toBe('updated');
      expect(await rows(s2, 'o')).toBe(1);
      await s2.close();
    } else await s1.close();
  });

  it('THE TOMBSTONE\'S READ: a swept row reads as today\'s RunTombstone; an erased row reads nothing (one row per id, B46)', async () => {
    const s = await (await leg.fresh()).open();
    const work = createHash('sha256').update('work-key-1').digest();
    await s.owners.writeTombstone({ orgId: 'o', runId: 'r', kind: 'swept', workKeyHash: work, workScope: 'org', ttlMs: 60_000 });
    const hit = (await s.owners.checkTombstone({ orgId: 'o', id: 'r' })).own!;
    expect(displayMillis(hit.expiresAt!) - displayMillis(hit.at)).toBeGreaterThanOrEqual(59_990);
    expect(displayMillis(hit.expiresAt!) - displayMillis(hit.at)).toBeLessThanOrEqual(60_500);
    const tomb = await s.owners.readRunTombstone({ orgId: 'o', runId: 'r' });
    expect(tomb).toEqual({ at: displayMillis(hit.at), workKeyHash: work.toString('hex').slice(0, 16), workScope: 'org' });
    // Swept, run again, then erased: the one row is erased, so the read returns nothing (today it returned the old tombstone).
    await s.owners.writeTombstone({ orgId: 'o', runId: 'r', kind: 'erased' });
    expect(await s.owners.readRunTombstone({ orgId: 'o', runId: 'r' })).toBeUndefined();
    // A swept row with no work fields reads with them ABSENT; an id with no row reads nothing.
    await s.owners.writeTombstone({ orgId: 'o', runId: 'plain-swept', kind: 'swept' });
    expect(Object.keys((await s.owners.readRunTombstone({ orgId: 'o', runId: 'plain-swept' }))!)).toEqual(['at']);
    expect(await s.owners.readRunTombstone({ orgId: 'o', runId: 'never' })).toBeUndefined();
    // A carried 0.18 swept row reads too.
    await seedPlainTombstone(s, 'o', 'carried');
    expect((await s.owners.readRunTombstone({ orgId: 'o', runId: 'carried' }))?.at).toEqual(expect.any(Number));
    await s.close();
  });

  it('the organization comes from the bound port: a view decides it, a different orgId beside it is refused, a person\'s view cannot decide', async () => {
    const s = await (await leg.fresh()).open();
    const o = orgView(handleOf(s, 'runs'), 'o');
    expect(await s.owners.writeTombstone({ via: o, runId: 'v-1', kind: 'swept' })).toBe('inserted');
    expect((await s.owners.checkTombstone({ orgId: 'o', id: 'v-1' })).own).toBeDefined();
    expect(await s.owners.checkTombstone({ via: rootView(handleOf(s, 'runs')), id: 'v-1' })).toEqual({});
    await expect(s.owners.writeTombstone({ via: o, orgId: 'p', runId: 'v-2', kind: 'swept' })).rejects.toBeInstanceOf(StoreViewRefusedError);
    expect(await countRows(s, 'run_tombstones', { org_id: 'p' })).toBe(0);
    await expect(s.owners.checkTombstone({ via: personView(o, 'maria'), id: 'v-1' })).rejects.toThrow("@gnldev/durable: checkTombstone was handed an end user's VIEW — decisions read the raw journal");
    await s.close();
  });
});
