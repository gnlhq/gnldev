// The shared value rules (A1): the text and id gate counted in code points (191 unless a table says otherwise),
// every key kept and compared byte for byte (no case fold, no trailing-space pad, no locale); money exact per
// engine; digests as raw bytes; MongoDB's typed numbers (never a plain double into a validated field).
import { describe, expect, it } from 'vitest';
import { LEGS, legIt } from './harness.js';
import { engineOf } from '../../src/store/port.js';
import { ID_LIMIT, codePoints, digestBytes, gateId, money, moneyToNano, sameDigest, MONEY_MAX_NANO } from '../../src/store/values.js';
import { StoreValueError } from '../../src/store/errors.js';
import { mongoBytes, mongoLong, mongoMoney, readMongoBytes, readMongoMoney } from '../../src/store/mongo-engine.js';
import { STORE_NOW } from '../../src/store/time.js';
import { firstWinsInsert, mongoFirstWins } from '../../src/store/sql-helpers.js';

/** The R0b conformance cases: each pair is two different keys on every store. */
const DISTINCT = [
  ['k-I', 'k-İ', 'k-i', 'k-ı'], // Turkish dotted and dotless i, both cases
  ['k-case', 'k-Case'],
  ['k-space', 'k-space '], // a trailing space is a different key (no PAD SPACE collation)
  ['k-👩‍💻', 'k-👩', 'k-💻'], // a ZWJ sequence and its parts
];

describe('the text and id gate', () => {
  it('counts code points: a 4-byte emoji is one, a ZWJ sequence is as many as it has; 191 passes, 192 is refused', () => {
    expect(codePoints('👩‍💻')).toBe(3);
    expect(gateId('id', '😀'.repeat(ID_LIMIT))).toHaveLength(ID_LIMIT * 2); // 191 characters, 382 UTF-16 units: passes
    expect(() => gateId('id', 'a'.repeat(ID_LIMIT + 1))).toThrow(/192 characters; the limit is 191/);
    expect(() => gateId('id', '😀'.repeat(ID_LIMIT + 1))).toThrow(StoreValueError);
    expect(gateId('fact_key', 'a'.repeat(255), 255)).toHaveLength(255);
  });
  it('refuses U+0000, a lone surrogate and a non-string, on every store alike', () => {
    expect(() => gateId('id', 'a\u0000b')).toThrow(/U\+0000/);
    expect(() => gateId('id', 'a\ud800')).toThrow(/surrogate/);
    expect(() => gateId('id', '\udc00a')).toThrow(/surrogate/);
    expect(() => gateId('id', 7)).toThrow(/string/);
  });
});

describe('money and digests, as values', () => {
  it('money is decimal text or nano-dollars, exact to nine decimals; a number is refused', () => {
    expect(money('m', '12.5')).toBe('12.500000000');
    expect(money('m', '-0.000000001')).toBe('-0.000000001');
    expect(money('m', 1n)).toBe('0.000000001');
    expect(moneyToNano(money('m', '9223372036.854775807'))).toBe(MONEY_MAX_NANO);
    expect(() => money('m', '9223372036.854775808')).toThrow(/outside/);
    expect(() => money('m', '1.0000000001')).toThrow(/9 fraction digits/);
    expect(() => money('m', 0.1 as unknown as string)).toThrow(/never a number/);
  });
  it('a digest is raw bytes from lower-case hex, compared byte for byte', () => {
    const a = digestBytes('d', 'ab'.repeat(32), 32);
    expect(a).toHaveLength(32);
    expect(() => digestBytes('d', 'AB'.repeat(32))).toThrow(/lower-case hex/);
    expect(() => digestBytes('d', 'ab', 32)).toThrow(/1 bytes/);
    expect(sameDigest(a, Buffer.from(a))).toBe(true);
    const b = Buffer.from(a); b[31] = 0xac;
    expect(sameDigest(a, b)).toBe(false);
  });
});

