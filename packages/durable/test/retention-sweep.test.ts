// the core-hardening review: journal-based append-log (durable-log) + BasicMemory thread sweeping.
// Continuation of sweepRuns' safety philosophy: a record/thread whose age cannot be measured is NOT DELETED, and is counted in the report.
import { describe, it, expect, vi } from 'vitest';
import {
  InMemoryJournal, BasicMemory, appendLog, listLog, consumeOnce, sweepLog, sweepThreads, sweepRuns,
  createRetentionSweeper, runKeys, stampFormat, appendAuditLine, readAuditPage,
} from '../src/index.js';
import { claimRunOwner, runOwnerOf, user } from '../src/run-identity.js';
import { composerMark } from '../src/run-id-grammar.js';
import { scopeOf } from '../src/store-scope.js';
import { StorePortMissingError } from '../src/store/errors.js';
import { freezeInput } from './store/admission/fixture.js';
import { setInputAt } from './store/endings/fixture.js';
import { setThread } from './store/memory/fixture.js';
import { sweepPlaceOf } from '../src/store/system/rules.js';

const HOUR = 60 * 60 * 1000;

/**
 * Writes a log line of `ns` with an `at` the test names, as the store holds it (an `ext_records` row of the namespace's
 * place, the value `appendLog` writes): `appendLog` stamps the clock, a retention test needs a line of a known age.
 */
async function putLog(journal: object, ns: string, id: string, value: Record<string, unknown>): Promise<void> {
  const s = await scopeOf(journal, 'putLog');
  const part = sweepPlaceOf(ns).parts![0]!;
  expect(await s.store.owners.appendRecord({ ...s.at, namespace: part.namespace, key: id.slice(part.keyPrefix.length), value })).toBe('inserted');
}
/** A line of `ns` read back from the store (its value), or undefined. */
async function logLine(journal: object, ns: string, id: string): Promise<unknown> {
  const s = await scopeOf(journal, 'logLine');
  const part = sweepPlaceOf(ns).parts![0]!;
  return (await s.store.owners.listRecords({ ...s.at, namespace: part.namespace })).find((r: any) => r.key === id.slice(part.keyPrefix.length))?.value;
}
/** A thread's activity moved `ageMs` into the past on the store's clock (a thread's age is its `last_activity_at`). */
async function ageThread(journal: object, threadId: string, ageMs: number): Promise<void> {
  const s = await scopeOf(journal, 'ageThread');
  await setThread(s.store, s.at.orgId ?? '', threadId, { ageMs });
}

