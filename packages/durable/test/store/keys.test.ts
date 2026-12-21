// THE KEY and `store_facts` (A1): openStore refuses a key shorter than 32 bytes before it connects; without
// a configured key the store generates one, keeps it across reopen and warns at every start; key ids name a
// key without revealing it; the claim key's source is recorded once (`claim_key_id`) and never follows a
// rotation; a process without the recorded key is refused.
import { describe, expect, it, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LEGS, legIt, TEST_KEY } from './harness.js';
import { openStore } from '../../src/store/open.js';
import { GENERATED_KEY_WARNING, keyIdOf } from '../../src/store/keys.js';
import { StoreKeyMissingError, StoreKeyTooShortError } from '../../src/store/errors.js';

const OPERATOR_KEY = 'operator-key-ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const ROTATED_KEY = 'rotated-key-abcdefghijklmnopqrstuvwxyz-01';

describe('a short key', () => {
  const saved = process.env.GNL_HMAC_KEY;
  afterEach(() => { if (saved === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = saved; });

  it('is refused before the store is opened: no database file is made', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gnl-key-'));
    try {
      const path = join(dir, 'store.db');
      const err = await openStore({ kind: 'sqlite', path, hmacKey: 'x'.repeat(31) }).catch((e) => e);
      expect(err).toBeInstanceOf(StoreKeyTooShortError);
      expect((err as StoreKeyTooShortError).bytes).toBe(31);
      expect(existsSync(path)).toBe(false);
      // 32 bytes counted as bytes: 16 two-byte characters are enough, 31 ASCII characters are not.
      const s = await openStore({ kind: 'sqlite', path: ':memory:', hmacKey: 'é'.repeat(16), warn: () => undefined });
      await s.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('from GNL_HMAC_KEY is refused naming the variable; a long one is the store\'s key', async () => {
    process.env.GNL_HMAC_KEY = 'short';
    await expect(openStore({ kind: 'sqlite', path: ':memory:' })).rejects.toThrow(/GNL_HMAC_KEY is 5 bytes/);
    process.env.GNL_HMAC_KEY = OPERATOR_KEY;
    const s = await openStore({ kind: 'sqlite', path: ':memory:', warn: () => undefined });
    expect(s.keys.currentKeyId).toBe(keyIdOf(Buffer.from(OPERATOR_KEY)));
    expect(s.keys.generated).toBe(false);
    await s.close();
  });

  it('among the previous keys is refused too', async () => {
    await expect(openStore({ kind: 'sqlite', path: ':memory:', hmacKey: OPERATOR_KEY, previousHmacKeys: ['short'] })).rejects.toThrow(/previousHmacKeys\[0\]/);
  });
});

describe('key ids and digests, as values', () => {
  it('a key id is the first 16 hex characters of HMAC(K, "key-id"); a digest keys the organization in', async () => {
    const k = Buffer.from(OPERATOR_KEY);
    expect(keyIdOf(k)).toBe(createHmac('sha256', k).update('key-id').digest('hex').slice(0, 16));
    const s = await openStore({ kind: 'sqlite', path: ':memory:', hmacKey: OPERATOR_KEY, warn: () => undefined });
    const a = s.keys.digest('subject', 'acme', 'maria');
    expect(a.keyId).toBe(keyIdOf(k));
    expect(a.digest.equals(createHmac('sha256', k).update('subject\u0000acme\u0000maria').digest())).toBe(true);
    expect(s.keys.digest('subject', 'other', 'maria').digest.equals(a.digest)).toBe(false);
    expect(s.keys.digest('run', 'acme', 'maria').digest.equals(a.digest)).toBe(false);
    const claimKey = createHmac('sha256', k).update('claim-digest').digest();
    expect(s.keys.claimDigest('d').equals(createHmac('sha256', claimKey).update('d').digest())).toBe(true);
    await s.close();
  });
});

for (const leg of LEGS) {
  describe(`THE KEY on ${leg.name}`, () => {
    legIt(leg, 'a configured key: its id is current, recorded as the claim key\'s source, no key stored', async () => {
      const t = await leg.fresh();
      const s = await t.open({ hmacKey: OPERATOR_KEY });
      const id = keyIdOf(Buffer.from(OPERATOR_KEY));
      expect(s.keys).toMatchObject({ currentKeyId: id, claimKeyId: id, generated: false });
      expect((await s.schema.readFact('claim_key_id'))?.value).toBe(id);
      expect(await s.schema.readFactsWithPrefix('hmac_key')).toEqual([]);
      await s.close();
    });

    legIt(leg, 'no key configured: one is generated, kept across a reopen, and a warning is given at every start', async () => {
      const t = await leg.fresh();
      const warnings: string[] = [];
      const s1 = await t.open({ hmacKey: null, warn: (m) => warnings.push(m) });
      expect(s1.keys.generated).toBe(true);
      const id = s1.keys.currentKeyId;
      expect((await s1.schema.readFact('hmac_key_current'))?.value).toBe(id);
      expect((await s1.schema.readFact(`hmac_key:${id}`))?.value).toMatch(/^[A-Za-z0-9+/]{43}=$/); // 32 bytes, base64
      const digest = s1.keys.claimDigest('d');
      await s1.close();
      const s2 = await t.open({ hmacKey: null, warn: (m) => warnings.push(m) });
      expect(s2.keys.currentKeyId).toBe(id);
      expect(s2.keys.claimDigest('d').equals(digest)).toBe(true);
      await s2.close();
      expect(warnings).toEqual([GENERATED_KEY_WARNING, GENERATED_KEY_WARNING]);

      // The operator configures a key later: it is current, the generated one stays known, the claim key does not move.
      const s3 = await t.open({ hmacKey: OPERATOR_KEY });
      expect(s3.keys.currentKeyId).toBe(keyIdOf(Buffer.from(OPERATOR_KEY)));
      expect(s3.keys.claimKeyId).toBe(id);
      expect(s3.keys.knownKeyIds).toEqual(expect.arrayContaining([id, s3.keys.currentKeyId]));
      expect(s3.keys.claimDigest('d').equals(digest)).toBe(true);
      await s3.close();
    }, leg.memory ? 'an in-memory database ends with its connection: there is no reopen' : false);

    legIt(leg, 'a rotation keeps the claim key; a process without the recorded key is refused, with nothing changed', async () => {
      const t = await leg.fresh();
      const s1 = await t.open({ hmacKey: OPERATOR_KEY });
      const digest = s1.keys.claimDigest('d');
      await s1.close();
      // Rotated with the previous key kept beside it: the new key is current, the claim key is the first one's.
      const s2 = await t.open({ hmacKey: ROTATED_KEY, previousHmacKeys: [OPERATOR_KEY] });
      expect(s2.keys.currentKeyId).toBe(keyIdOf(Buffer.from(ROTATED_KEY)));
      expect(s2.keys.claimKeyId).toBe(keyIdOf(Buffer.from(OPERATOR_KEY)));
      expect(s2.keys.claimDigest('d').equals(digest)).toBe(true);
      expect(s2.keys.digestsUnderEveryKey('subject', 'acme', 'maria').map((x) => x.keyId).sort()).toEqual([keyIdOf(Buffer.from(OPERATOR_KEY)), keyIdOf(Buffer.from(ROTATED_KEY))].sort());
      await s2.close();
      // The previous key dropped from the configuration: refused, naming the missing key id.
      const err = await t.open({ hmacKey: ROTATED_KEY }).catch((e) => e);
      expect(err).toBeInstanceOf(StoreKeyMissingError);
      expect((err as StoreKeyMissingError).keyId).toBe(keyIdOf(Buffer.from(OPERATOR_KEY)));
      const s3 = await t.open({ hmacKey: OPERATOR_KEY });
      expect((await s3.schema.readFact('claim_key_id'))?.value).toBe(keyIdOf(Buffer.from(OPERATOR_KEY)));
      await s3.close();
    }, leg.memory ? 'an in-memory database ends with its connection: there is no reopen' : false);

    legIt(leg, 'two openers of a fresh store without a key converge on one generated key', async () => {
      const t = await leg.fresh();
      const [a, b] = await Promise.all([t.open({ hmacKey: null }), t.open({ hmacKey: null })]);
      expect(a.keys.currentKeyId).toBe(b.keys.currentKeyId);
      expect(a.keys.claimKeyId).toBe(a.keys.currentKeyId);
      expect((await a.schema.readFactsWithPrefix('hmac_key:')).length).toBe(1);
      await a.close();
      await b.close();
    }, leg.memory ? 'an in-memory database is one connection' : false);

    legIt(leg, 'a store whose first key was configured refuses an open with no key (the generated one would be another key)', async () => {
      const t = await leg.fresh();
      await (await t.open({ hmacKey: OPERATOR_KEY })).close();
      await expect(t.open({ hmacKey: null })).rejects.toBeInstanceOf(StoreKeyMissingError);
      // Refused before anything was written: no key was generated.
      const s = await t.open({ hmacKey: OPERATOR_KEY });
      expect(s.keys.claimKeyId).toBe(keyIdOf(Buffer.from(OPERATOR_KEY)));
      expect(await s.schema.readFactsWithPrefix('hmac_key')).toEqual([]);
      await s.close();
    }, leg.memory ? 'an in-memory database ends with its connection: there is no reopen' : false);
  });
}
