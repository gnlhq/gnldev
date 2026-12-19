// Helpers of the terminal-run tests (ruling K-1 T4), shared by the four packages whose entry re-enters a run:
// @gnldev/durable (runDurable, resumeRun), @gnldev/cli (gnl resume), @gnldev/server (REST resume), @gnldev/queue
// (retryJob). A run is restored from the journal 0.18.0 left (`a-terminal-run-journals-018.json`, captured by
// `a-terminal-run-capture-018.ts` on main @ 7cfef901), into a real Postgres database of the test's own, and is then
// re-entered by THIS version. In-memory stores are not used: the states are 0.18 rows, and the claim is about what
// a later process (this version) does with a run an earlier one ended.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { z } from 'zod';
import * as Durable from '../../src/index.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { restore018Upgraded, type Legacy018Tables } from '../legacy-018-pg.js';
import { readStepRecord } from '../store-seed.js';
import { freshDb, PG_BASE, sleep, type Db } from '../outcome-unknown/harness.js';
import { terminalScenario, MAX_STEPS, type Counts } from './a-terminal-run-scenario.js';

export { freshDb, PG_BASE, MAX_STEPS, Durable, type Db, type Counts };

/**
 * One module copy of durable: the storage class and the namespace a store is made and read with. A store made by one copy
 * is refused by another (`toJournal`), so a door that imports `@gnldev/durable` (server, cli) is tested with
 * `distCopy`'s members (`PostgresStorage` from `@gnldev/durable/postgres`, the namespace from `@gnldev/durable`);
 * the default is the source copy the durable tests import.
 */
export interface Copy { PostgresStorage: typeof PostgresStorage; Durable: typeof Durable }
export const srcCopy: Copy = { PostgresStorage, Durable };
export { PROMPT } from './a-terminal-run-scenario.js';

const here = dirname(fileURLToPath(import.meta.url));
const JOURNALS = JSON.parse(readFileSync(join(here, 'a-terminal-run-journals-018.json'), 'utf8')) as { states: Record<string, { runId: string; jobId?: string; tables: Record<string, unknown[]> }> };

/** The three terminal statuses; `failed` has two flavours (the call's error was consumed by a recorded step / not yet). */
export const STATES = ['completed', 'failed-consumed', 'failed-open', 'canceled'] as const;
export type State = (typeof STATES)[number];
export const statusOf = (s: State): 'completed' | 'failed' | 'canceled' => (s === 'completed' ? 'completed' : s === 'canceled' ? 'canceled' : 'failed');

/** A fresh scripted scenario (counts start at zero). */
export const scenario = (copy: Copy = srcCopy) => terminalScenario(copy.Durable, z, {});

/** Restores a state 0.18 left (a run, or — `via: 'job'` — a queue job whose run ended so) into `db`. */
export async function restore018(db: Db, state: State, via: 'run' | 'job' = 'run'): Promise<{ runId: string; jobId?: string }> {
  const fixture = JOURNALS.states[via === 'job' ? `job-${state}` : state];
  if (!fixture) throw new Error(`no captured state ${state}/${via}`);
  // The real 0.18 PostgresStorage makes the 0.18 tables, the captured rows go in, then today's `upgrade()` serves them.
  await restore018Upgraded(db.url, { tables: fixture.tables as Legacy018Tables });
  return { runId: fixture.runId, ...(fixture.jobId ? { jobId: fixture.jobId } : {}) };
}

/** A store on `db`, with the process liveness `pendingWork` reads (as `gnl pending` has it). */
export async function openStore(db: Db, copy: Copy = srcCopy): Promise<PostgresStorage> {
  const { PostgresStorage, Durable } = copy;
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  await (storage as any).init?.();
  if (!Durable.livenessFor(storage.runs as any)) await Durable.storeLiveness(storage.runs as any, { own: () => (storage as any).processLiveness?.() });
  return storage;
}