describe('sweepLog (durable-log retention)', () => {
  it('deletes only records older than the threshold; listLog returns the remainder correctly; record without ts is kept', async () => {
    const journal = new InMemoryJournal();
    const now = Date.now();

    // Fresh record: via the real API (appendLog stamps `at: Date.now()`).
    const freshId = await appendLog(journal, 'evtlog', { msg: 'fresh' });
    // Stale records: write directly to the journal in durable-log format, to control ts
    // (same schema as what appendLog writes: `${ns}:${id}` → { id, payload, at }).
    await putLog(journal, 'evtlog', 'old-1', { id: 'old-1', payload: { msg: 'stale 1' }, at: now - 3 * HOUR });
    await putLog(journal, 'evtlog', 'old-2', { id: 'old-2', payload: { msg: 'stale 2' }, at: now - 2 * HOUR });
    // record without ts (no at field): age cannot be measured → must be kept.
    await putLog(journal, 'evtlog', 'no-ts', { id: 'no-ts', payload: { msg: 'unstamped' } });
    // NEIGHBORING namespace: sweeping 'evtlog' must NOT TOUCH 'evtlog2' (prefix boundary).
    await putLog(journal, 'evtlog2', 'old-x', { id: 'old-x', payload: 1, at: now - 3 * HOUR });

    const res = await sweepLog(journal, 'evtlog', { olderThanMs: HOUR, now });
    expect(res.scanned).toBe(4); // fresh + old-1 + old-2 + no-ts (neighboring ns not scanned)
    expect(res.deleted).toBe(2);
    expect(res.keptNoTs).toBe(1);

    const remaining = await listLog(journal, 'evtlog');
    expect(remaining.map((i) => i.id).sort()).toEqual([freshId, 'no-ts'].sort());
    // Neighboring namespace intact.
    expect(await logLine(journal, 'evtlog2', 'old-x')).toBeDefined();
  });

  it('when markerFor is given, clears consume markers only for DELETED records', async () => {
    const journal = new InMemoryJournal();
    const now = Date.now();
    await putLog(journal, 'q', 'old', { id: 'old', payload: 'a', at: now - 3 * HOUR });
    await putLog(journal, 'q', 'fresh', { id: 'fresh', payload: 'b', at: now });
    // the consumeOnce marker schema belongs to the CALLER (no fixed schema at journal-level) —
    // here the test uses its own schema (`ack:w1:<id>`) and reports it to sweepLog via markerFor.
    expect(await consumeOnce(journal, 'ack:w1:old')).toBe(true);
    expect(await consumeOnce(journal, 'ack:w1:fresh')).toBe(true);
    // both markers exist before the sweep: "gone" below is the sweep's doing, not an empty read
    expect(await logLine(journal, 'ack', 'w1:old')).toBeDefined();
    expect(await logLine(journal, 'ack', 'w1:fresh')).toBeDefined();

    const res = await sweepLog(journal, 'q', {
      olderThanMs: HOUR, now,
      markerFor: (it) => `ack:w1:${it.id}`,
    });
    expect(res.deleted).toBe(1);
    expect(res.deletedMarkers).toBe(1);
    expect(await logLine(journal, 'ack', 'w1:old')).toBeUndefined(); // the deleted one's marker is gone
    expect(await logLine(journal, 'ack', 'w1:fresh')).toBeDefined(); // the remaining one's marker still stands
  });

  it("prefix-neighboring: an old key is not deleted if it is a prefix of a key that WILL REMAIN (prefix safety on the store's keys)", async () => {
    const journal = new InMemoryJournal();
    const now = Date.now();
    // key 'a' is a prefix of 'a:ext' — deletePrefix('ns:a') would also sweep away the fresh 'ns:a:ext' → must be skipped.
    await putLog(journal, 'ns', 'a', { id: 'a', payload: 1, at: now - 3 * HOUR });
    await putLog(journal, 'ns', 'a:ext', { id: 'a:ext', payload: 2, at: now });

    const res = await sweepLog(journal, 'ns', { olderThanMs: HOUR, now });
    expect(res.deleted).toBe(0);
    expect(await logLine(journal, 'ns', 'a')).toBeDefined();
    expect(await logLine(journal, 'ns', 'a:ext')).toBeDefined();
  });

  // Re-aimed: the journal's key-value port (`listKeys`/`deletePrefix`) is gone (CHANGELOG: "a journal with no store port is
  // refused"). The same promise, a source that cannot sweep is refused clearly and nothing is swept, on what is asked now.
  it('a source that cannot sweep is refused, naming the way out', async () => {
    const handMade = { async get() { return undefined; }, async put() {}, async listKeys() { return []; } } as any;
    await expect(sweepLog(handMade, 'x', { olderThanMs: 1 })).rejects.toThrow(/a sweep was handed a store without/);
    await expect(sweepThreads(handMade, { olderThanMs: 1 })).rejects.toBeInstanceOf(StorePortMissingError);
  });
});

