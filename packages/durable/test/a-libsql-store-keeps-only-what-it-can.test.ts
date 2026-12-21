// A libSQL store is a local file, run by the Sqlite store on the libSQL driver — and only that.
//
// Two other ways the libSQL driver opens a database are refused where the store is made, each because
// a promise cannot be kept on it (measured, raporlar/2026-10-18-turso-mod3):
// - an embedded replica (`syncUrl`): a write goes to the remote primary and a read comes from the
//   local copy, so a write is not read back until the copy syncs — the conformance kit failed 29 of
//   34 scenarios on it, a claim among them, which means a call could be taken twice;
// - a remote database (`libsql:`, `http(s):`, `ws(s):`): a remote libSQL server has no session a
//   process holds, so whether another process is alive can only be told by a lease it renews — and a
//   live process that stalls past its lease is taken over: its side effect ran twice, 3 of 3.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LibsqlStorage } from '../src/libsql-storage.js';
import { toJournal } from '../src/storage.js';
import { scopeOf } from '../src/store-scope.js';
import { modelRecord, seedModelStep, readStepRecord } from './store-seed.js';

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const file = () => { const d = mkdtempSync(join(tmpdir(), 'gnl-libsql-')); dirs.push(d); return join(d, 'runs.db'); };

describe('a libSQL store keeps only what it can', () => {
  it('a local file opens, and keeps what it is given', async () => {
    const s = new LibsqlStorage(file());
    const j = toJournal(s.runs);
    // The store's own writes (the key-value `put`/`get`/`putIfMatch` are gone, K34): a step is answered and read back.
    const epoch = await seedModelStep(j, 'r1', modelRecord(10, { content: [{ type: 'text', text: 'first' }] }), { end: 'none' });
    expect(await readStepRecord(j, 'r1', 0)).toMatchObject({ content: [{ type: 'text', text: 'first' }] });
    // The first answer stands: a second answer of the same claim (what `putIfMatch` compared and set) does not replace it.
    const sc = await scopeOf(j, 'test');
    await sc.store.steps.answerModelStep({ ...sc.at, runId: 'r1', step: 0, holdId: 'seed-r1-0', attemptEpoch: epoch, claimNo: 1, record: modelRecord(10, { content: [{ type: 'text', text: 'second' }] }) } as never).catch(() => undefined);
    expect(await readStepRecord(j, 'r1', 0)).toMatchObject({ content: [{ type: 'text', text: 'first' }] });
    await s.close();
  });

  it('an embedded replica is refused, naming why', () => {
    expect(() => new LibsqlStorage(file(), { syncUrl: 'http://127.0.0.1:8080' })).toThrow(/embedded replica[\s\S]*read back/);
  });

  it('an auth token is refused with it: it is only for a remote database', () => {
    expect(() => new LibsqlStorage(file(), { authToken: 't' })).toThrow(/remote/);
  });

  for (const url of ['libsql://db.example.com', 'http://127.0.0.1:8080', 'https://db.example.com', 'ws://127.0.0.1:8080', 'wss://db.example.com', 'LIBSQL://DB.EXAMPLE.COM']) {
    it(`a remote database is refused, naming why: ${url}`, () => {
      expect(() => new LibsqlStorage(url)).toThrow(/remote[\s\S]*twice/);
    });
  }

  it('a misspelled option is refused', () => {
    expect(() => new LibsqlStorage(file(), { syncUrll: 'x' } as never)).toThrow(/syncUrll/);
  });

  it('nothing is created on disk for a refused store', () => {
    const f = file();
    expect(() => new LibsqlStorage(f, { syncUrl: 'http://127.0.0.1:8080' })).toThrow();
    expect(existsSync(f)).toBe(false);
  });
});