for (const leg of LEGS) {
  describe(`values on ${leg.name}`, () => {
    legIt(leg, 'keys that differ by case, a trailing space, a dotted i or a ZWJ are different rows, read back exactly', async () => {
      const s = await (await leg.fresh()).open();
      for (const group of DISTINCT) {
        for (const k of group) expect(await s.schema.insertFactFirstWins(k, { value: k }), k).toBe('inserted');
        for (const k of group) expect((await s.schema.readFact(k))?.value, k).toBe(k);
      }
      const longest = `${'😀'.repeat(254)}x`; // 255 characters, 1017 UTF-8 bytes: fact_key's own limit
      expect(await s.schema.insertFactFirstWins(longest, { value: 'long' })).toBe('inserted');
      expect((await s.schema.readFact(longest))?.key).toBe(longest);
      await expect(s.schema.insertFactFirstWins(`${longest}y`, { value: 'x' })).rejects.toThrow(/256 characters; the limit is 255/);
      await expect(s.schema.insertFactFirstWins('a\u0000b', { value: 'x' })).rejects.toThrow(/U\+0000/);
      await s.close();
    });

    legIt(leg, 'money round-trips exactly in the engine\'s type (NUMERIC / DECIMAL / Decimal128 / nano-dollars)', async () => {
      const s = await (await leg.fresh()).open();
      const e = engineOf(s);
      const amounts = ['9223372036.854775807', '-0.000000001', '12.500000000', '0.100000000'].map((m) => money('m', m));
      for (const [i, m] of amounts.entries()) {
        if (e.family === 'sql') {
          const d = e.dialect;
          await e.query(`INSERT INTO ${d.table('org_settings')} (org_id, budget_usd_limit) VALUES ($1, $2)`, [`o${i}`, d.bindMoney(m)]);
          const find = (x: typeof m) => e.query(`SELECT budget_usd_limit FROM ${d.table('org_settings')} WHERE org_id = $1 AND budget_usd_limit = ${d.moneyBind('$2')}`, [`o${i}`, d.bindMoney(x)]);
          expect(d.readMoney((await find(m)).rows[0]?.budget_usd_limit), m).toBe(m);
          // One nano-dollar off is another amount (a compare through a double would match it).
          expect((await find(money('m', moneyToNano(m) - 1n))).rowCount, m).toBe(0);
        } else {
          await e.coll('org_settings').insertOne({ org_id: `o${i}`, budget_usd_limit: mongoMoney(m) });
          const doc = await e.coll('org_settings').findOne({ org_id: `o${i}`, budget_usd_limit: mongoMoney(m) });
          expect(readMongoMoney(doc?.budget_usd_limit), m).toBe(m);
          expect(await e.coll('org_settings').findOne({ org_id: `o${i}`, budget_usd_limit: mongoMoney(money('m', moneyToNano(m) - 1n)) })).toBeNull();
        }
      }
      await s.close();
    });

    legIt(leg, 'a digest is stored as raw bytes and found byte for byte (a last byte 0x00 against 0x20 is another digest)', async () => {
      const s = await (await leg.fresh()).open();
      const e = engineOf(s);
      const base = Buffer.alloc(32, 0x41);
      const zero = Buffer.from(base); zero[31] = 0x00;
      const space = Buffer.from(base); space[31] = 0x20;
      for (const dg of [zero, space]) {
        const row = { kind: 'swept', digest_alg: 'hmac-sha256', key_id: null, at: STORE_NOW, expires_at: null, work_scope: null, work_key_hash: null };
        if (e.family === 'sql') {
          const won = await e.transaction((tx) => firstWinsInsert(tx, { table: 'run_tombstones', key: { org_id: 'o', run_digest: e.dialect.bindBytes(dg) }, values: row }));
          expect(won).toBe('inserted');
        } else {
          const won = await e.transaction((tx) => mongoFirstWins(tx, { table: 'run_tombstones', key: { org_id: 'o', run_digest: mongoBytes(dg) }, values: row }));
          expect(won).toBe('inserted');
        }
      }
      for (const dg of [zero, space]) {
        let got: Buffer[];
        if (e.family === 'sql') {
          const d = e.dialect;
          const r = await e.query(`SELECT run_digest FROM ${d.table('run_tombstones')} WHERE org_id = $1 AND run_digest = $2`, ['o', d.bindBytes(dg)]);
          got = r.rows.map((x) => d.readBytes(x.run_digest)!);
        } else {
          got = (await e.coll('run_tombstones').find({ org_id: 'o', run_digest: mongoBytes(dg) }).toArray()).map((x: { run_digest: unknown }) => readMongoBytes(x.run_digest)!);
        }
        expect(got).toHaveLength(1);
        expect(sameDigest(got[0]!, dg)).toBe(true);
      }
      await s.close();
    });

    legIt(leg, 'TYPED NUMBERS: a plain double into a validated whole-number field is refused by the validator; a Long is kept', async () => {
      const s = await (await leg.fresh()).open();
      const e = engineOf(s);
      if (e.family !== 'mongo') throw new Error('unreachable');
      const facts = e.coll('store_facts');
      // 2^40 is a whole number, but the driver writes a JavaScript number that does not fit 32 bits as a double.
      await expect(facts.insertOne({ fact_key: 'n:double', value: null, value_number: 2 ** 40, updated_at: new Date() })).rejects.toThrow(/validation/i);
      await expect(facts.insertOne({ fact_key: 'n:frac', value: null, value_number: 1.5, updated_at: new Date() })).rejects.toThrow(/validation/i);
      await facts.insertOne({ fact_key: 'n:long', value: null, value_number: mongoLong('value_number', 2 ** 40), updated_at: new Date() });
      expect((await s.schema.readFact('n:long'))?.valueNumber).toBe(2 ** 40);
      expect(() => mongoLong('value_number', 1.5)).toThrow(/whole number/);
      await s.close();
    }, leg.name === 'mongodb' ? false : 'MongoDB\'s validator (a SQL column has its type)');
  });
}