// CHANGELOG: "`sweepThreads` is the store's thread retention: a thread's age is its last activity ... a message's own
// `ts`/`at`/`createdAt` no longer dates it." A thread's age is its row's `last_activity_at`; these tests age that column.
describe('sweepThreads (BasicMemory retention)', () => {
  it('purges only the old thread based on its last activity; the new one remains readable', async () => {
    const journal = new InMemoryJournal();
    const memory = new BasicMemory(journal);
    const now = Date.now();

    await memory.append('old-thread', [
      { role: 'user', content: 'hello', ts: now - 5 * HOUR },
      { role: 'assistant', content: 'hi', ts: now - 4 * HOUR },
    ]);
    await memory.setWorkingMemory('old-thread', 'note to be forgotten');
    await memory.append('new-thread', [{ role: 'user', content: 'fresh', ts: now - 1000 }]);
    await memory.setWorkingMemory('new-thread', 'note to keep');
    await ageThread(journal, 'old-thread', 4 * HOUR);
    expect(await memory.getMessages('old-thread')).toHaveLength(2); // there is something to purge

    const res = await sweepThreads(journal, { olderThanMs: HOUR, now });
    expect(res.scanned).toBe(1); // the store picks the threads idle past the horizon: the old one
    expect(res.purged).toEqual(['old-thread']);
    expect(res.keptNoTs).toBe(0);

    // ALL trace of the old thread is gone (messages + working).
    expect(await memory.getMessages('old-thread')).toEqual([]);
    expect(await memory.getWorkingMemory('old-thread')).toBeUndefined();
    // New thread remains readable.
    expect(await memory.getMessages('new-thread')).toHaveLength(1);
    expect(await memory.getWorkingMemory('new-thread')).toBe('note to keep');
  });

  it('a message lacking ts is dated by when its append was written (its row time); nothing is left undatable (keptNoTs 0)', async () => {
    const journal = new InMemoryJournal();
    const memory = new BasicMemory(journal);
    const now = Date.now();

    await memory.append('unstamped', [{ role: 'user', content: 'no ts' }]); // raw AI SDK message, appended now
    await memory.append('old', [{ role: 'user', content: 'x' }]);
    await ageThread(journal, 'old', 3 * HOUR);

    const young = await sweepThreads(journal, { olderThanMs: HOUR, now });
    expect(young.purged).toEqual(['old']);
    expect(young.keptNoTs).toBe(0); // every thread row has its activity time
    expect(await memory.getMessages('unstamped')).toHaveLength(1); // appended just now: young

    // Two hours on, the unstamped thread is old by its activity time.
    const later = await sweepThreads(journal, { olderThanMs: HOUR, now: now + 2 * HOUR });
    expect(later.purged).toEqual(['unstamped']);
    expect(later.keptNoTs).toBe(0);
    expect(await memory.getMessages('unstamped')).toEqual([]);
  });

  it("a message's own timestamp no longer dates its thread: an import of old history is young by its activity (CHANGELOG)", async () => {
    const journal = new InMemoryJournal();
    const memory = new BasicMemory(journal);
    const now = Date.now();
    await memory.append('imported', [{ role: 'user', content: 'x', ts: now - 3 * HOUR }]);
    await memory.append('continued', [{ role: 'user', content: 'x', ts: now - 3 * HOUR }]);
    await memory.append('continued', [{ role: 'user', content: 'a new turn, no ts' }]);
    const res = await sweepThreads(journal, { olderThanMs: HOUR, now });
    expect(res.purged).toEqual([]); // both were active just now, whatever their messages' own ts say
    expect(await memory.getMessages('imported')).toHaveLength(1);
    expect(await memory.getMessages('continued')).toHaveLength(2);
  });

  it("a threadId that contains ':' is swept whole", async () => {
    const journal = new InMemoryJournal();
    const memory = new BasicMemory(journal);
    const now = Date.now();

    await memory.append('user:42:chat', [{ role: 'user', content: 'x' }]);
    await ageThread(journal, 'user:42:chat', 3 * HOUR);
    expect(await memory.getMessages('user:42:chat')).toHaveLength(1);

    const res = await sweepThreads(journal, { olderThanMs: HOUR, now });
    expect(res.purged).toEqual(['user:42:chat']);
    expect(await memory.getMessages('user:42:chat')).toEqual([]);
  });

  it('an empty thread (no message) is swept by its age too (CHANGELOG: "an empty thread is swept")', async () => {
    const journal = new InMemoryJournal();
    const memory = new BasicMemory(journal);
    const now = Date.now();

    await memory.append('iso-old', [{ role: 'user', content: 'x', createdAt: new Date(now - 3 * HOUR).toISOString() }]);
    await memory.append('date-new', [{ role: 'user', content: 'y', createdAt: new Date(now) }]);
    await ageThread(journal, 'iso-old', 3 * HOUR);

    const res = await sweepThreads(journal, { olderThanMs: HOUR, now });
    expect(res.purged).toEqual(['iso-old']);
    expect(await memory.getMessages('date-new')).toHaveLength(1);
  });
});

