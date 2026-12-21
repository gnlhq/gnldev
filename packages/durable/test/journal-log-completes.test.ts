// Invariant: an append to a thread (B5-S3: the store's `messages` rows; 0.18's `appendToJournalLog`) keeps every entry AND completes, whatever
// the entries hold.
//
// The compare-and-set that keeps a second process from erasing an append compared the stored log
// with `serialize(what we read)`. superjson does not hand an `Error` back byte-for-byte (the second
// pass adds `cause: undefined`), so once a message holding an Error was in the log, every compare
// lost, the loop retried forever, and it never yielded: the process froze. Measured before the fix
// (review panel, f9 "B (sqlite)"): `timeout 40 vitest run -t sqlite` exited 124.
//
// The log is now stored as a list of already-serialised parts, so the compare is between strings and
// cannot depend on how a value round-trips; retries are bounded, yield, and end in a named error.
import { describe, it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BasicMemory, InMemoryJournal, InMemoryStorage, toJournal, type Journal,
} from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { freshPostgresDatabase } from './real-backends.js';

const PG_URL = process.env.GNL_PG_URL;

// pg-mem is refused by name: the Postgres cell is the real server's (GNL_PG_URL), a database of its own per journal.
const journals: [string, () => Promise<Journal> | Journal][] = [
  ['InMemoryJournal', () => new InMemoryJournal()],
  ['InMemoryStorage.runs', () => toJournal(new InMemoryStorage().runs)],
  ['SqliteStorage.runs', () => new SqliteStorage(':memory:').runs as unknown as Journal],
  ...(PG_URL ? [['PostgresStorage.runs (real)', async () => toJournal(new PostgresStorage({ connectionString: await freshPostgresDatabase(PG_URL) }).runs)] as [string, () => Promise<Journal>]] : []),
];

class Money { constructor(public amount: number) {} }
/** Values whose serialised form may not survive a second round trip. Each one used to be a hazard. */
const awkward: [string, unknown][] = [
  ['an Error', new Error('boom')],
  ['an Error with a cause', new Error('outer', { cause: new Error('inner') })],
  ['a TypeError with an extra property', Object.assign(new TypeError('bad'), { code: 'E_BAD' })],
  ['an object with an undefined field', { a: undefined, b: 1 }],
  ['a Date', new Date(0)],
  ['a Map and a Set', { m: new Map([['k', 1]]), s: new Set([1, 2]) }],
  ['a BigInt', 10n ** 20n],
  ['NaN, -0 and Infinity', [Number.NaN, -0, Number.POSITIVE_INFINITY]],
  ['a RegExp', /x+/gi],
  ['a class instance', new Money(5)],
];

describe.each(journals)('a journal-log append completes, whatever it holds (%s)', (_name, make) => {
  it.each(awkward)('after a message holding %s, the next appends complete and keep everything', async (_label, value) => {
    const mem = new BasicMemory(await make());
    await mem.append('t', [{ role: 'tool', content: 'x', metadata: { value } }]);
    await mem.append('t', [{ role: 'user', content: 'next' }]);
    await mem.append('t', [{ role: 'user', content: 'and next' }]);
    expect((await mem.getMessages('t')).map((m) => m.content)).toEqual(['x', 'next', 'and next']);
  });

  it('what a message held reads back the way the journal stores it', async () => {
    const mem = new BasicMemory(await make());
    await mem.append('t', [{ role: 'tool', content: 'x', metadata: { at: new Date(5), error: new Error('boom') } }]);
    const [m] = await mem.getMessages('t');
    expect(m.metadata.at).toBeInstanceOf(Date);
    expect(m.metadata.at.getTime()).toBe(5);
    expect(m.metadata.error).toBeInstanceOf(Error);
    expect(m.metadata.error.message).toBe('boom');
  });
  // (A 0.9.0 log under `mem:<thread>:messages` is carried into the store's rows by the upgrade, once; its tests are
  // packages/durable/test/store/upgrade and the from-0.9.0 suite. No runtime read of such a key is left to test here.)
});

describe('two SqliteStorage connections on one file (only the store transaction orders them)', () => {
  it('40 concurrent appends from each side keep all 80, with an Error already in the log', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'gnl-log-')), 'db.sqlite');
    const s1 = new SqliteStorage(file); await s1.init();
    const s2 = new SqliteStorage(file); await s2.init();
    const m1 = new BasicMemory(s1.runs as unknown as Journal);
    const m2 = new BasicMemory(s2.runs as unknown as Journal);
    await m1.append('t', [{ role: 'tool', content: 'e', metadata: { error: new Error('boom') } }]);
    await Promise.all(Array.from({ length: 40 }, (_, i) => [
      m1.append('t', [{ role: 'user', content: `a${i}` }]),
      m2.append('t', [{ role: 'user', content: `b${i}` }]),
    ]).flat());
    expect(await m1.getMessages('t')).toHaveLength(81);
  });
});
