// C5 (I:33): a run's lock is the store's `run_holds` row of kind `lock` (design §4.1 `run_holds`, §8 "a hold's id and
// start time"; 0.18's journal record `<runId>:lock`). Direct tests of every moved function (`acquireRunLock`, its
// handle's `renew` and `release`) and of the store operations under them (`takeHold` with its takeover modes,
// `readHold`, `renewHold`, `releaseHold`) on every store: the SQLite legs always; Postgres, MySQL, MariaDB and MongoDB
// when GNL_PG_URL, GNL_MYSQL_URL, GNL_MARIADB_URL, GNL_MONGO_URL name a server (skipped visibly otherwise). Each test
// name carries the engine's name (the MongoDB leg runs `-t mongodb`).
//   - who wins: two acquirers at once, over two connections, exactly one (and two locked runs: one RunBusyError);
//   - expiry and takeover, judged on the store's clock; a renewal moves the expiry only; a lost lock is not renewed;
//   - release: the row is deleted, by its own token only;
//   - a holder that crashes: its row stays, names its process, and is taken over as soon as that process is judged
//     dead (before its life ends); a live holder past its life keeps it;
//   - an organization's lock is its own.
import { afterEach, describe, expect } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stepCountIs } from 'ai';
import { LEGS, legIt, type Leg } from './store/harness.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { toJournal } from '../src/storage.js';
import type { Storage } from '../src/contract/storage.js';
import type { Journal } from '../src/journal.js';
import { withOrg } from '../src/organization.js';
import { scopeOf } from '../src/store-scope.js';
import { StoreValueError } from '../src/store/errors.js';
import { acquireRunLock } from '../src/run-lock.js';
import { runDurable } from '../src/run.js';
import { RunBusyError } from '../src/errors.js';
import { createMockModel, countToolResults, finalTextResult, toolCallResult } from './mock.js';
import { runLockRow } from './fixtures/run-lock-row.js';
import { spawnFixtureEnv } from './fixtures/watchdog.js';

const here = dirname(fileURLToPath(import.meta.url));
const tsxBin = join(here, '..', '..', '..', 'node_modules', '.bin', 'tsx');
const HOLDER = join(here, 'fixtures', 'c5-lock-holder.ts');

const toClose: Storage[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const c of children.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
  for (const s of toClose.splice(0)) await s.close?.().catch(() => undefined);
});

type Opts = { kind: 'sqlite'; path: string } | { kind: 'postgres' | 'mysql' | 'mariadb'; connectionString: string } | { kind: 'mongodb'; connectionString: string; database?: string };

/** The bundled store class over the database `o` names. */
async function openOn(o: Opts): Promise<Storage> {
  let s: Storage;
  switch (o.kind) {
    case 'sqlite': s = new SqliteStorage(o.path); break;
    case 'postgres': s = new PostgresStorage({ connectionString: o.connectionString }); break;
    case 'mysql':
    case 'mariadb': s = new MysqlStorage({ connectionString: o.connectionString }); break;
    case 'mongodb': s = new MongoStorage({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) }); break;
  }
  toClose.push(s);
  await s.init?.();
  return s;
}

/** A fresh database of the leg and two connections to it (one in memory, where a database is its connection). */
async function twoOn(leg: Leg): Promise<{ o: Opts; a: Journal; b: Journal }> {
  const o = (await leg.fresh()).options as unknown as Opts;
  const sa = await openOn(o);
  const sb = leg.memory ? sa : await openOn(o);
  return { o, a: toJournal(sa), b: toJournal(sb) };
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const T = 120_000;

/** Another process holding `runId`'s lock (fixtures/c5-lock-holder.ts); resolves with its token once it holds it. */
function holder(o: Opts, runId: string, ttlMs: number): Promise<{ child: ChildProcess; token: string }> {
  const child = spawn(tsxBin, [HOLDER], { env: { ...spawnFixtureEnv(), C5_STORE: JSON.stringify(o), C5_RUN: runId, C5_TTL: String(ttlMs) }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let out = '';
  let err = '';
  child.stdout!.on('data', (d) => { out += d; });
  child.stderr!.on('data', (d) => { err += d; });
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`the holder never took the lock; out=${out} err=${err.slice(-2000)}`)), 60_000);
    const look = () => {
      const m = /ACQUIRED (\S+)/.exec(out);
      if (m) { clearTimeout(t); resolve({ child, token: m[1]! }); return; }
      if (out.includes('REFUSED') || child.exitCode !== null) { clearTimeout(t); reject(new Error(`the holder did not take the lock; out=${out} err=${err.slice(-2000)}`)); return; }
      setTimeout(look, 20);
    };
    look();
  });
}