// KİMLİK AMAÇLI `:input` — süpürmenin göremediği kayıt sınıfı.
//
// İş akışı / batch / ağ koşumları `<runId>:input`'a bir SAHİP kaydı yazıyor (claimRunOwner).
// O kayıtla koşum `listRuns`'ta görünüyor, ama `readRun` ona hiç entry döndürmüyor (`:input`
// parseJournalKey'e görünmez) → `lastActivity === undefined` → `keptNoTs` → SONSUZA DEK saklanır.
// Yani kişisel veri taşıyan bir kayıt sınıfı tam olarak her retention penceresinin dışındaydı.
describe('sweepRuns — kimlik amaçlı :input', () => {
  /** Hızlı yol (`listStaleRuns`) YAZMA zamanına bakar; buradaki yaş `at` alanında, o yüzden yavaş tarama. */
  const slowScan = (j: InMemoryJournal) => {
    (j as unknown as { listStaleRuns?: unknown }).listStaleRuns = undefined;
    return j;
  };

  it('yaşlı kimlik kaydı süpürülür, genci kalır', async () => {
    // The identity-only runs (workflow / batch / network) are rows of the store, aged by the store's own clock (the `at`
    // a caller names is not a row's time): the old ones are written, a moment passes, the horizon is read, the young one is written.
    const journal = new InMemoryJournal();
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await claimRunOwner(journal, 'wf-eski', user('u-ayse'), { workflow: 'aylik-rapor' });
    await claimRunOwner(journal, 'batch:f-1:F-9', user('u-ayse'), { batch: 'f-1', ...composerMark('batch:f-1:F-9') });
    await claimRunOwner(journal, 'net-eski', user('u-ayse'), { network: 'destek' });
    await sleep(40);
    const horizon = Date.now();
    await sleep(40);
    await claimRunOwner(journal, 'wf-yeni', user('u-ayse'), { workflow: 'aylik-rapor' });

    // `now` and `olderThanMs` name the horizon: a run is stale when it is older than `horizon`.
    // Rows with no ending of their own: taken by their age only on the caller's word.
    const res = await sweepRuns(journal, { olderThanMs: HOUR, now: horizon + HOUR, keepUnfinished: false });
    expect([...res.purged].sort()).toEqual(['batch:f-1:F-9', 'net-eski', 'wf-eski']);
    const left = await journal.listRuns();
    expect((Array.isArray(left) ? left : (left as any).items).map((r: any) => r.runId)).toEqual(['wf-yeni']);
    // PL135: the identity record is the run's `runs` row (no `:input` key): read by `runOwnerOf`.
    expect((await runOwnerOf(journal as never, 'wf-yeni')).state).toBe('owned');
    expect((await runOwnerOf(journal as never, 'wf-eski')).state).toBe('missing');
  });

  // Re-aimed (ruling): a run is a row of the store now, so the old journal-key shape (an `:input` record with no steps)
  // is no run. The same fact on the store: a REAL agent run admitted with its input frozen three hours ago and no step
  // is not swept — its age is its row's activity on the store, never the input's own `at`.
  it('an admitted agent run with its input and no step is kept, not purged — the safe side holds', async () => {
    const journal = slowScan(new InMemoryJournal());
    await seedRun(journal, 'ajan-eski');
    const s = await scopeOf(journal, 'test');
    await freezeInput(s.store, s.at.orgId ?? '', 'ajan-eski', { prompt: 'merhaba' });
    await setInputAt(s.store, s.at.orgId ?? '', 'ajan-eski', 3 * HOUR);
    const now = Date.now();

    const res = await sweepRuns(journal, { olderThanMs: HOUR, now });
    expect(res.purged).toEqual([]);
    const left = await journal.listRuns();
    expect((Array.isArray(left) ? left : (left as any).items).map((r: any) => r.runId)).toEqual(['ajan-eski']);
  });
});

