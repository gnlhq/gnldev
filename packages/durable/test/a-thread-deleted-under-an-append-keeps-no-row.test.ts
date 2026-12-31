// A thread deleted while a turn is being appended to it keeps no message that nobody can take back.
//
// A run deleted while it runs takes back what it appended after the deletion (erasure-fence.ts): its
// settle retracts its batches by their markers (`Memory.retract` → `retractBatch`). That holds only if
// a batch's rows and its marker go together — both deleted, or both left. `deleteThread` deleted the
// thread's messages and, several statements later, its batch markers, each statement on its own and
// without the thread's lock. An append that committed in between left its rows and lost its marker:
// the retract found no batch, and the turn stayed in the deleted thread for good. Measured in the
// background-tool suite: a person erased right after a turn ended kept that turn's 4 messages on
// Postgres (2 of 6 runs of a-background-tool-across-processes + a-background-tool-wake together).
//
// Postgres: the deletion is held between its two statements while a turn appends; then the worker's
// settle retracts its batch (runs when GNL_PG_URL is set). Sqlite: several processes on one file, one
// deleting the thread while the others append; after every deletion no row may be left that no marker
// names (before: 3 of 5 deletions left such rows).
import { describe, it, expect, afterAll } from 'vitest';
import pg from 'pg';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { PostgresStorage } from '../src/postgres-storage.js';
import { holdStatements } from './statement-hold.js';
import { eraseSubject, type Memory } from '../src/index.js';
import { runDurable } from '../src/run.js';
import { ThreadMissingError } from '../src/store/memory/errors.js';
import { createMockModel, finalTextResult } from './mock.js';

const PG_URL = process.env.GNL_PG_URL;
const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
const msg = (role: string, text: string) => ({ role, text, ts: Date.now(), message: { role, content: text } });

/** The thread's purge, as the store issues it today: one `DELETE FROM <table> WHERE org_id = $1 AND thread_id = $2 AND (...)` per batch of rows, table by table (messages first, then the batch markers). Quoting and column order are the store's own; match by table and by the thread's id as a parameter. */
const MARKERS_DELETE = /^\s*DELETE\s+FROM\s+"?gnl_message_batches"?\s+WHERE\b/i;

/**
 * The hold's statement was reached within `ms`, or the test fails at once: when the operation that should send it ended
 * first (its own error, or it finished without sending it), or when `ms` passed. The message names which, and the
 * statements naming the marker table that the store did send.
 */
async function reachedOrFail(held: { reached: Promise<void> }, what: string, op: Promise<unknown>, seen: string[], ms = 10_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sent = () => `; statements naming the marker table: ${seen.length ? JSON.stringify(seen) : 'none'}`;
  try {
    await Promise.race([
      held.reached,
      op.then(
        () => new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`setup: the operation ended without sending the held statement (${what})${sent()}`)), 0)),
        (e) => { throw new Error(`setup: the operation failed before the held statement (${what}): ${e instanceof Error ? e.message : String(e)}${sent()}`); },
      ),
      new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`setup: the held statement was never sent (${what}): its pattern does not match the statements the store sends${sent()}`)), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}

/** Until a statement is waiting for an advisory lock (the thread's), or `done` settles. */
async function untilWaitingOrDone(pool: pg.Pool, done: Promise<unknown>): Promise<void> {
  let over = false;
  void done.then(() => { over = true; }, () => { over = true; });
  for (let i = 0; i < 500 && !over; i++) {
    const r = await pool.query(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`);
    if (r.rows[0].n > 0) return;
    await new Promise((res) => setTimeout(res, 10));
  }
}

describe.skipIf(!PG_URL)('a thread deleted under an append (postgres, real)', () => {
  it('the turn that lands during the deletion is refused (the thread is being deleted), nothing written, and a retract of its batch leaves nothing', { timeout: 30_000 }, async () => {
    const s = new PostgresStorage({ connectionString: PG_URL! });
    ends.push(() => s.close());
    const h = await holdStatements(s);
    const memory = s.memory!;
    const T = `t-del-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    await memory.appendMessagesOnce!(T, [msg('user', 'earlier')], 'mem-appended:r-0');

    // The deletion, held after it took the messages and before it took the batch markers.
    const held = h.arm(MARKERS_DELETE, T);
    const deleting = memory.deleteThread(T);
    await reachedOrFail(held, "the thread's batch-marker purge", deleting, h.seen);
    expect(held.fired(), 'setup: the hold caught the deletion between its message purge and its marker purge').toBe(true);
    // A turn of a run being deleted appends meanwhile (its fence read came before the deletion's fence): the thread is
    // being deleted, so the append is refused and writes nothing.
    const appending = memory.appendMessagesOnce!(T, [msg('user', 'question'), msg('assistant', 'answer')], 'mem-appended:r-1')
      .then(() => undefined as unknown, (e: unknown) => e);
    // Until it has committed, or is waiting for the thread's lock.
    await untilWaitingOrDone(s.pool, appending);
    held.release();
    const [, refusal] = await Promise.all([deleting, appending]);
    expect(refusal, 'the append to a thread being deleted is refused').toBeInstanceOf(ThreadMissingError);
    expect((refusal as ThreadMissingError).state, 'the thread was being deleted').toBe('deleting');
    expect((refusal as ThreadMissingError).threadId).toBe(T);

    // The worker's settle (model.ts settleErasedRun): it meets the fence and takes back its batch (none was written).
    await memory.retractBatch!(T, 'mem-appended:r-1');
    const left = (await memory.getMessages(T)).items.map((m) => m.text);
    expect(left, 'messages of the deleted thread that no marker names any more').toEqual([]);
  });
});