export interface Seen {
  /** The run's status in the run list. */
  status: string | undefined;
  /** What `gnl pending` lists a person to answer for this run: inDoubt ∪ awaitingApproval, by call id. */
  listed: string[];
  pending: Awaited<ReturnType<typeof Durable.pendingWork>>;
}
export async function seen(storage: PostgresStorage, runId: string, copy: Copy = srcCopy): Promise<Seen> {
  const { Durable } = copy;
  const status = (await Durable.listRunsArray(storage.runs as any)).find((r: any) => r.runId === runId)?.status as string | undefined;
  const pending = await Durable.pendingWork(storage.runs as any);
  const listed = [...pending.inDoubt, ...pending.awaitingApproval].filter((c) => c.runId === runId).map((c) => c.toolCallId).sort();
  return { status: status === undefined ? undefined : String(status), listed, pending };
}

/**
 * Polls (deadline 20 s) until the re-entry has settled in the store: `pendingWork` no longer lists the run as
 * executing (its lease is released) and, when `want` is given, the run list shows that status.
 */
export async function waitUntilIdle(storage: PostgresStorage, runId: string, want?: string, ms = 20_000, copy: Copy = srcCopy): Promise<void> {
  const { Durable } = copy;
  const end = Date.now() + ms;
  for (;;) {
    const p = await Durable.pendingWork(storage.runs as any);
    const status = (await Durable.listRunsArray(storage.runs as any)).find((r: any) => r.runId === runId)?.status;
    if (!p.running.some((r: any) => r.runId === runId) && (want === undefined || String(status) === want)) return;
    if (Date.now() > end) throw new Error(`the run ${runId} has not settled after ${ms} ms (status ${status}, want ${want})`);
    await sleep(50);
  }
}

/** The final text the run recorded (step 2's model record), for the states that have one. */
export async function recordedText(storage: PostgresStorage, runId: string): Promise<string | undefined> {
  const rec: any = await readStepRecord(storage.runs as any, runId, 2);
  return rec?.content?.find((p: any) => p.type === 'text')?.text;
}

/** What an entry's call came to, whatever its shape. */
export interface Outcome { ok: boolean; name?: string; text?: string }
export const failedWith = (e: any): Outcome => ({ ok: false, name: String(e?.name ?? e?.code ?? 'Error') });

export const OPEN = new Set(['running', 'suspended']);
const nothingRan = (c: Counts) => ({ payCard: c.payCard, card: c.card, bank: c.bank, ship: c.ship, models: c.models });
const ZERO = { payCard: 0, card: 0, bank: 0, ship: 0, models: 0 };

/**
 * Ruling T4 for the cells where `main` does NOT leave the run open (or where the ruling says no re-decision at all):
 *   completed / canceled: never re-decided — no tool body, no model call, status unchanged, nothing listed, the
 *     recorded outcome answers (completed: its text; canceled: RunCanceledError).
 *   failed (an entry `main` does not re-open): the branch does not either — status stays failed, no body, no model
 *     call, nothing listed. (The error the call ends in is not pinned: what a resume of a terminal run means is K-4.)
 */
export async function expectNotRedecided(state: State, entry: string, o: { outcome: Outcome; after: Seen; counts: Counts; recorded?: string }): Promise<void> {
  const want = statusOf(state);
  const where = `${entry} on a ${state} 0.18 run`;
  expect(o.after.status, `${where}: the run's status afterwards (call ended: ${JSON.stringify(o.outcome)})`).toBe(want);
  expect(o.after.listed, `${where}: nothing is listed for a person to answer — pendingWork lists ${JSON.stringify(o.after.listed)}`).toEqual([]);
  expect(nothingRan(o.counts), `${where}: no tool body and no model call ran`).toEqual(ZERO);
  if (state === 'completed') {
    expect(o.outcome.ok, `${where}: a completed run answers with its recorded outcome, not an error (${JSON.stringify(o.outcome)})`).toBe(true);
    expect(o.outcome.text, `${where}: the recorded final text is returned`).toBe(o.recorded);
  }
  if (state === 'canceled') {
    expect(o.outcome.ok, `${where}: a canceled run does not run`).toBe(false);
    expect(o.outcome.name, `${where}: it answers with its cancellation`).toMatch(/RunCanceledError|run_canceled/);
  }
}

