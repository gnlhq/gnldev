// AL3 (K-1, H1 answered by the product owner: option (b), "how can we be sure?") — the MIXED-VERSION matrix, real
// processes on real Postgres. A rolling upgrade from 0.18 runs old and new processes on one store at once: the holder of
// a call may be an OLD version while the engine that meets its stale claim and the person who answers are NEW — or the
// reverse. AL1: the engine writes its "concluded dead" mark only over a claim written by a version that knows how to
// remove it; any other claim is judged exactly as 0.18 judges it.
//
// Versions (each process runs its own version's @gnldev/durable source; fixtures/a-mixed-version-*-worker.ts):
//   main  0.18.0 = main @ 7cfef901    r6  aa09d608 (round 6)   r8  ef51eb10 (round 8)   r10 4996b7ef (round 10)
//   tip   this checkout
// Directions: forward (holder = each version; engine, operator = tip), 0.18 alone (holder, engine, operator = main —
// what the published version gives: the expected value for every OLD holder), reverse (holder = tip; engine, operator =
// main or r8).
// The world of a cell: P1 (holder) runs A; the body of `pay` runs until the test opens its gate (after the look and P3; capped) and writes its effect at its END; claim TTL 3 s;
// `pay` sideEffect: true. As the body starts P1 is cut off from the store:
//   liveness 'off'  P1's journal calls fail (no process liveness anywhere: claims judged by their TTL);
//   liveness 'on'   P1 runs with the store's process liveness, and EVERY connection of P1 to Postgres goes through a TCP
//                   proxy the test resets (RST: the server ends P1's sessions, its liveness session included — a real
//                   session loss, as the seventh verifier did); new connections are refused until the store comes back.
// At ~4 s P2 (engine) continues A; the store comes back at ~7 s (not before P2 ended); ~3.5 s later the operator looks
// (as `gnl pending` does) and, per scenario, answers "it did not run"; if the answer is taken P3 (engine) continues A.
// Scenarios — the SIGKILL points and the answer points:
//   S1 answer-while-body-runs  the operator answers "it did not run" if the call is listed (the WRONG answer: P1's body is
//                              still running);
//   S2 no-answer               the operator only looks;
//   S3 holder-killed           P1 is SIGKILLed at ~2.5 s (before its effect); then the answer as in S1 (now a TRUE answer);
//   S4 engine-killed-at-mark   P2 is SIGKILLed right before it writes the engine's mark (never, where no mark is written);
//                              then the answer as in S1;
//   S5 answerer-killed         the operator process is SIGKILLed right before its answer's first write; then nothing.
//   S6 never-re-established    (liveness 'on' only; AN3) the store never comes back for P1 — the proxy refuses all its
//                              new connections, so its liveness session is never re-established — and the operator
//                              answers as in S1. P1 is SIGKILLed once its body's time is over (its writes cannot land).
// AQ1 (the product owner's (b), 2026-11-16): AL2's refusal part is dropped — the earlier AN4 cells (0.18's refusal over
// an old claim) are removed. AQ2: in an OLD holder's cell the engine writes no "concluded dead" mark over its claim
// (AL1). An old holder that truly died (S3) is listed and a correct answer runs the work once.
// Required (AL3):
//   R1 effects <= 1 in every cell, except where an answer was TAKEN while the body could still run (S1/S4/S6 with the
//      holder alive: the documented limit AL4 for a store without liveness; never a NEW holder's cell, by R3);
//   R2 an OLD holder's cell (main, r6, r8, r10 — no claim of theirs carries the capability AL1 names) gives exactly what
//      0.18 gives in the same cell: the same effects (S3: not fewer than 0.18's, and at most 1 — see the questions);
//   R3 a NEW holder (tip, forward and reverse): AG1 — after the store came back and the holder renewed, the call is NOT
//      listed, nothing is answered, effects = 1.
//   R4 (AP1) S6 cells with a K-1 operator are AL4, for old and new holders: where the call is listed and wrongly answered,
//      effect <= 2 — labelled "(AL4 limit)"; where nothing is listed (AL2 over an old claim), as 0.18.
//      "Never worse than 0.18" (AN1) is required wherever the person's answer is true (S3) or no answer is taken.
// The values 0.18 gives are recorded below (MAIN_EXPECTED, measured log `.impl/h1-main-baseline.log`) and measured again
// in every run (the 'main' cells); a cell checks the recorded value equals what this run measured.
// Bounded: ~25 s a cell, 3 cells at once by default (H1_POOL); H1_ONLY filters cells by a regular expression on their
// label. The whole matrix: see k1-testler.md "H1 matrisi" for the measured time.
// S-2 (the product owner, 2026-11-19: a short-downtime upgrade — stop every 0.18 process, run `gnl upgrade`, then start
// the new version; 0.18 and the new version side by side on one store is not supported). The forward cells whose holder
// is an OLD version (0.18 `main`, and the unreleased K-1 round builds r6, r8, r10: ruled the same — any store without
// the upgrade mark counts as un-upgraded) run the new engine and operator on a store the old version wrote and nobody
// upgraded. The upgrade gate (K-7a, `assertStoreServes`; S-2 gate scope, option 1: every birth and every continuation
// of a run) refuses that store, so these cells assert the refusal, not a rolling upgrade: the new engine gets
// `UpgradeRequiredError` (P2, and P3 after an answer), no run is born or continued by it, it runs no tool body (no effect
// of a new process), and the run's records carry no "concluded dead" mark of the new version (`concludedDead`). What is
// left is the old holder's own work: the effects equal what 0.18 gives (MAIN_EXPECTED) — not worse than 0.18. The new
// operator's answer stays allowed (it is not a birth or a continuation), and the "store rows unchanged" assertion is
// dropped (the ruling: it overstated the promise). R2, AQ1 and AQ2 below therefore no longer have a forward cell of
// their own. The cells that run an old version over a store the new version wrote (reverse) and the 0.18-only cells are
// unchanged.
// PROPOSED SURFACE: none.
import { describe, it, expect, afterAll } from 'vitest';
import net from 'node:net';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { PG, freshDb, cleanupAll, runProcess, sql, textOf, pool, untilFileOrExit, type Db, type Exit } from './call-record-truth/harness.js';

