// A person's erasure on the store (db16, the deletion slice): the store finds what the journal no longer can — a run
// born on the store has no `:input` in the journal — and the journal's records of what it found go first, the store's
// rows after. Two cells the existing erasure tests do not cover, on every store (the SQLite legs always; Postgres, MySQL,
// MariaDB and MongoDB when GNL_PG_URL, GNL_MYSQL_URL, GNL_MARIADB_URL, GNL_MONGO_URL name a server; each test name
// carries the engine's name, the MongoDB leg runs `-t mongodb`):
//  - INTERRUPTION: an erasure killed between the journal's half and the store's half of her runs' deletion, then of her
//    thread's purge, is finished by the next call, and no personal value of hers is left anywhere;
//  - CONCURRENCY: an erasure racing a call of hers that holds its claims (its body running): nothing of hers survives,
//    and the call, finishing after, writes none of it back.
import { afterEach, describe, expect, vi } from 'vitest';
import { stepCountIs } from 'ai';
import { LEGS, legIt, type Leg } from './store/harness.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { toJournal } from '../src/storage.js';
import type { Storage } from '../src/contract/storage.js';
import type { Journal } from '../src/journal.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { MongoEngine } from '../src/store/mongo-engine.js';
import { runDurable } from '../src/run.js';
import { eraseSubject } from '../src/erase.js';
import { threadStateOnStore, xidRowsOnStore } from './store-side-rows.js';
import { createMockModel, countToolResults, finalTextResult, toolCallResult } from './mock.js';

type Opts = { kind: 'sqlite'; path: string } | { kind: 'postgres' | 'mysql' | 'mariadb'; connectionString: string } | { kind: 'mongodb'; connectionString: string; database?: string };

const toClose: Storage[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of toClose.splice(0)) await s.close?.().catch(() => undefined);
});

async function openOn(leg: Leg): Promise<Storage> {
  const o = (await leg.fresh()).options as unknown as Opts;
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

const T = 180_000;
const PERSON = 'ann';
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
const fakeEmbed = async (texts: string[]): Promise<number[][]> => texts.map((t) => { const v = new Array(16).fill(0); v[t.length % 16] = 1; return v; });

/** One run of hers paying `ref` (a duplicate marker, a cross-channel id and a semantic record of her call on the store). */
function payRun(journal: Journal, runId: string, ref: string, threadId?: string, body?: () => Promise<void>) {
  return runDurable({
    runId, journal, stopWhen: stepCountIs(6), prompt: `pay ${ref}`, resourceId: PERSON, ...(threadId ? { threadId } : {}), memory: false,
    limits: { sideEffectDuplicates: { action: 'suspend', scope: 'thread', semantic: { embed: fakeEmbed, embedModelId: 'erase-cell' } } },
    tools: { pay: { sideEffect: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] }, execute: async () => { await body?.(); return { paid: ref }; } } },
    model: createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('pay', `c-${runId}`, { ref, amount: 42 }) : finalTextResult('paid'))),
  } as never);
}

/** Every row the store holds that names her or holds a value of her call, and the journal's records of her runs. */
async function leftOf(journal: Journal, runIds: readonly string[], threads: readonly string[]): Promise<Record<string, number>> {
  const s = await scopeOf(journal, 'test');
  const e = engineOf(s.store);
  const orgId = s.at.orgId ?? '';
  const out: Record<string, number> = {
    runs: (await s.store.reads.listAllRuns({ ...s.at, resourceId: PERSON })).length,
    threads: (await s.store.memory.listThreads({ ...s.at, resourceId: PERSON })).length,
    xid: await xidRowsOnStore(journal, PERSON),
  };
  for (const t of threads) out[`thread:${t}`] = (await threadStateOnStore(journal, t)).rows;
  for (const r of runIds) {
    out[`calls:${r}`] = (await s.store.toolCalls.listRunCalls({ ...s.at, runId: r })).length;
    out[`journal:${r}`] = (await (journal as Journal & { readRun(id: string): Promise<unknown[]> }).readRun(r)).length;
  }
  // Any side row that still names her, or still carries her call's values (identity, canonical sentence, amounts).
  if (e.family === 'sql') {
    const d = e.dialect;
    const r = await e.query(`SELECT COUNT(*) AS n FROM ${d.table('call_claims')} WHERE org_id = $1 AND (subject_id = $2 OR (scope_kind = 'subject' AND scope_id = $2) OR ${d.id('identity')} IS NOT NULL OR ${d.id('canonical')} IS NOT NULL OR ${d.id('amounts')} IS NOT NULL)`, [orgId, PERSON]);
    out.sideValues = Number(r.rows[0]!.n);
  } else {
    out.sideValues = await (e as MongoEngine).coll('call_claims').countDocuments({ org_id: orgId, $or: [{ subject_id: PERSON }, { scope_kind: 'subject', scope_id: PERSON }, { identity: { $ne: null } }, { canonical: { $ne: null } }, { amounts: { $ne: null } }] });
  }
  return out;
}
const nothing = (left: Record<string, number>) => Object.fromEntries(Object.keys(left).map((k) => [k, 0]));

