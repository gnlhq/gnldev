// THE CONTRACT'S NAMES and THE GUARANTEE LIST (A1): fixed and listed in one module; every type and error name on
// the list is declared by the package's code; the symbol's name is on the list; no guarantee names a removed key
// method; every bundled store gives every guarantee, on every store.
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEGS, legIt } from './harness.js';
import {
  CONTRACT_ERROR_NAMES, CONTRACT_NAME_LIST, CONTRACT_TYPE_NAMES, GUARANTEE_API_NAMES, STORE_GUARANTEES, STORE_LINK_SYMBOL_NAME,
} from '../../src/store/contract-names.js';
import { missingStoreGuarantees } from '../../src/store/guarantees.js';
import { CounterDeltaNotFiniteError, CounterKeyReservedError } from '../../src/store/errors.js';
import { JOURNAL_GUARANTEES } from '../../src/journal.js';
import { bindEngine, type Engine, type Store } from '../../src/store/port.js';
import { sqliteDialect } from '../../src/store/sql-dialect/sqlite.js';

const SRC = fileURLToPath(new URL('../../src', import.meta.url));
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? sources(p) : p.endsWith('.ts') ? [p] : [];
  });
}
const ALL_SOURCE = sources(SRC).map((p) => readFileSync(p, 'utf8')).join('\n');
const declared = (name: string) => new RegExp(`\\bexport (?:declare )?(?:interface|type|class|const|function) ${name}\\b`).test(ALL_SOURCE);

describe('the contract\'s names', () => {
  it('the link\'s symbol name is fixed and on the list', () => {
    expect(STORE_LINK_SYMBOL_NAME).toBe('@gnldev/durable.storeLink');
    expect(CONTRACT_NAME_LIST.symbol).toBe(STORE_LINK_SYMBOL_NAME);
  });
  it('every type name on the list is declared by the package\'s code, and none twice on the list', () => {
    expect(new Set(CONTRACT_TYPE_NAMES).size).toBe(CONTRACT_TYPE_NAMES.length);
    const missing = CONTRACT_TYPE_NAMES.filter((n) => !declared(n));
    expect(missing).toEqual([]);
    // K2–K6 kept, K7–K12 kept as the handles' and the store's types, K1 kept.
    for (const k of ['Journal', 'JournalEntry', 'JournalEntryKind', 'RunOrder', 'RunStatus', 'RunSummary', 'RunJournal', 'WorkStore', 'MemoryStore', 'CacheStore', 'MetaStore', 'Storage']) {
      expect(CONTRACT_TYPE_NAMES).toContain(k);
    }
  });
  it('the two counter errors are fixed, listed, and declared with those names', () => {
    expect(CONTRACT_ERROR_NAMES).toEqual({ engineFamilyCounterKey: 'CounterKeyReservedError', nonFiniteDelta: 'CounterDeltaNotFiniteError' });
    expect(new CounterKeyReservedError('run-1:x', 'run').name).toBe(CONTRACT_ERROR_NAMES.engineFamilyCounterKey);
    expect(new CounterDeltaNotFiniteError('k', 'f', Number.NaN).name).toBe(CONTRACT_ERROR_NAMES.nonFiniteDelta);
    for (const n of Object.values(CONTRACT_ERROR_NAMES)) expect(declared(n)).toBe(true);
  });
  it('the guarantee API keeps its names, and the guarantee list names no removed key method', () => {
    expect(GUARANTEE_API_NAMES).toEqual(['missingGuarantees', 'JOURNAL_GUARANTEES', 'JournalGuarantee', 'assertJournalGuarantees']);
    for (const n of GUARANTEE_API_NAMES) expect(declared(n)).toBe(true);
    const removedKeyMethods = ['get', 'put', 'putIfAbsent', 'putIfMatch', 'applyBatch', 'listKeys', 'deletePrefix', 'getMany', 'readRange'];
    for (const g of STORE_GUARANTEES) expect(removedKeyMethods).not.toContain(g);
    // CHANGELOG: `JOURNAL_GUARANTEES` names the new contract's guarantees — it is the same list, and names no removed key method.
    expect([...JOURNAL_GUARANTEES]).toEqual([...STORE_GUARANTEES]);
    for (const g of JOURNAL_GUARANTEES) expect(removedKeyMethods).not.toContain(g);
    expect(CONTRACT_TYPE_NAMES).toContain('StoreGuarantee');
  });
});

describe('each guarantee is checked by the port\'s code', () => {
  const engine = (dialect: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ({ family: 'sql', dialect: { ...sqliteDialect, ...dialect }, transaction: async () => undefined, ...extra }) as unknown as Engine;
  const storeOn = (e: Engine) => bindEngine({} as Store, e);
  it('a connection that lacks what a guarantee needs is reported missing that guarantee, and only it', () => {
    expect(missingStoreGuarantees(storeOn(engine({})))).toEqual([]);
    expect(missingStoreGuarantees(storeOn(engine({ firstWins: undefined })))).toEqual(['atomicClaim']);
    expect(missingStoreGuarantees(storeOn(engine({ lockSuffix: undefined })))).toEqual(['compareAndSet']);
    expect(missingStoreGuarantees(storeOn(engine({ storeNow: '' })))).toEqual(['storeClock']);
    expect(missingStoreGuarantees(storeOn(engine({}, { transaction: undefined })))).toEqual(['atomicBatch']);
  });
});

for (const leg of LEGS) {
  describe(`the guarantees on ${leg.name}`, () => {
    legIt(leg, 'a bundled store gives every guarantee: missingStoreGuarantees answers []', async () => {
      const s = await (await leg.fresh()).open();
      try { expect(missingStoreGuarantees(s)).toEqual([]); } finally { await s.close(); }
    });
  });
}