afterAll(cleanupAll);
const here = dirname(fileURLToPath(import.meta.url));
const HOLDER = join(here, 'fixtures', 'a-mixed-version-holder-worker.ts');
const OPERATOR = join(here, 'fixtures', 'a-mixed-version-operator-worker.ts');
const LAB = join(here, '..', '..', '..', '..');
const ROOTS: Record<string, string | undefined> = {
  main: process.env.H1_ROOT_MAIN ?? join(LAB, 't8-main'),
  r6: process.env.H1_ROOT_R6 ?? join(LAB, 'v5-k1'),
  r8: process.env.H1_ROOT_R8 ?? join(LAB, 'v6-k1'),
  r10: process.env.H1_ROOT_R10 ?? join(LAB, 'v7-k1'),
  tip: undefined,
};
const present = (v: string) => v === 'tip' || existsSync(join(ROOTS[v]!, 'packages', 'durable', 'src', 'index.ts'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
// P1's body ends when the test writes its gate file (after the operator's look and P3), not after a clock: under load P2
// takes 12-14 s (process starts, the 5 s reconnect grace) and a fixed body ended before the look. BODY_CAP only ends a hung
// cell: it is under the holder process's 110 s timeout and far above a cell's ~25 s.
const TTL = 3000, BODY_CAP = 90_000, KILL_HOLDER_AT = 2500, RESUME_AT = 4000, HEAL_AT = 7000, LOOK_AFTER_HEAL = 3500;
type Liveness = 'off' | 'on';
type Scenario = 'S1' | 'S2' | 'S3' | 'S4' | 'S5' | 'S6';
const SCENARIOS: Scenario[] = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6'];
const OLD = new Set(['main', 'r6', 'r8', 'r10']);
/** S-2: a cell where the new engine and operator meet a store an old version wrote and nobody upgraded — refused by the gate. */
const unupgraded = (c: { holder: string; engine: string }) => OLD.has(c.holder) && c.engine === 'tip';
const EFFECTS_TABLE = 'k1_h1_effects';

/** What 0.18 gives (holder, engine and operator all on main), measured: `.impl/h1-main-baseline.log`. */
const MAIN_EXPECTED: Record<string, number> = {
  'off/S1': 1, 'off/S2': 1, 'off/S3': 0, 'off/S4': 1, 'off/S5': 1,
  'on/S1': 1, 'on/S2': 1, 'on/S3': 0, 'on/S4': 1, 'on/S5': 1, 'on/S6': 1,
};

interface Cell { label: string; holder: string; engine: string; live: Liveness; s: Scenario }
const cells: Cell[] = [];
for (const live of ['off', 'on'] as const) for (const s of SCENARIOS.filter((x) => x !== 'S6' || live === 'on')) {
  cells.push({ label: `main-alone ${live} ${s}`, holder: 'main', engine: 'main', live, s });
  const al4 = s === 'S6' ? ' (AL4 limit)' : '';
  for (const h of ['main', 'r6', 'r8', 'r10', 'tip']) {
    const label = unupgraded({ holder: h, engine: 'tip' })
      ? `forward holder=${h} ${live} ${s}: refuses an un-upgraded store; not worse than 0.18`
      : `forward holder=${h} ${live} ${s}${al4}`;
    cells.push({ label, holder: h, engine: 'tip', live, s });
  }
  for (const e of ['main', 'r8']) cells.push({ label: `reverse engine=${e} ${live} ${s}${e === 'main' ? '' : al4}`, holder: 'tip', engine: e, live, s });
}
const only = process.env.H1_ONLY ? new RegExp(process.env.H1_ONLY) : undefined;
const selected = cells.filter((c) => present(c.holder) && present(c.engine) && (!only || only.test(c.label)));

/** A TCP proxy in front of Postgres that the test resets (RST both sides) and heals. */
async function proxyFor(url: string) {
  const up = new URL(url);
  let cut = false; const pairs = new Set<[net.Socket, net.Socket]>();
  const server = net.createServer((c) => {
    if (cut) { c.destroy(); return; }
    const u = net.connect(Number(up.port), up.hostname);
    const pair: [net.Socket, net.Socket] = [c, u]; pairs.add(pair);
    c.on('data', (d) => { if (!cut) u.write(d); }); u.on('data', (d) => { if (!cut) c.write(d); });
    const end = () => { pairs.delete(pair); c.destroy(); u.destroy(); };
    c.on('error', end); u.on('error', end); c.on('close', end); u.on('close', end);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const proxied = new URL(url); proxied.hostname = '127.0.0.1'; proxied.port = String((server.address() as net.AddressInfo).port);
  return {
    url: proxied.toString(),
    cut() { cut = true; for (const [c, u] of pairs) { c.destroy(); u.destroy(); } },
    heal() { cut = false; },
    close() { server.close(); for (const [c, u] of pairs) { c.destroy(); u.destroy(); } },
  };
}

/** The keys of run A whose record carries the new engine's "concluded dead" mark (a continuation's mark, not an answer). */
async function newMarksOf(db: Db): Promise<string[]> {
  const rows = await sql<{ key: string; value: string }>(db, `SELECT key, value FROM gnl_run_journal WHERE key LIKE 'A:%' ORDER BY key`).catch(() => []);
  return rows.filter((r) => /"concludedDead"/.test(r.value)).map((r) => r.key);
}

let seq = 0;
const holder = (db: Db, o: Record<string, unknown>): Promise<Exit> => {
  const result = join(db.dir, `h-${seq++}.json`);
  return runProcess(HOLDER, { effDb: db.url, runId: 'A', decl: 'side', claimTtlMs: TTL, body: 'ok', ...o, result }, result, 110_000);
};
const operator = (db: Db, o: Record<string, unknown>): Promise<Exit> => {
  const result = join(db.dir, `o-${seq++}.json`);
  return runProcess(OPERATOR, { db: db.url, runId: 'A', ...o, result }, result, 60_000);
};
const rootOf = (v: string) => (ROOTS[v] ? { root: ROOTS[v] } : {});

interface Seen {
  p2Message?: string; setup: string[]; p2?: string; listed?: number; markAtLook?: boolean; answer?: string; p3?: string; effects: number; ms: number; events: string;
  /** ms after P1's body started: P2 start, P2 end, the operator's look. */
  times?: string;
  /** S-2 (un-upgraded cells only): the effects and tool bodies of the new processes; the run's records that carry the new
   *  engine's "concluded dead" mark. */
  newEffects?: number; newBodies?: string[]; newMarks?: string[];
}
async function run(c: Cell): Promise<Seen> {
  const t0 = Date.now();
  const db = freshDb(`h1-${c.holder}-${c.engine}-${c.live}-${c.s}`);
  const setup: string[] = [];
  const events = join(db.dir, 'events'), started = join(db.dir, 'started'), partition = join(db.dir, 'partition'), die = join(db.dir, 'die'), gate = join(db.dir, 'gate');
  const p1Ended = () => existsSync(events) && /^\d+ P1 body-effect/m.test(readFileSync(events, 'utf8'));
  const px = c.live === 'on' ? await proxyFor(db.url) : undefined;
  try {
    const p1 = holder(db, { ...rootOf(c.holder), db: px ? px.url : db.url, start: true, bodyGate: gate, bodyCapMs: BODY_CAP, started, events, tag: 'P1', t0, dieFile: die, ...(px ? {} : { partition, noLiveness: true }) });
    if (!(await untilFileOrExit(started, p1))) setup.push('P1 never started its body');
    const tS = Date.now(); const at = () => Date.now() - tS;
    if (px) px.cut(); else writeFileSync(partition, 'x');
    if (c.s === 'S3') { await sleep(KILL_HOLDER_AT - at()); writeFileSync(die, 'x'); }
    await sleep(RESUME_AT - at());
    const p2Start = at();
    const p2 = await holder(db, { ...rootOf(c.engine), db: db.url, start: false, bodyMs: 0, events, tag: 'P2', t0, noLiveness: c.live === 'off', ...(c.s === 'S4' ? { killBeforeMark: true } : {}) });
    const p2End = at();
    const out: Seen = { setup, effects: 0, ms: 0, events: '' };
    const newPids = [p2.pid];
    out.p2 = p2.signal ?? String(p2.result?.name ?? p2.result?.text);
    out.p2Message = String(p2.result?.message ?? '');
    await sleep(Math.max(HEAL_AT - at(), 500));
    if (px) { if (c.s !== 'S6') px.heal(); } else rmSync(partition, { force: true });
    await sleep(LOOK_AFTER_HEAL);
    const lookAt = at();
    out.times = `p2=${p2Start}-${p2End} look=${lookAt}`;
    // The look happens while P1's body still runs: by construction (the gate is not written yet) and checked here.
    if (p1Ended()) setup.push(`P1's body ended before the operator's look (look at ${lookAt} ms)`);
    const op = await operator(db, { ...rootOf(c.engine), op: c.s === 'S2' ? 'look' : 'not-done', ...(c.s === 'S5' ? { killBeforeAnswer: true } : {}) });
    out.listed = op.result?.listed; out.markAtLook = op.result?.record?.concludedDead;
    out.answer = c.s === 'S5' ? (op.signal ?? op.result?.answer) : op.result?.answer;
    if (out.answer === 'true') {
      const p3 = await holder(db, { ...rootOf(c.engine), db: db.url, start: false, bodyMs: 0, events, tag: 'P3', t0, noLiveness: c.live === 'off' });
      out.p3 = String(p3.result?.name ?? p3.result?.text);
      newPids.push(p3.pid);
    }
    if (p1Ended()) setup.push('P1\'s body ended before the operator and P3 were done');
    // Now P1's body may end: if it was still running, it lands its effect late — that effect is what a wrong answer doubles.
    writeFileSync(gate, 'x');
    if (c.s === 'S6') {
      // P1 is SIGKILLed once its body's time is over (its journal writes cannot land): after its effect is in.
      for (let i = 0; i < BODY_CAP / 50 && !p1Ended(); i++) await sleep(50);
      await sleep(500); writeFileSync(die, 'x');
    }
    await p1;
    out.effects = Number((await sql(db, 'SELECT count(*)::int AS n FROM k1_h1_effects').catch(() => [{ n: 0 }]))[0].n);
    out.ms = Date.now() - t0;
    out.events = existsSync(events) ? readFileSync(events, 'utf8') : '';
    if (unupgraded(c)) {
      out.newEffects = Number((await sql(db, `SELECT count(*)::int AS n FROM ${EFFECTS_TABLE} WHERE pid = ANY($1::int[])`, [newPids]).catch(() => [{ n: -1 }]))[0].n);
      out.newBodies = out.events.split('\n').filter((l) => /^\d+ P[23] body-/.test(l));
      out.newMarks = await newMarksOf(db);
    }
    return out;
  } finally { px?.close(); }
}

describe.skipIf(!PG)('AL3 · the mixed-version matrix: a rolling upgrade never does worse than 0.18', () => {
  const seen = new Map<string, Seen>();
  it(`setup: ${selected.length} cells (${process.env.H1_POOL ?? 3} at once)`, { timeout: 3_600_000 }, async () => {
    const t = Date.now();
    const res = await pool(selected, Number(process.env.H1_POOL ?? 3), run);
    selected.forEach((c, i) => seen.set(c.label, res[i]!));
    for (const c of selected) {
      const s = seen.get(c.label)!;
      console.log(`[h1] ${c.label} setup=${textOf(s.setup)} P2=${s.p2} (${String(s.p2Message).slice(0, 70)}) listed=${s.listed} mark=${s.markAtLook} answer=${s.answer} P3=${s.p3} effects=${s.effects} ms=${s.ms} ${s.times}${unupgraded(c) ? ` S-2: newEffects=${s.newEffects} newBodies=${s.newBodies?.length} newMarks=${textOf(s.newMarks)}` : ''}`);
    }
    console.log(`[h1] matrix: ${selected.length} cells in ${Math.round((Date.now() - t) / 1000)} s`);
  });
  for (const c of selected) {
    it(c.label, (ctx) => {
      const s = seen.get(c.label);
      if (!s) return ctx.skip();
      expect(s.setup, 'setup').toEqual([]);
      const key = `${c.live}/${c.s}`;
      const tookWhileRunning = (c.s === 'S1' || c.s === 'S4' || c.s === 'S6') && s.answer === 'true';
      if (unupgraded(c)) {
        // S-2 — a store an old version wrote and nobody upgraded: the new engine neither gives birth to nor continues a run on
        // it, and runs no body; the old holder's own work is what is left.
        expect(s.p2, `S-2: the new engine refuses an un-upgraded store (${String(s.p2Message).slice(0, 120)})`).toBe('UpgradeRequiredError');
        if (s.p3 !== undefined) expect(s.p3, `S-2: the new engine refuses an un-upgraded store, after an answer too (answer=${s.answer})`).toBe('UpgradeRequiredError');
        expect(s.newBodies, 'S-2: no new process ran a tool body').toEqual([]);
        expect(s.newEffects, 'S-2: no effect by a new process').toBe(0);
        expect(s.newMarks, 'S-2: no record of the run carries the new engine\'s "concluded dead" mark').toEqual([]);
        expect(s.effects, `S-2: not worse than 0.18 — only the old holder's own work (0.18: ${MAIN_EXPECTED[key]})`).toBe(MAIN_EXPECTED[key]);
        return;
      }
      // AP1 — S6 (a WRONG "it did not run" while the cut-off body still runs, the store judging its holder dead) is AL4, for
      // old and new holders alike: the call is listed and the effect is at most 2. (0.18 offers no answer there: its own
      // cell, and the reverse cell with a 0.18 operator, are checked below as 0.18.) The guard for it is AM1 + AM2 (the
      // confirmation sentence; packages/cli/test/gnl-pending-not-done-asks-to-confirm.test.ts), not this matrix.
      // When nothing is listed (an engine that refuses an old claim as 0.18 does, AL2), no answer is given: the cell is
      // then a no-answer cell and "never worse than 0.18" holds for it.
      // (AQ2/AL1 and R2/AQ1 — an old holder under the new engine — are S-2 cells now, asserted above.)
      if (c.s === 'S6' && c.engine !== 'main' && s.listed === 1) {
        expect(s.effects, 'AL4: a wrong answer while the body still runs — at most two effects').toBeLessThanOrEqual(2);
        return;
      }
      if (c.s === 'S6' && c.engine !== 'main') {
        expect(s.effects, `nothing listed, nothing answered: never worse than 0.18 (${MAIN_EXPECTED['on/S6']})`).toBe(MAIN_EXPECTED['on/S6']);
        return;
      }
      if (c.holder === 'main' && c.engine === 'main') {
        expect(s.effects, `the recorded 0.18 value (${key}) still holds: ${textOf(s)}`).toBe(MAIN_EXPECTED[key]);
        return;
      }
      // A NEW holder (tip), forward or reverse.
      if (c.s !== 'S3' && c.s !== 'S6') {
        expect(s.listed, `R3/AG1: the holder renewed after the store came back, so its call is not listed (mark=${s.markAtLook})`).toBe(0);
        expect(s.effects, 'R3: one effect').toBe(1);
      } else if (c.s === 'S3') {
        expect(s.effects, 'R1').toBeLessThanOrEqual(1);
      }
      if (!tookWhileRunning) expect(s.effects, 'R1').toBeLessThanOrEqual(1);
    });
  }
});