describe('a person erased on the store', () => {
  for (const leg of LEGS) {
    legIt(leg, 'INTERRUPTION: killed between the journal\'s and the store\'s half of her runs\' deletion, then of her thread\'s purge — the next erasure finishes, nothing of hers left', async () => {
      const storage = await openOn(leg);
      const journal = toJournal(storage);
      await payRun(journal, 'ann-t', 'INV-1', 'ann-thread');
      await payRun(journal, 'ann-solo', 'INV-2');
      const before = await leftOf(journal, ['ann-t', 'ann-solo'], ['ann-thread']);
      // Not vacuous: her runs, her thread, her cross-channel ids, her thread's side rows and her journal records are there.
      expect(before.runs).toBe(2);
      expect(before.threads).toBe(1);
      expect(before.xid).toBe(2);
      expect(before['thread:ann-thread']).toBeGreaterThan(0);
      expect(before['journal:ann-t']).toBeGreaterThan(0);
      expect(before.sideValues).toBeGreaterThan(0);
      const s = await scopeOf(journal, 'test');
      // 1st attempt: killed right after her runs' journal half (their records gone), before their store rows.
      const killRuns = vi.spyOn(s.store.cancel, 'eraseRuns').mockRejectedValueOnce(new Error('killed: runs'));
      await expect(eraseSubject(storage, PERSON)).rejects.toThrow(/killed: runs/);
      expect(killRuns).toHaveBeenCalledTimes(1);
      const mid = await leftOf(journal, ['ann-t', 'ann-solo'], ['ann-thread']);
      // Her runs' deletion is ONE store operation: a kill in it leaves her runs and their records whole, never half-deleted.
      expect(mid, 'a kill in the runs\' deletion leaves everything of hers as it was').toEqual(before);
      expect(mid.runs, 'the store still holds her runs: the next erasure finds them').toBe(2);
      vi.restoreAllMocks();
      // 2nd attempt: killed right after her thread's journal half, before its store rows.
      const killThread = vi.spyOn(s.store.memory, 'purgeThread').mockRejectedValueOnce(new Error('killed: thread purge'));
      await expect(eraseSubject(storage, PERSON)).rejects.toThrow(/killed: thread purge/);
      expect(killThread).toHaveBeenCalledTimes(1);
      expect((await leftOf(journal, [], ['ann-thread']))['thread:ann-thread'], 'the store still holds the thread: the next erasure finds it').toBeGreaterThan(0);
      vi.restoreAllMocks();
      // 3rd attempt: finishes.
      await eraseSubject(storage, PERSON);
      expect(await leftOf(journal, ['ann-t', 'ann-solo'], ['ann-thread'])).toEqual(nothing(before));
      // The erasure's receipt, once: the store's erasure finished.
      expect(await s.store.erasure.findErasures({ ...s.at, subjectId: PERSON })).toHaveLength(1);
    }, false, T);

    legIt(leg, 'CONCURRENCY: an erasure while her call holds its claims (body running) — nothing of hers survives, the call finishing after writes none of it back', async () => {
      const storage = await openOn(leg);
      const journal = toJournal(storage);
      const inBody = gate();
      const finish = gate();
      const run = payRun(journal, 'ann-live', 'INV-9', 'ann-live-thread', async () => { inBody.open(); await finish.p; }).then((v) => v, (e: unknown) => e);
      await inBody.p;
      const during = await leftOf(journal, ['ann-live'], ['ann-live-thread']);
      expect(during.runs).toBe(1);
      expect(during.xid, 'her cross-channel id is claimed in flight').toBe(1);
      expect(during['calls:ann-live']).toBe(1);
      await eraseSubject(storage, PERSON);
      expect(await leftOf(journal, ['ann-live'], ['ann-live-thread'])).toEqual(nothing(during));
      // The call's body ends after the erasure: its success, its side records and its next step meet the fence.
      finish.open();
      await run;
      expect(await leftOf(journal, ['ann-live'], ['ann-live-thread'])).toEqual(nothing(during));
    }, false, T);
  }
});
