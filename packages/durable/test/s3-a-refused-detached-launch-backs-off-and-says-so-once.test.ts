// S-3 B-4 at the detached executor (the registry's sweep): a run whose launch ends in the store's format refusal
// (`StoreFormatError`, read by name one `cause` deep: CHANGELOG "A store of an earlier format is not served at all") is not
// relaunched at every sweep. The gaps between its launches double up to 32 x the sweep interval, and the operator gets ONE line
// for the refusal period.
//
// The executor's own store serves (it opened with this version's format). Each launch goes through a store object opened NOW on
// the same database, whose recorded format fact is not this version's while "refused" (what an earlier release left) and is
// restored for "after the upgrade" (a process keeps the format it opened with, so every launch opens its own).
// Removed with its mechanism: the case "the gate QUESTION fails (the mark cannot be read): at most one line a minute, never
// mentioning `gnl upgrade`" (CHANGELOG: `ownStoreQuestionFailure`, `ownStoreRefusal` and the per-birth mark are removed, "the worker no
// longer asks 'is it my own store?'"); the backoff and the once-only line stay asserted below.
//
// Defaults (sweepMs 1000) under FAKE time on SQLite; the same behaviour with a small interval in REAL time (about 2.5 s per cell) on
// SQLite and, with GNL_PG_URL, Postgres. A launch = one call of the executor's `resume`.
//
// Statement bound, from the backoff (not tuned): over W seconds with doubling gaps from the interval p to the cap 32p, launches are at most
// 6 while growing (they take 63p), then W/(32p) at the cap, plus 2: W = 300 s, p = 1 s -> 6 + 9.4 + 2 = 17.4 -> 18, against 300 today
// (1253 statements per minute on Postgres were measured, about 19 per launch).
//
// Existing tests that call `sweep()` ONCE and expect the line (s2-the-detached-operator-line-says-what-happened P1a, s2-the-operator-line-is-true-on-every-exit)
// stay valid: the first refusal still says it.
// PROPOSED SURFACE: none new.
import { describe, it, expect, afterEach, afterAll, vi } from 'vitest';
import { claimRunOwner, runDurable, toJournal, user, DetachedRuns, inMemoryLiveness, type Storage } from '../src/index.js';
import { seedExec, execRowOf } from './fixtures/exec-store.js';
import { newDueStore, kindsAvailable, closeAdmin, type DueStore, type Kind } from './k7a/due-store.js';
import { createMockModel, finalTextResult } from './mock.js';
import { GENERATED_KEY_WARNING } from '../src/store/keys.js';

const stores: DueStore[] = [];
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); for (const s of stores.splice(0)) await s.drop(); });
afterAll(async () => { await closeAdmin(); });
const T = { timeout: 60_000 };
const FAKE = { toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] as Array<'setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval' | 'Date'> };
const gapsOf = (ts: number[]) => ts.slice(1).map((v, i) => v - ts[i]!);

const FACTS = '"gnl_store_facts"';
/** The store's recorded format, as the format check reads it. */
const formatOf = async (st: DueStore): Promise<number> => { const r = await st.rows(`SELECT value_number FROM ${FACTS} WHERE fact_key = 'schema_version'`); expect(r.length, 'setup: the store records its format').toBe(1); return Number(r[0]!.value_number); };
const setFormat = async (st: DueStore, n: number): Promise<void> => { await st.sql(`UPDATE ${FACTS} SET value_number = ${n} WHERE fact_key = 'schema_version'`); expect(await formatOf(st)).toBe(n); };

/** A store this version created, with run `r1` and another process's leftover executor record, `released`. */
async function store(kind: Kind): Promise<DueStore> {
  const s = await newDueStore(kind); stores.push(s);
  const first = s.open();
  await claimRunOwner(toJournal(first.runs) as never, 'store-created', user('ayse'));
  await seedExec(toJournal(first.runs), 'r1', { owner: 'a-process-that-is-gone', status: 'released', agent: 'a', caller: user('ayse') });
  await s.release();
  return s;
}

/** An executor on the store (default liveness helper of the repo's tests), its record seeded `released`; each `resume` is stamped. */
function executor(own: DueStore, s: Storage, sweepMs: number | undefined) {
  const launches: number[] = []; const took: number[] = []; const modelCalls = { n: 0 };
  const model = createMockModel(async () => { modelCalls.n++; return finalTextResult('done'); });
  const lines: string[] = [];
  // The store's one-time notice that it generated its own key (a store opened with no GNL_HMAC_KEY says it once) is not
  // an operator line of the executor; exactly that notice is left out of the captured window, nothing else.
  vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { if (String(a[0]) !== GENERATED_KEY_WARNING) lines.push(String(a[0])); });
  const runs = new DetachedRuns({
    journal: toJournal(s.runs), liveness: inMemoryLiveness(),
    resume: ((rec: any) => async (signal: AbortSignal) => {
      const at = Date.now();
      launches.push(at);
      // A store object opened now: it reads the format the database records at this moment.
      try {
        return await runDurable({ journal: toJournal(own.open().runs), runId: rec.runId, model, prompt: 'go', caller: user('ayse'), abortSignal: signal } as never);
      } finally { took.push(Date.now() - at); }
    }) as never,
    ...(sweepMs === undefined ? {} : { sweepMs }),
  });
  return { runs, launches, took, lines, modelCalls };
}

