// K-7b — the fingerprint the warning compares is today's `strictInput` fingerprint, and it stays stable.
//
// Two things a warning on EVERY run makes newly visible:
//   1. A false warning is now everyone's problem, not only strictInput users'. Two spellings of one request
//      (key order, a field `undefined` vs absent, NFC vs NFD text, -0 vs 0, a fresh copy of the same bytes)
//      must not warn — and they do not refuse under strictInput today (measured, `.impl/t-k7b-fingerprint-measure.log`).
//   2. Changing the formula would make every record already in every journal "different": each replay after
//      the upgrade would warn. The fingerprints below were written by the PUBLISHED 0.9.0 and 0.16.0
//      (packages/upgrade-tests/fixtures) and today's formula reproduces them exactly.
//
// THE RULE PINNED HERE: for every pair of inputs, the default call warns exactly when strictInput refuses —
// computed live on a twin run id — and strictInput's own verdict is still today's (measured column). So a
// separate "warning fingerprint" that disagrees with strictInput's is caught, and so is a strictInput change.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import { InMemoryStorage, toJournal, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { mysqlStores, mongoStores } from './real-backends.js';
import { runDurable } from '../src/run.js';
import { rawInputFingerprint } from '../src/hash.js';
import { createMockModel, finalTextResult } from './mock.js';
import { captureWarnings, type Captured } from './k7b/warnings.js';

const ends: Array<() => Promise<unknown>> = [];
let w: Captured;
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });

const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:')],
];
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    const pg = createRequire(import.meta.url)('pg');
    const name = `k7b_f_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const u = new URL(PG_URL); u.pathname = `/${name}`;
    const s = new PostgresStorage({ connectionString: u.toString() });
    ends.push(async () => { await s.close(); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
    return s;
  }]);
}

// MySQL / MariaDB / MongoDB when GNL_MYSQL_URL / GNL_MARIADB_URL / GNL_MONGO_URL are set (real-backends.ts: a
// database of their own each, dropped when the file ends; the store is closed after its test).
for (const [name, open] of [...mysqlStores(), ...mongoStores()]) {
  STORES.push([`${name} (real)`, async () => { const s = await open(); ends.push(async () => { await (s as { close?: () => Promise<void> }).close?.(); }); return s as unknown as Storage; }]);
}

describe('K-7b: the fingerprint of records earlier releases wrote is reproduced (no false warning after an upgrade)', () => {
  // Values read from the fixtures' `:input.hash` (published releases, fixed inputs).
  it.each([
    ['0.16.0 runs.db r-done', { prompt: 'go r-done' }, 'a9b2ea6cba336292'],
    ['0.16.0 runs.db r-pending', { prompt: 'go r-pending' }, 'd19c9e0d02f868fc'],
    ['0.9.0 evals.db run-e', { prompt: 'What is the capital of France?' }, '43c3d77a908074dd'],
  ])('%s', (_where, input, hash) => {
    expect(rawInputFingerprint(input as never)).toBe(hash);
  });

  it('values JSON cannot hold: today a cycle refuses at the start (TypeError) and BigInt / Map / bytes / Date / URL hash without throwing — unchanged', () => {
    const cyc: Record<string, unknown> = { role: 'user', content: 'x' }; cyc.self = cyc;
    expect(() => rawInputFingerprint({ messages: [cyc] })).toThrow(TypeError);
    for (const v of [1n, new Map([[1, 2]]), new Uint8Array([1, 2]), new Date(0), new URL('https://a/b')]) {
      const a = rawInputFingerprint({ messages: [{ role: 'user', content: 'x', v }] });
      expect(a).toMatch(/^[0-9a-f]{16}$/);
    }
  });
});

const model = () => createMockModel(async () => finalTextResult('ANSWER'));
const file = (bytes: number[]) => [{ role: 'user', content: [{ type: 'text', text: 'see file' }, { type: 'file', data: new Uint8Array(bytes), mediaType: 'application/octet-stream' }] }];

/** [label, first input, second input, strictInput refuses the second TODAY (measured on 2cf7b992)] */
const PAIRS: Array<[string, Record<string, unknown>, Record<string, unknown>, boolean]> = [
  ['key order inside a message', { messages: [{ role: 'user', content: 'hi', providerOptions: { p: { a: 1, b: 2 } } }] }, { messages: [{ providerOptions: { p: { b: 2, a: 1 } }, content: 'hi', role: 'user' }] }, false],
  ['a field undefined vs absent', { messages: [{ role: 'user', content: 'hi', providerOptions: undefined }] }, { messages: [{ role: 'user', content: 'hi' }] }, false],
  ['system undefined vs absent', { prompt: 'hi', system: undefined }, { prompt: 'hi' }, false],
  ['NFC vs NFD text', { prompt: 'café' }, { prompt: 'café' }, false],
  ['-0 vs 0', { messages: [{ role: 'user', content: 'hi', providerOptions: { p: { n: -0 } } }] }, { messages: [{ role: 'user', content: 'hi', providerOptions: { p: { n: 0 } } }] }, false],
  ['a fresh copy of the same bytes', { messages: file([1, 2, 3]) }, { messages: file([1, 2, 3]) }, false],
  ['other bytes', { messages: file([1, 2, 3]) }, { messages: file([9, 9, 9]) }, true],
  ['prompt vs the same text as a message', { prompt: 'hi' }, { messages: [{ role: 'user', content: 'hi' }] }, true],
  ['two messages swapped', { messages: [{ role: 'user', content: 'one' }, { role: 'user', content: 'two' }] }, { messages: [{ role: 'user', content: 'two' }, { role: 'user', content: 'one' }] }, true],
  ['other text', { prompt: 'hi' }, { prompt: 'bye' }, true],
];

describe.each(STORES)('K-7b: the default call warns exactly when strictInput refuses — %s', (_store, make) => {
  for (const [label, first, second, refusedToday] of PAIRS) {
    it(`${label}: strictInput ${refusedToday ? 'refuses' : 'accepts'} (as today), and the default ${refusedToday ? 'warns' : 'does not warn'}`, async () => {
      const s = await make(); const j = toJournal(s.runs);
      const tag = `${label.replace(/\W+/g, '-')}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;
      const strictId = `k7b-strict-${tag}`; const defaultId = `k7b-default-${tag}`;
      await runDurable({ journal: j, model: model(), runId: strictId, strictInput: true, ...first } as never);
      const refused = await runDurable({ journal: j, model: model(), runId: strictId, strictInput: true, ...second } as never).then(() => false, (e: { name?: string }) => {
        if (e?.name !== 'RunInputMismatchError') throw e;
        return true;
      });
      expect(refused, "strictInput's verdict on this pair is today's").toBe(refusedToday);
      w.clear();
      await runDurable({ journal: j, model: model(), runId: defaultId, ...first } as never);
      expect((await runDurable({ journal: j, model: model(), runId: defaultId, ...second } as never)).text).toBe('ANSWER');
      expect(w.about(defaultId).length, `the default warns exactly when strictInput refuses (refused: ${refused}; seen: ${JSON.stringify(w.about(defaultId))})`).toBe(refused ? 1 : 0);
    });
  }
});
