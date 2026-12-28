// The raw-row readers of support-r3.ts, fed the shapes the drivers return, so MySQL/MariaDB and MongoDB readers are checked without a server.
// mysql2 returns every VARBINARY / BLOB value as a Buffer (MySQL and MariaDB store ids, kinds and texts that way) and a fixed BINARY(32)
// as a Buffer too; only the declared type tells a digest from a text. A reader that hexes both made `tombstoneMismatches` compare
// "7377657074" with "swept". The shapes below are recorded from the committed 0.18 MySQL fixture's table layout and the 0.19 DDL.
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { mysqlRow, tombstoneMismatches } from './support-r3.js';

const digest = (id: string) => createHash('sha256').update(id, 'utf8').digest();
/** A `run_tombstones` row as mysql2 returns it: text columns are Buffers, `run_digest` (BINARY(32)) is a Buffer too. */
const mysqlTomb = (id: string, at = 1794225606886) => ({
  org_id: Buffer.from(''), run_digest: digest(id), digest_alg: Buffer.from('sha256'), kind: Buffer.from('swept'), at: new Date(at),
});
const BINARY = new Set(['run_digest']);
const swept = (id: string, at = 1794225606886) => ({ [`${id}:swept`]: JSON.stringify({ at }) });

describe('K-7a R5: the MySQL row reader reads text as text and a declared BINARY(n) as hex', () => {
  it('a text column is its text, a BINARY column is hex, a bigint is a number', () => {
    const r = mysqlRow({ ...mysqlTomb('F'), n: 5n }, BINARY);
    expect(r.kind).toBe('swept');
    expect(r.digest_alg).toBe('sha256');
    expect(r.org_id).toBe('');
    expect(r.run_digest).toBe(digest('F').toString('hex'));
    expect(r.n).toBe(5);
  });
  it('the same bytes are text in a column declared VARBINARY and hex in one declared BINARY: the type decides, not the content', () => {
    const bytes = Buffer.from('swept');
    expect(mysqlRow({ c: bytes }, new Set())['c']).toBe('swept');
    expect(mysqlRow({ c: bytes }, new Set(['c']))['c']).toBe('7377657074');
  });
  it('a text that is not valid UTF-8 throws instead of being guessed', () => {
    expect(() => mysqlRow({ c: Buffer.from([0xff, 0xfe]) }, new Set())).toThrow();
  });
  it('the tombstone check passes on MySQL-shaped rows, and still fails for a missing row, a wrong kind and a wrong time', () => {
    const rows = ['F', 'G'].map((id) => mysqlRow(mysqlTomb(id), BINARY));
    expect(tombstoneMismatches({ ...swept('F'), ...swept('G') }, rows)).toEqual([]);
    expect(tombstoneMismatches({ ...swept('F'), ...swept('G'), ...swept('H') }, rows), 'a really missing row').toEqual(['H:swept: no tombstone row']);
    expect(tombstoneMismatches(swept('F'), [mysqlRow({ ...mysqlTomb('F'), kind: Buffer.from('other') }, BINARY)])).toEqual(['F:swept: kind other']);
    expect(tombstoneMismatches(swept('F', 1), rows.slice(0, 1))).toEqual([`F:swept: at ${new Date(1794225606886).toString()}, 0.18 wrote 1`]);
  });
});

describe('K-7a R5: the committed 0.18 MongoDB fixture keeps every journal value in `v`', () => {
  it('each of its gnl_run_journal documents has a text `v` that parses, and none has `value` (so `dump` reads all of them, skipping none)', async () => {
    const { readFileSync } = await import('node:fs');
    const { FIXTURES_018 } = await import('./support-r3.js');
    let collection = '';
    const docs: Array<Record<string, unknown>> = [];
    for (const line of readFileSync(`${FIXTURES_018}mongo-r3-world.ejson`, 'utf8').split('\n').filter(Boolean)) {
      const j = JSON.parse(line) as Record<string, unknown>;
      if (typeof j.collection === 'string') collection = j.collection; else if (collection === 'gnl_run_journal') docs.push(j);
    }
    expect(docs.length).toBeGreaterThan(100);
    expect(docs.filter((x) => 'value' in x).length).toBe(0);
    expect(docs.filter((x) => typeof x.v !== 'string').map((x) => x._id)).toEqual([]);
    for (const x of docs) expect(() => JSON.parse(x.v as string)).not.toThrow();
  });
});
