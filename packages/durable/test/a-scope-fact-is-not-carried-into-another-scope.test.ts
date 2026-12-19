// A scope's `thread:records:v1` mark says "every thread HERE has its owner record or mark", so the gate
// may read a thread with neither as new. It is a statement about the data written under that scope,
// and nothing else. `adoptIntoOrg` moves the root's data into an organization, and it used to move the
// root's mark with it as if it were data (it is an ordinary key, not a `__` platform key):
//
//  AR-1 the root (empty, marked by its first contact) gave its mark to an organization holding a thread
//       written before owner records existed (a named run, no record). The thread then read as new, and
//       a stranger was admitted to it and recorded as its owner — the control without adoption refuses.
//       The mirror case is the same rule: an organization marked by its first contact receives the
//       root's unrecorded threads, and its own mark now speaks for data that was not written under it.
//  AR-2 both scopes marked: the root's mark landed on the key the organization's mark holds — a raw
//       UNIQUE / 23505 error on Sqlite and Postgres (nothing moved), a silent overwrite in memory.
//  J3   after AR-1 the organization looked upgraded: `thread-records` did not report it pending.
//
// The rule now: a scope fact never leaves its scope, and the scope that receives data keeps its own
// fact only when the scope that gave the data held it too (two scopes whose every thread has a record
// still have that property together; one that did not, does not). Every store, the same answers.
// Stores: InMemory, Sqlite; with GNL_PG_URL also a real Postgres, a fresh database per store.
import { describe, it, expect } from 'vitest';
import {
  InMemoryStorage, toJournal, withOrg, admitThreadRun, threadOwnerOf,
  ThreadOwnerMismatchError, type Storage,
} from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { user } from '../src/run-identity.js';
import { registerOrganizationOnStore } from '../src/index.js';
import { freshPostgresDatabase } from './real-backends.js';

const PG_URL = process.env.GNL_PG_URL;

const STORES: Array<[string, () => Promise<Storage>]> = [
  ['InMemory', async () => new InMemoryStorage()],
  ['Sqlite', async () => new SqliteStorage(':memory:')],
];
if (PG_URL) {
  STORES.push(['Postgres (real)', async () => new PostgresStorage({ connectionString: await freshPostgresDatabase(PG_URL) })]);
}

// PL135 (B3, kararlar-ek.md IN4): `thread:records:v1` is GONE — a `threads` row is the owner record and the seen mark, so
// "every thread here has one" needs no mark and nothing writes or moves one. The mark assertions of this file
// (the root's mark, the organization's mark, that they differ) are the removed record's: dropped by IN4. What the marks
// were FOR stays and is asserted on the rows: after the adoption every thread keeps its owner, a stranger is refused
// on the older thread, and a scope's data does not make another scope's thread read as new.
/** An older thread: ayse's run on `T` — now its `runs` and `threads` rows, born by the store's admission. */
async function olderThread(j: any): Promise<void> {
  await admitRun(j, 'old1', 'T', 'ayse');
}

/** A run on a thread, admitted the way production does (the store's admission claims the thread's owner). */
async function admitRun(j: any, runId: string, threadId: string, who: string): Promise<void> {
  const s = await scopeOf(j, 'a-scope-fact');
  await s.store.admission.admit({ ...s.at, runId, caller: user(who), kind: 'agent', startedBy: 'direct', threadId } as never);
}

async function strangerOn(scope: any, threadId: string): Promise<string> {
  try {
    await admitThreadRun(scope, undefined, threadId, user('mallory'));
    return 'ADMITTED';
  } catch (e) {
    if (e instanceof ThreadOwnerMismatchError) return 'refused';
    throw e;
  }
}

for (const [name, make] of STORES) {
  describe(`a scope fact stays with its scope through adoption — ${name}`, () => {
    it('AR-1: the root\'s mark does not make an organization\'s older thread new', async () => {
      const s = await make();
      const root = toJournal(s.runs) as any;
      await registerOrganizationOnStore(root, 'acme');
      const acme = withOrg(root, 'acme') as any;
      await olderThread(acme);
      await admitRun(root, 'r-run', 'r-thread', 'u1'); // the root's first contact (no mark since IN4: its thread's row)
      expect(await threadOwnerOf(root, undefined, 'r-thread')).toEqual({ exists: true, owner: 'u1' });

      await s.adoptIntoOrg!('acme', { allowInFlight: true });

      expect(await strangerOn(acme, 'T')).toBe('refused');
      expect(await threadOwnerOf(acme, undefined, 'T')).toEqual({ exists: true, owner: 'ayse' });
      await s.close?.();
    });

    it('the mirror case: an organization\'s own mark is dropped when the root gives it threads it did not record', async () => {
      const s = await make();
      const root = toJournal(s.runs) as any;
      await registerOrganizationOnStore(root, 'acme');
      const acme = withOrg(root, 'acme') as any;
      await olderThread(root);
      await threadOwnerOf(acme, undefined, 'never-used'); // a read in the empty organization (marks nothing since IN4)
      expect(await threadOwnerOf(acme, undefined, 'T'), 'the organization does not hold T yet').toEqual({ exists: false });

      const dry = await s.adoptIntoOrg!('acme', { allowInFlight: true, dryRun: true });
      expect(await threadOwnerOf(acme, undefined, 'T'), 'a dry run changes nothing').toEqual({ exists: false });
      const done = await s.adoptIntoOrg!('acme', { allowInFlight: true });
      expect(done.moved, 'the dry run reports what the adoption moves').toEqual(dry.moved);

      expect(await strangerOn(acme, 'T')).toBe('refused');
      expect(await threadOwnerOf(acme, undefined, 'T')).toEqual({ exists: true, owner: 'ayse' });
      await s.close?.();
    });

    it('AR-2: both scopes marked — adoption succeeds, the organization stays marked, every thread keeps its owner', async () => {
      const s = await make();
      const root = toJournal(s.runs) as any;
      await registerOrganizationOnStore(root, 'acme');
      await admitRun(root, 'r-run', 'r-thread', 'u1');
      const acme = withOrg(root, 'acme') as any;
      await admitRun(acme, 'a-run', 'a-thread', 'u2');
      expect(await threadOwnerOf(acme, undefined, 'a-thread')).toEqual({ exists: true, owner: 'u2' });
      expect(await threadOwnerOf(root, undefined, 'r-thread')).toEqual({ exists: true, owner: 'u1' });

      await s.adoptIntoOrg!('acme', { allowInFlight: true });

      expect(await threadOwnerOf(acme, undefined, 'r-thread')).toEqual({ exists: true, owner: 'u1' });
      expect(await threadOwnerOf(acme, undefined, 'a-thread')).toEqual({ exists: true, owner: 'u2' });
      expect(await strangerOn(acme, 'r-thread')).toBe('refused');
      await s.close?.();
    });

    it('J3: after adoption the organization does not look upgraded without being so (its older thread keeps its owner)', async () => {
      const s = await make();
      const root = toJournal(s.runs) as any;
      await registerOrganizationOnStore(root, 'acme');
      const acme = withOrg(root, 'acme') as any;
      await olderThread(acme);
      await admitRun(root, 'r-run', 'r-thread', 'u1');
      await s.adoptIntoOrg!('acme', { allowInFlight: true });

      // A thread's row IS its record and its mark, so there is no scope that "looks upgraded" without being so (J3's trap).
      expect(await threadOwnerOf(acme, undefined, 'T')).toEqual({ exists: true, owner: 'ayse' });
      expect(await strangerOn(acme, 'T')).toBe('refused');
      await s.close?.();
    });
  });
}