describe('S-3 B-4 detached: defaults (sweepMs 1000), FAKE time, SQLite', () => {
  it('own store refuses: launches with doubling gaps up to 32 s, ONE operator line for the period; after the upgrade the run is launched within one capped interval and runs once', T, async () => {
    vi.useFakeTimers(FAKE); vi.setSystemTime(1_800_000_000_000);
    const own = await store('sqlite'); const s = own.open();
    expect((await execRowOf(toJournal(s.runs), 'r1'))?.execStatus, 'setup: the record is there, released').toBe('released');
    const served = await formatOf(own); await setFormat(own, 0);
    const { runs, launches, lines, modelCalls } = executor(own, s, undefined);
    try {
      const W = 300_000;
      await vi.advanceTimersByTimeAsync(W);
      const gaps = gapsOf(launches);
      expect(launches.length, 'the sweep tried the run at least twice (it is trying, not stuck)').toBeGreaterThanOrEqual(2);
      expect(launches.length, `launches in ${W / 1000} s: 6 growing + ${W / 1000}/32 at the cap + 2 = 18 at most (today: one per sweep)`).toBeLessThanOrEqual(18);
      for (let i = 1; i < gaps.length; i++) {
        if (gaps[i - 1]! < 32_000) expect(gaps[i], `gap ${i} doubles (gaps so far: ${gaps.slice(0, i + 1).join(',')})`).toBeGreaterThanOrEqual(Math.min(2 * gaps[i - 1]! - 5, 32_000 - 5));
      }
      expect(Math.max(...gaps), 'the gaps reach the cap, 32 x the sweep interval').toBeGreaterThanOrEqual(32_000 - 5);
      expect(Math.max(...gaps), 'and never pass it by more than one sweep interval').toBeLessThanOrEqual(32_000 + 1000);
      expect(lines.length, `ONE operator line for the refusal period, got ${JSON.stringify(lines.map((l) => l.slice(0, 100)))}`).toBe(1);
      expect(lines[0], 'the line names the run').toContain("run 'r1'");
      expect(modelCalls.n, 'nothing ran while refused').toBe(0);
      expect((await execRowOf(toJournal(s.runs), 'r1'))?.execStatus, 'the record waits, released').toBe('released');

      await setFormat(own, served); // `gnl upgrade` from another process
      await vi.advanceTimersByTimeAsync(32_000 + 1000);
      expect(modelCalls.n, 'after the upgrade the run was launched within one capped interval and ran once').toBe(1);
      expect(lines.length, 'no further line after the upgrade').toBe(1);
    } finally { await runs.close(); }
  });
});

describe.each(kindsAvailable())('S-3 B-4 detached: small sweep interval, REAL time (about 2.5 s) — %s', (kind: Kind) => {
  it('own store refuses: launches back off to the cap of 32 x sweepMs, ONE line; after the upgrade the run runs once within the cap', T, async () => {
    const own = await store(kind); const s = own.open();
    expect((await execRowOf(toJournal(s.runs), 'r1'))?.execStatus, 'setup: the record is there, released').toBe('released');
    const served = await formatOf(own); await setFormat(own, 0);
    const P = 10;
    const { runs, launches, took, lines, modelCalls } = executor(own, s, P);
    try {
      await new Promise((r) => setTimeout(r, 2500));
      const gaps = gapsOf(launches);
      // Without backoff 2.5 s at 10 ms is about 250 launches; doubling to 320 ms: 6 growing (630 ms) + (2500-630)/320 ~ 6 at the cap + 2 = 14, allow 20 for jitter.
      expect(launches.length, `launches in 2.5 s with sweepMs ${P}`).toBeLessThanOrEqual(20);
      expect(Math.max(...gaps), 'the gaps grew well past the sweep interval').toBeGreaterThanOrEqual(8 * P);
      // The sweep waits for the launch it made, so the next one comes after the longer of the cap and that launch: a
      // launch that outlasts the cap (a loaded host's slow store open, 722 ms measured once) is not a backoff past it.
      // The bound is the longer of the two, never their sum (measured: a launch held 616 ms gave the gap 619 ms).
      gaps.forEach((g, i) => expect(g, `gap ${i} stays at the cap of 32 x sweepMs or the launch before it, whichever is longer (plus real-time slack); gaps ${gaps.join(',')}, launches took ${took.join(',')}`).toBeLessThanOrEqual(Math.max(32 * P, took[i] ?? 0) + 250));
      expect(lines.length, `ONE operator line, got ${JSON.stringify(lines.map((l) => l.slice(0, 80)))}`).toBe(1);
      expect(modelCalls.n).toBe(0);
      await setFormat(own, served);
      const until = Date.now() + 32 * P + 1500;
      while (modelCalls.n === 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
      expect(modelCalls.n, 'after the upgrade the run ran once within the cap').toBe(1);
    } finally { await runs.close(); }
  });
});