// Phase 8.3: opt-in automatic retention scheduling — periodic sweeping USING createPollLoop.
// Does NOT automatically START anything; no round runs until the user calls start().
describe('createRetentionSweeper (Phase 8.3 — opt-in automatic retention)', () => {
  it('runOnce(): sweepRuns + (if given) sweepLog run together in a single round; fresh data is kept', async () => {
    // The horizon is read between the writes and named as `now` (age is measured against it, never against the real
    // clock at sweep time), so a stalled event loop between the writes cannot age the "fresh" records past the cutoff.
    // A run's age is its row's time on the store (the store's clock), a log record's is the `at` stamped at write time.
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const journal = new InMemoryJournal();
    await seedModelStep(journal, 'old-run', modelRecord(2));
    await appendLog(journal, 'auditlog', { msg: 'stale audit record' });
    await sleep(30);
    const horizon = Date.now();
    await sleep(30);

    // Fresh records: written after the horizon.
    await seedModelStep(journal, 'fresh-run', modelRecord(2));
    await appendLog(journal, 'auditlog', { msg: 'fresh audit record' });

    const sweeper = createRetentionSweeper(journal, {
      sweep: { olderThanMs: HOUR, now: horizon + HOUR },
      logSweep: { ns: 'auditlog', olderThanMs: HOUR, now: horizon + HOUR },
    });
    const summary = await sweeper.runOnce();

    expect(summary.purgedRuns).toBe(1);
    expect(summary.deletedLog).toBe(1);

    const runs = await journal.listRuns();
    const ids = (Array.isArray(runs) ? runs : (runs as any).items).map((r: any) => r.runId);
    expect(ids).not.toContain('old-run');
    expect(ids).toContain('fresh-run'); // fresh run kept

    const remainingLog = await listLog(journal, 'auditlog');
    expect(remainingLog.map((i) => i.payload)).toEqual([{ msg: 'fresh audit record' }]); // only the fresh one remains
  });

  it('no sweep round runs AUTOMATICALLY without calling start()', async () => {
    const journal = new InMemoryJournal();
    await seedModelStep(journal, 'old-run', modelRecord(2));
    await new Promise((r) => setTimeout(r, 20));

    createRetentionSweeper(journal, { intervalMs: 5, sweep: { olderThanMs: 5 } }); // start() NOT CALLED
    await new Promise((r) => setTimeout(r, 60));

    const runs = await journal.listRuns();
    const ids = (Array.isArray(runs) ? runs : (runs as any).items).map((r: any) => r.runId);
    expect(ids).toContain('old-run'); // no automatic trigger at all — still there
  });

  it('start(): runs automatic rounds at intervalMs intervals (proof of createPollLoop usage); stop() halts it', async () => {
    // Real time: a run's age is its row's time on the store (the store's clock, not a faked Date), so the run is
    // written, left to age past the horizon, and the rounds are awaited until one has swept it (bounded).
    const journal = new InMemoryJournal();
    await seedModelStep(journal, 'old-run', modelRecord(2));
    await new Promise((r) => setTimeout(r, 20));

    const idsNow = async () => {
      const runs = await journal.listRuns();
      return (Array.isArray(runs) ? runs : (runs as any).items).map((r: any) => r.runId) as string[];
    };
    const sweeper = createRetentionSweeper(journal, { intervalMs: 15, sweep: { olderThanMs: 5 } });
    expect(await idsNow()).toContain('old-run'); // nothing swept before start()
    sweeper.start();
    for (let i = 0; i < 100 && (await idsNow()).includes('old-run'); i++) await new Promise((r) => setTimeout(r, 20));
    sweeper.stop();
    expect(await idsNow()).not.toContain('old-run'); // one of the automatic rounds swept it
  });

  it('onError is called if sweepRuns errors in a round; runOnce does not throw (the chain doesn\'t die)', async () => {
    const broken = {
      async get() { return undefined; },
      async put() {},
      async deletePrefix() { return 0; },
      // listRuns/readRun INTENTIONALLY missing → sweepRuns throws internally.
    } as any;
    const errors: unknown[] = [];
    const sweeper = createRetentionSweeper(broken, {
      sweep: { olderThanMs: 1000 },
      onError: (e) => errors.push(e),
    });

    const summary = await sweeper.runOnce();
    expect(summary.purgedRuns).toBe(0);
    expect(summary.deletedLog).toBe(0);
    expect(errors.length).toBe(1);
  });
});