const tsx = join(dirname(createRequire(import.meta.url).resolve('tsx/package.json')), 'dist/cli.mjs');
const stress = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'thread-delete-stress.ts');
/** A stress child, ready (its store open) when this resolves; `go` starts it, `stop` closes its stdin, `result` is its last line. */
const child = (role: string, file: string, wanted: number) => {
  const p = spawn(process.execPath, [tsx, stress, role, file, String(wanted)], { stdio: ['pipe', 'pipe', 'ignore'] });
  let out = '';
  let ready!: () => void;
  const isReady = new Promise<void>((r) => { ready = r; });
  p.stdout.on('data', (d) => { out += String(d); if (out.includes('ready\n')) ready(); });
  const exited = new Promise<void>((res, rej) => { p.once('exit', (code) => (code === 0 ? res() : rej(new Error(`${role} exited ${code}`)))); });
  exited.catch(() => ready());
  return {
    ready: Promise.race([isReady, exited]),
    go: () => { p.stdin.write('go\n'); },
    stop: () => { p.stdin.end(); },
    exited,
    result: () => out.split('\n').filter((l) => l.startsWith('{')).pop() ?? '',
  };
};

/** The conversation over the storage's message table: each batch at most once, and taken back by its marker. */
function storeMemory(store: NonNullable<PostgresStorage['memory']>): Memory {
  const rows = (threadId: string, messages: any[]) => messages.map((message) => ({ threadId, role: message.role, text: JSON.stringify(message.content), ts: Date.now(), message }));
  return {
    async getMessages(threadId) { return (await store.getMessages(threadId, { limit: 500 })).items.map((r) => r.message); },
    async append(threadId, messages) { await store.appendMessages(threadId, rows(threadId, messages)); },
    async appendOnce(threadId, messages, batchKey) { return store.appendMessagesOnce!(threadId, rows(threadId, messages), batchKey); },
    async retract(threadId, batchKey) { await store.retractBatch!(threadId, batchKey); },
  } as Memory;
}

describe.skipIf(!PG_URL)('a person erased while a plain turn is being appended (postgres, real) — no background tool', () => {
  it('the turn that lands during the erasure goes: the run meets its fence and takes it back', { timeout: 30_000 }, async () => {
    const s = new PostgresStorage({ connectionString: PG_URL! });
    ends.push(() => s.close());
    const h = await holdStatements(s);
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const who = `alice-${id}`;
    const T = `t-${id}`;
    const runId = `r-${id}`;
    // The turn's answer: its append is held after it took the thread's lock (its fence read came first).
    let appendHeld!: { reached: Promise<void>; release: () => void };
    const model = createMockModel(async () => {
      appendHeld = h.arm(/^\s*INSERT\s+INTO\s+"?gnl_message_batches"?/i, `mem-appended:${runId}`);
      return finalTextResult('the answer');
    });
    const running = runDurable({ runId, journal: s.runs, model, memory: storeMemory(s.memory!), prompt: 'a question', threadId: T, resourceId: who } as any)
      .catch((e: unknown) => e);
    await new Promise<void>((r) => { const t = setInterval(() => { if (appendHeld) { clearInterval(t); r(); } }, 5); });
    await reachedOrFail(appendHeld, "the turn's batch-marker insert", running, h.seen);

    // The erasure: held, once it gets there, between the thread's messages and its batch markers.
    const deleteHeld = h.arm(MARKERS_DELETE, T);
    const erasing = eraseSubject(s as any, who);
    await Promise.race([deleteHeld.reached, untilWaitingOrDone(s.pool, erasing)]);
    appendHeld.release();
    // Until the turn's batch has committed: under the deletion's statements, or (the deletion waiting
    // for the thread's lock) before them.
    const committed = async () => {
      for (let i = 0; i < 500; i++) {
        if ((await s.pool.query('SELECT 1 FROM gnl_message_batches WHERE thread_id = $1 AND batch_key = $2', [T, `mem-appended:${runId}`])).rows.length) return;
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    await committed();
    deleteHeld.release();
    await erasing;
    await running;
    // The erasure either reached the marker purge before the turn committed (held there), or waited for the thread's lock and
    // reached it after; in both it sent the statement once the hold was armed: a pattern that matches nothing fails here.
    expect(deleteHeld.fired(), 'setup: the erasure sent the thread\'s batch-marker purge and the hold caught it').toBe(true);

    const left = (await s.memory!.getMessages(T)).items.map((m) => m.role);
    expect(left, 'messages left in the erased person\'s thread').toEqual([]);
  });
});

describe('a thread deleted under appends from other processes (sqlite file)', () => {
  it('no deletion leaves a row that no batch marker names', { timeout: 60_000 }, async () => { // the deleter's own give-up is 30 s: it answers (and the asserts speak) before this timeout
    const file = join(mkdtempSync(join(tmpdir(), 'gnl-thread-del-')), 'm.db');
    const WANTED = 15; // deletions made with an append already in the thread
    const appenders = [1, 2, 3].map(() => child('append', file, 0));
    const deleter = child('delete', file, WANTED);
    await Promise.all([...appenders, deleter].map((c) => c.ready));
    for (const c of [...appenders, deleter]) c.go(); // everyone is ready: counting starts
    await deleter.exited;
    for (const a of appenders) a.stop();
    await Promise.all(appenders.map((a) => a.exited));
    const r = JSON.parse(deleter.result()) as { deletions: number; unnamedSeen: number };
    expect(r.deletions, 'deletions that succeeded, each with an append before it').toBeGreaterThan(0);
    expect(r.unnamedSeen, 'deletions after which a row no marker names was left').toBe(0);
  });
});