async function kill(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((r) => child.once('exit', r));
  child.kill('SIGKILL');
  await gone;
}

describe('C5: a run\'s lock is the store\'s', () => {
  for (const leg of LEGS) {
    legIt(leg, 'the store\'s hold operations: insert only, take over exactly the row read, renew and release by token', async () => {
      const { a } = await twoOn(leg);
      const s = await scopeOf(a, 'test');
      const ad = s.store.admission;
      const k = { ...s.at, runId: 'h1', kind: 'lock' as const };
      expect(await ad.takeHold({ ...k, owner: 'A', token: 'tA', ttlMs: 60_000, takeover: 'never' })).toBe('taken');
      expect(await ad.takeHold({ ...k, owner: 'B', token: 'tB', ttlMs: 60_000, takeover: 'never' })).toBe('held');
      const rowA = (await ad.readHold(k))!;
      expect(rowA).toMatchObject({ owner: 'A', token: 'tA' });
      // A takeover of a LIVE row (its life not passed, its holder not judged dead) is refused …
      expect(await ad.takeHold({ ...k, owner: 'B', token: 'tB', ttlMs: 60_000, takeover: { token: 'tA', expiresAt: rowA.expiresAt, holderDead: false } })).toBe('held');
      // … and one of a row that is no longer the one read (a renewal moved its expiry) too, even with its holder dead.
      expect(await ad.renewHold({ ...k, token: 'tA', ttlMs: 90_000 })).toBe(true);
      expect(await ad.takeHold({ ...k, owner: 'B', token: 'tB', ttlMs: 60_000, takeover: { token: 'tA', expiresAt: rowA.expiresAt, holderDead: true } })).toBe('held');
      const renewed = (await ad.readHold(k))!;
      expect(renewed.token).toBe('tA');
      expect(renewed.acquiredAt).toEqual(rowA.acquiredAt); // a renewal moves the expiry only
      // The row as read, its holder judged dead: taken over, with a new token, owner and start time.
      expect(await ad.takeHold({ ...k, owner: 'B', token: 'tB', ttlMs: 60_000, takeover: { token: 'tA', expiresAt: renewed.expiresAt, holderDead: true } })).toBe('taken-over');
      expect(await ad.readHold(k)).toMatchObject({ owner: 'B', token: 'tB' });
      expect(await ad.renewHold({ ...k, token: 'tA', ttlMs: 1_000 })).toBe(false);
      expect(await ad.releaseHold({ ...k, token: 'tA' })).toBe(false);
      expect(await ad.readHold(k)).toMatchObject({ owner: 'B', token: 'tB' });
      expect(await ad.releaseHold({ ...k, token: 'tB' })).toBe(true);
      expect(await ad.readHold(k)).toBeUndefined();
      // A takeover of a row that is not there takes nothing (the caller inserts again).
      expect(await ad.takeHold({ ...k, owner: 'C', token: 'tC', ttlMs: 60_000, takeover: { token: 'tB', expiresAt: renewed.expiresAt, holderDead: true } })).toBe('held');
      expect(await ad.readHold(k)).toBeUndefined();
      // An expired row is taken over by the expiry branch on the store's clock.
      expect(await ad.takeHold({ ...k, owner: 'D', token: 'tD', ttlMs: 1, takeover: 'never' })).toBe('taken');
      await pause(30);
      const old = (await ad.readHold(k))!;
      expect(await ad.takeHold({ ...k, owner: 'E', token: 'tE', ttlMs: 60_000, takeover: { token: 'tD', expiresAt: old.expiresAt, holderDead: false } })).toBe('taken-over');
      expect(await ad.readHold(k)).toMatchObject({ owner: 'E', token: 'tE' });
    }, false, T);

    legIt(leg, 'who wins: two acquirers at once over two connections — exactly one, 20 rounds; the loser gets null', async () => {
      const { a, b } = await twoOn(leg);
      for (let round = 0; round < 20; round++) {
        const runId = `race-${round}`;
        const [la, lb] = await Promise.all([acquireRunLock(a, runId, 'A', 60_000), acquireRunLock(b, runId, 'B', 60_000)]);
        const won = [la, lb].filter((x) => x !== null);
        expect(won).toHaveLength(1);
        expect((await runLockRow(a, runId))?.token).toBe(won[0]!.token);
      }
      // A takeover race over an expired row: exactly one again.
      for (let round = 0; round < 10; round++) {
        const runId = `takeover-${round}`;
        const s = await scopeOf(a, 'test');
        expect(await s.store.admission.takeHold({ ...s.at, runId, kind: 'lock', owner: 'old', token: `dead-${round}`, ttlMs: 1 })).toBe('taken');
        await pause(30);
        const [la, lb] = await Promise.all([acquireRunLock(a, runId, 'A', 60_000), acquireRunLock(b, runId, 'B', 60_000)]);
        const won = [la, lb].filter((x) => x !== null);
        expect(won).toHaveLength(1);
        expect((await runLockRow(a, runId))?.token).toBe(won[0]!.token);
      }
    }, false, T);

    legIt(leg, 'who wins: two locked runs of one id at once over two connections — one RunBusyError at the lock, the charge exactly once', async () => {
      const { a, b } = await twoOn(leg);
      let charges = 0;
      const opts = (journal: Journal, owner: string) => ({
        runId: 'locked-run', journal, prompt: 'x', stopWhen: stepCountIs(6), lock: { owner, ttlMs: 60_000 },
        model: createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('charge', 'call-c', { amount: 20 }) : finalTextResult('done'))),
        tools: { charge: { execute: async () => { charges++; await pause(200); return { charged: 20 }; } } },
      });
      const settled = await Promise.allSettled([runDurable(opts(a, 'wa') as any), runDurable(opts(b, 'wb') as any)]);
      const busy = settled.filter((r) => r.status === 'rejected' && (r as PromiseRejectedResult).reason instanceof RunBusyError);
      expect(busy).toHaveLength(1);
      expect(((busy[0] as PromiseRejectedResult).reason as { atLockAcquisition?: boolean }).atLockAcquisition).toBe(true);
      expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(charges).toBe(1);
      expect(await runLockRow(a, 'locked-run')).toBeUndefined(); // the winner released it at its end
    }, false, T);

    legIt(leg, 'expiry and takeover on the store\'s clock; a renewal moves the expiry only; a lost lock is neither renewed nor released', async () => {
      const { a, b } = await twoOn(leg);
      const lockA = await acquireRunLock(a, 'exp', 'A', 400);
      expect(lockA).not.toBeNull();
      const first = (await runLockRow(a, 'exp'))!;
      expect(first).toMatchObject({ owner: 'A', token: lockA!.token });
      expect(await acquireRunLock(b, 'exp', 'B', 60_000)).toBeNull(); // within its life
      expect(await lockA!.renew(600)).toBe(true);
      const renewed = (await runLockRow(a, 'exp'))!;
      expect(renewed.token).toBe(first.token);
      expect(renewed.acquiredMs).toBe(first.acquiredMs);
      expect(renewed.expiresMs).toBeGreaterThanOrEqual(first.expiresMs);
      await lockA!.release();
      // A holder this process can ask is judged by its process (the next cells); a row that names NO process (a
      // store without a liveness, as 0.18 wrote it) is judged by its age on the store's clock: written through the
      // store's own take, it is refused within its life and taken over after it.
      const s = await scopeOf(a, 'test');
      expect(await s.store.admission.takeHold({ ...s.at, runId: 'exp3', kind: 'lock', owner: 'A', token: 'tA3', ttlMs: 300 })).toBe('taken');
      expect(await acquireRunLock(b, 'exp3', 'B', 60_000)).toBeNull();
      await pause(500);
      const lockB = await acquireRunLock(b, 'exp3', 'B', 60_000);
      expect(lockB).not.toBeNull();
      expect(await runLockRow(a, 'exp3')).toMatchObject({ owner: 'B', token: lockB!.token });
      // The superseded holder's token renews and releases nothing.
      expect(await s.store.admission.renewHold({ ...s.at, runId: 'exp3', kind: 'lock', token: 'tA3', ttlMs: 60_000 })).toBe(false);
      expect(await s.store.admission.releaseHold({ ...s.at, runId: 'exp3', kind: 'lock', token: 'tA3' })).toBe(false);
      expect(await runLockRow(a, 'exp3')).toMatchObject({ owner: 'B', token: lockB!.token });
      await lockB!.release();
    }, false, T);

    legIt(leg, 'release deletes the row, by its own token only; the id is taken again at once', async () => {
      const { a, b } = await twoOn(leg);
      const l1 = await acquireRunLock(a, 'rel', 'A', 60_000);
      await l1!.release();
      expect(await runLockRow(a, 'rel')).toBeUndefined();
      const l2 = await acquireRunLock(b, 'rel', 'B', 60_000);
      expect(l2).not.toBeNull();
      await l1!.release(); // a late release of the first acquisition: fenced by its token
      expect(await runLockRow(a, 'rel')).toMatchObject({ owner: 'B', token: l2!.token });
      expect(await l1!.renew(60_000)).toBe(false);
      await l2!.release();
      expect(await runLockRow(a, 'rel')).toBeUndefined();
    }, false, T);

    legIt(leg, 'a holder that crashes leaves its row naming its process; it is taken over once that process is dead, before its life ends', async () => {
      const { o, a } = await twoOn(leg);
      await acquireRunLock(a, 'warm', 'parent', 1_000); // this process's liveness is bound to the store
      const { child, token } = await holder(o, 'crash', 600_000);
      const held = (await runLockRow(a, 'crash'))!;
      expect(held).toMatchObject({ owner: 'child', token });
      expect(typeof held.processId).toBe('string'); // the row names the holding process
      expect(await acquireRunLock(a, 'crash', 'parent', 60_000)).toBeNull(); // a live holder keeps it
      await kill(child); // a crash: no release
      expect((await runLockRow(a, 'crash'))?.token).toBe(token); // what a crashed holder leaves: its row
      const t0 = Date.now();
      let taken = null as Awaited<ReturnType<typeof acquireRunLock>>;
      while (!taken && Date.now() - t0 < 90_000) { taken = await acquireRunLock(a, 'crash', 'parent', 60_000); if (!taken) await pause(250); }
      expect(taken).not.toBeNull();
      expect(Date.now() - t0).toBeLessThan(600_000); // long before the dead holder's life would have ended
      expect(await runLockRow(a, 'crash')).toMatchObject({ owner: 'parent', token: taken!.token });
      await taken!.release();
    }, leg.memory ? 'an in-memory database cannot be shared with another process' : false, 180_000);

    legIt(leg, 'a live holder in another process keeps its lock past its life', async () => {
      const { o, a } = await twoOn(leg);
      await acquireRunLock(a, 'warm', 'parent', 1_000);
      const { child, token } = await holder(o, 'frozen', 300);
      await pause(1_200); // well past its 300 ms life; it never renews
      expect(await acquireRunLock(a, 'frozen', 'parent', 60_000)).toBeNull();
      expect((await runLockRow(a, 'frozen'))?.token).toBe(token);
      await kill(child);
    }, leg.memory ? 'an in-memory database cannot be shared with another process' : false, 120_000);

    legIt(leg, 'an organization\'s lock is its own; a bad life is refused where it is given', async () => {
      const { a } = await twoOn(leg);
      const acme = withOrg(a, 'acme');
      const globex = withOrg(a, 'globex');
      const la = await acquireRunLock(acme, 'r1', 'A', 60_000);
      expect(la).not.toBeNull();
      expect(await acquireRunLock(acme, 'r1', 'A2', 60_000)).toBeNull();
      const lg = await acquireRunLock(globex, 'r1', 'G', 60_000);
      const lr = await acquireRunLock(a, 'r1', 'R', 60_000);
      expect(lg).not.toBeNull();
      expect(lr).not.toBeNull();
      expect(await runLockRow(acme, 'r1')).toMatchObject({ owner: 'A' });
      expect(await runLockRow(globex, 'r1')).toMatchObject({ owner: 'G' });
      expect(await runLockRow(a, 'r1')).toMatchObject({ owner: 'R' });
      for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) await expect(acquireRunLock(a, 'r2', 'X', bad)).rejects.toBeInstanceOf(StoreValueError);
      const frac = await acquireRunLock(a, 'r2', 'X', 1500.2); // a fraction is rounded up, not refused
      expect(frac).not.toBeNull();
      await Promise.all([la!.release(), lg!.release(), lr!.release(), frac!.release()]);
    }, false, T);
  }
});