// GDPR runbook helper (purgeOrganization) — the org:<id>: boundary sweep incl. counters (the P1.6
// deletePrefix fix is what makes this complete) + prefix-boundary safety.
import { purgeOrganization } from '../src/retention.js';
import { withOrg } from '../src/organization.js';
import { scopeOf } from '../src/store-scope.js';
import { modelRecord, seedModelStep, seedRun } from './store-seed.js';
import { InMemoryStorage, toJournal } from '../src/index.js';

describe('purgeOrganization (GDPR runbook)', () => {
  it('sweeps the org exactly: its runs + usage counter + workflow run records; neighbor org and root audit intact', async () => {
    const storage = new InMemoryStorage();
    const journal = toJournal(storage.runs);
    const acme = withOrg(journal, 'acme');
    await seedModelStep(acme, 'r1', modelRecord(2));
    await seedModelStep(acme, 'u1', modelRecord(2), { spend: { inputTokens: 1, outputTokens: 1, costUsd: '1.5' } }); // GDPR: the organization's usage counter must go too
    await claimRunOwner(acme, 'w1', user('u-ayse'), { workflow: 'aylik-rapor' }); // a workflow run: its row is its registry record
    await seedModelStep(withOrg(journal, 'acme2'), 'r9', modelRecord(2)); // prefix-SHARING neighbor ('acme' vs 'acme2')
    await appendAuditLine(journal, { actor: 'op', action: 'x', targetKind: 'user', targetId: 'y', orgId: '', detail: { org: 'acme' } }); // root trail
    const usageOf = async () => { const s = await scopeOf(acme, 'usageOf'); return s.store.metrics.readOrgUsage({ ...s.at }); };
    // everything is there before the purge: "gone" below is the purge's doing
    expect(await usageOf()).toBeDefined();
    expect((await readAuditPage(journal, { limit: 10 })).items.length).toBe(1);
    expect((await runOwnerOf(acme as never, 'r1')).state).toBe('owned');
    expect((await runOwnerOf(acme as never, 'w1')).state).toBe('owned');

    await purgeOrganization(storage, 'acme');
    expect((await runOwnerOf(acme as never, 'r1')).state).toBe('missing');
    expect(await usageOf()).toBeUndefined(); // counter swept
    expect((await runOwnerOf(acme as never, 'w1')).state).toBe('missing'); // workflow run record swept
    expect((await runOwnerOf(withOrg(journal, 'acme2') as never, 'r9')).state).toBe('owned'); // ':' boundary → acme2 untouched
    expect((await readAuditPage(journal, { limit: 10 })).items.length).toBe(1); // root audit deliberately retained
  });

  it("rejects an org id containing ':' (would break the prefix boundary)", async () => {
    await expect(purgeOrganization(new InMemoryStorage(), 'a:b')).rejects.toThrow(/must not contain/);
  });
});