/** One sweep on a fresh connection; every run's last activity is older than the horizon. Returns the run ids left. */
export async function sweepLeft(db: Db, extra: Record<string, unknown>, copy: Copy = srcCopy): Promise<string[]> {
  const { PostgresStorage, Durable } = copy;
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try {
    await Durable.sweepRuns(storage.runs as any, { olderThanMs: 10 * 60 * 1000, now: Date.now() + 24 * 60 * 60 * 1000, ...extra } as any);
    return (await Durable.listRunsArray(storage.runs as any)).map((x: any) => x.runId as string).sort();
  } finally { await storage.close?.().catch(() => {}); }
}
export const SWEEP_PATHS: Array<{ name: string; extra: Record<string, unknown> }> = [
  { name: 'fast path (no suspendedTtlMs)', extra: {} },
  { name: 'slow scan (suspendedTtlMs given)', extra: { suspendedTtlMs: 365 * 24 * 60 * 60 * 1000 } },
];

/**
 * Ruling T4, the re-opened `failed` run: from the moment an entry re-opens it, it is an OPEN run and the R20
 * invariant holds — listed, answerable (declareInDoubtDone / declareInDoubtNotDone), kept by retention on both
 * paths. `reopen` is the entry's call; each of the four checks gets a database of its own.
 */
export function reopenedFailedRunChecks(reopen: (db: Db, state: State) => Promise<{ runId: string; counts: Counts }>, copy: Copy = srcCopy) {
  const { Durable } = copy;
  const states: State[] = ['failed-consumed', 'failed-open'];
  return states.flatMap((state) => [
    {
      name: `${state}: once re-opened it is an open run whose call pendingWork lists, and no body ran`,
      run: async (db: Db) => {
        const { runId, counts } = await reopen(db, state);
        const storage = await openStore(db, copy);
        try {
          const s = await seen(storage, runId, copy);
          expect(OPEN.has(String(s.status)), `the re-opened run is open (status ${s.status})`).toBe(true);
          expect(s.listed, `R20: an open run waits on something a person can answer — pendingWork lists ${JSON.stringify(s.listed)}`).not.toEqual([]);
          expect(nothingRan(counts).payCard + counts.card + counts.bank + counts.ship, 'no tool body ran').toBe(0);
        } finally { await storage.close().catch(() => {}); }
      },
    },
    {
      name: `${state}: retention keeps it on both paths (fast and slow)`,
      run: async (db: Db) => {
        const { runId } = await reopen(db, state);
        for (const p of SWEEP_PATHS) expect(await sweepLeft(db, p.extra, copy), `${p.name}: the re-opened run is kept`).toContain(runId);
      },
    },
    ...(['done', 'notDone'] as const).map((answer) => ({
      name: `${state}: it is answerable — declared ${answer === 'done' ? 'done' : 'not done'}, the question leaves the list and no body runs`,
      run: async (db: Db) => {
        const { runId } = await reopen(db, state);
        const storage = await openStore(db, copy);
        try {
          const s = await seen(storage, runId, copy);
          const call = s.pending.inDoubt.find((c) => c.runId === runId);
          expect(call, `R20: an inDoubt entry to answer for ${runId} (status ${s.status}, listed ${JSON.stringify(s.listed)})`).toBeDefined();
          const ok = await (answer === 'done' ? Durable.declareInDoubtDone : Durable.declareInDoubtNotDone)(storage.runs as any, call!, { by: 't4' });
          expect(ok, 'the answer is accepted').toBeTruthy();
          expect((await seen(storage, runId, copy)).listed, 'the answered call is no longer listed').toEqual([]);
        } finally { await storage.close().catch(() => {}); }
      },
    })),
  ]);
}
