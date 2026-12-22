// K-12, round 1 rulings (A1-A6): THE PROVISIONAL RECORD EXISTS EXACTLY WHILE THE CALL'S OUTCOME IS OPEN — from
// the start of an attempt until the call is settled. Settled as succeeded → it becomes the final record;
// settled as not run / plainly failed with nobody asked → it is removed. Nothing else removes it.
//
// Cells (real processes and a real SIGKILL of the exact pid inside the body, each on a SQLite file and on a
// real Postgres database, unless marked in-process):
//   A2 / A6(ii)  a person's "it did not run" (or recoverInDoubt "not done") leads to a NEW attempt of A; while
//                that attempt's body runs, a semantically same call B is asked
//   A6(i)        a person's "it did not run"; B runs and succeeds; then A's run continues: A's new attempt
//                finds B's final record and is asked; effects stay 1
//   A3           the answers to the new question: "yes" runs B (a person's decision: effects 2) and writes
//                today's "different work" record for the pair, which outlives A's settlement either way;
//                "no" refuses B, effects stay 1
//   A4           two semantically same calls in ONE step of one run (in-process; memory, SQLite, Postgres):
//                effects 1, exactly one of the two asked (which one is not pinned)
//   A1           an `idempotent: true` tool whose attempts are exhausted ends in a plain failure: no record
//                stays, a later semantically same call runs unasked (in-memory) — DEPENDS ON K-1 round 5+ (Q6)
//   A5           the judge arm and the confirm decoration treat a provisional record as a candidate, with the
//                unfinished words; `ttlMs` counts from the attempt's start while provisional, from the success
//                once final (in-memory, a journal clock the test moves)
//
// "Today's 'different work' record" (A3) is read where today's semantic question writes it: the thread's
// `semtomb-` family (durable-tool.ts, the approval of a semantic question). That family is today's API for
// "this pair was ruled different work", and the ruling says the new question writes the same record.
//
// PROPOSED SURFACE: none beyond today's API.
import { describe, it, expect, afterAll } from 'vitest';
import { writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stepCountIs } from 'ai';
import { createDatabaseSync, helperPool } from '../../../test/support/pg-admin.js';
import { InMemoryJournal } from '../src/journal.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { runDurable, user, pendingWork, declareInDoubtNotDone, declareInDoubtDone, recoverInDoubt } from '../src/index.js';
import { mintCallId } from '../src/call-identity.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { ageSideRows } from './store-side-rows.js';
import {
  PG, runCleanups, freshWorld, effects, turn, withStorage, untilFile, limited, THREAD, USER, A_REF, B_REF,
  reasonOf, show, expectAskedAsUnfinished, expectRanWithoutQuestion, SUCCEEDED_WORDS, type StoreKind, type World,
} from './semantic-in-doubt/harness.js';

afterAll(runCleanups, 60_000);

/** The GNL id of the mock model's call in run `runId` (step 0, first call): what an approvals map is keyed by. */
const gid = (runId: string) => mintCallId(`call-${runId}`, runId, 0, 0);

/** The call in doubt that gnl pending lists for run `runId`. */
async function inDoubtCall(w: World, s: any, runId: string, tag: string) {
  const p = await pendingWork(s.runs);
  const call = p.inDoubt.find((c: any) => c.runId === runId);
  if (!call) throw new Error(`setup(${tag}): gnl pending does not list ${runId}'s call in doubt: ${show(p.inDoubt.map((c: any) => [c.runId, c.toolCallId]))}`);
  return call;
}

/** A starts and dies inside its body (by SIGKILL of its own pid), before or after its effect. */
async function aDies(w: World, A: string, when: 'before' | 'after', tag: string) {
  const a = await turn(w, { runId: A, threadId: THREAD, resourceId: USER, ref: A_REF, body: when === 'before' ? 'die-before-effect' : 'die-after-effect' });
  if (a.signal !== 'SIGKILL') throw new Error(`setup(${tag}): A was meant to die inside its body: ${show(a.result)} ${a.stderr.slice(-400)}`);
}

// A "different work" ruling for a pair is the store's `semantic_pairs` row of kind 'tomb' (what the journal's `xthr:<thread>:semtomb-` keys were).
const tombsOf = (w: World): Promise<string[]> => withStorage(w, async (s) => {
  const sc = await scopeOf(s.runs, 'a-provisional-semantic-record');
  const e = engineOf(sc.store) as SqlEngine;
  const d = e.dialect;
  const rows = (await e.query(`SELECT tool_name, at FROM ${d.table('semantic_pairs')} WHERE org_id = $1 AND thread_id = $2 AND kind = 'tomb'`, [sc.at.orgId ?? '', THREAD])).rows;
  return rows.map((r: any) => `${r.tool_name}@${String(r.at)}`);
});

interface Seen { [k: string]: any }

/** A2 / A6(ii): A dies before its effect, is settled "did not run" (`by`), its run continues and holds in its NEW attempt; B arrives. */
async function newAttemptHolds(kind: StoreKind, tag: string, by: 'person' | 'recoverInDoubt'): Promise<Seen> {
  const w = freshWorld(kind);
  const A = `k12-${tag}-a`, B = `k12-${tag}-b`;
  await aDies(w, A, 'before', tag);
  const settled = await withStorage(w, async (s) => {
    const call = await inDoubtCall(w, s, A, tag);
    return by === 'person'
      ? declareInDoubtNotDone(s.runs, call, { by: 'operator' })
      : recoverInDoubt(s.runs, call, { recover: async () => ({ done: false as const }) });
  });
  const hold = { ready: join(w.dir, 'a2-in-body'), release: join(w.dir, 'a2-release') };
  const aDone = turn(w, { runId: A, threadId: THREAD, resourceId: USER, ref: A_REF, body: 'hold', hold, start: false, recover: 'not-done' });
  // The latch: the new attempt's body is running (its effect landed, it waits for the release file).
  const latched = await Promise.race([untilFile(hold.ready).then(() => true), aDone.then(() => false)]);
  if (!latched) { const a = await aDone; throw new Error(`setup(${tag}): A's run continued without a new attempt of its body: ${show(a.result)} ${a.stderr.slice(-400)}`); }
  const effectsBeforeB = effects(w);
  const b = await turn(w, { runId: B, threadId: THREAD, resourceId: USER, ref: B_REF, body: 'ok' });
  const effectsAfterB = effects(w);
  writeFileSync(hold.release, 'go');
  const a = await aDone;
  return { settled, effectsBeforeB, b: b.result, effectsAfterB, a: a.result };
}

/** A6(i): A dies before its effect; a person says it did not run; B runs and succeeds; then A's run continues. */
async function bFirstThenA(kind: StoreKind, tag: string): Promise<Seen> {
  const w = freshWorld(kind);
  const A = `k12-${tag}-a`, B = `k12-${tag}-b`;
  await aDies(w, A, 'before', tag);
  const settled = await withStorage(w, async (s) => declareInDoubtNotDone(s.runs, await inDoubtCall(w, s, A, tag), { by: 'operator' }));
  const b = await turn(w, { runId: B, threadId: THREAD, resourceId: USER, ref: B_REF, body: 'ok' });
  const effectsAfterB = effects(w);
  const a = await turn(w, { runId: A, threadId: THREAD, resourceId: USER, ref: A_REF, body: 'ok', start: false });
  return { settled, b: b.result, effectsAfterB, a: a.result, effectsAfterA: effects(w) };
}

/** A3: A dies after its effect (outcome open) — or, for the control, succeeds; B is asked; a person answers B's question `answer`; then A is settled `then`. */
async function answerB(kind: StoreKind, tag: string, answer: boolean, then?: 'ran' | 'not-run', control = false): Promise<Seen> {
  const w = freshWorld(kind);
  const A = `k12-${tag}-a`, B = `k12-${tag}-b`;
  if (control) {
    const a = await turn(w, { runId: A, threadId: THREAD, resourceId: USER, ref: A_REF, body: 'ok' });
    if (a.result?.text !== 'paid') throw new Error(`setup(${tag}): A did not succeed: ${show(a.result)} ${a.stderr.slice(-400)}`);
  } else await aDies(w, A, 'after', tag);
  const asked = await turn(w, { runId: B, threadId: THREAD, resourceId: USER, ref: B_REF, body: 'ok' });
  const effectsAfterAsked = effects(w);
  const answered = await turn(w, { runId: B, threadId: THREAD, resourceId: USER, ref: B_REF, body: 'ok', approvals: { [gid(B)]: answer } });
  const effectsAfterAnswer = effects(w);
  const tombsAfterAnswer = await tombsOf(w);
  let settled: unknown;
  if (then) {
    settled = await withStorage(w, async (s) => {
      const call = await inDoubtCall(w, s, A, tag);
      return then === 'ran' ? declareInDoubtDone(s.runs, call, { by: 'operator' }) : declareInDoubtNotDone(s.runs, call, { by: 'operator' });
    });
  }
  return { asked: asked.result, effectsAfterAsked, answered: answered.result, effectsAfterAnswer, tombsAfterAnswer, settled, tombsAfterSettle: await tombsOf(w) };
}

const CELLS = {
  personNewAttempt: (k: StoreKind) => newAttemptHolds(k, 'a2p', 'person'),
  recoverNewAttempt: (k: StoreKind) => newAttemptHolds(k, 'a2r', 'recoverInDoubt'),
  bFirstThenA: (k: StoreKind) => bFirstThenA(k, 'a6'),
  yesOpen: (k: StoreKind) => answerB(k, 'a3y', true),
  yesThenRan: (k: StoreKind) => answerB(k, 'a3yr', true, 'ran'),
  yesThenNotRun: (k: StoreKind) => answerB(k, 'a3yn', true, 'not-run'),
  no: (k: StoreKind) => answerB(k, 'a3n', false),
  yesControl: (k: StoreKind) => answerB(k, 'a3c', true, undefined, true),
} as const;
type Cell = keyof typeof CELLS;

/** A3 "yes": B was asked first (the new question), then the yes ran it once more — a person's decision. */
function expectYes(s: Seen, what: string) {
  expectAskedAsUnfinished(s.asked, s.effectsAfterAsked, `${what} (B's first turn)`);
  expect(s.answered?.ok && (s.answered?.interrupts ?? []).length === 0, `${what}: after "yes" B must finish: ${show(s.answered)}`).toBe(true);
  expect(s.effectsAfterAnswer, `${what}: "yes" runs B: A's effect and B's`).toBe(2);
  expect(s.tombsAfterAnswer.length, `${what}: "yes" must write today's "different work" record for the pair: ${show(s.tombsAfterAnswer)}`).toBe(1);
}

for (const kind of ['sqlite', 'pg'] as const) {
  describe.skipIf(kind === 'pg' && !PG)(`the provisional semantic record lives while the outcome is open (${kind})`, () => {
    const seen = {} as Record<Cell, Seen>;
    it('setup: every world (real processes; A dies by SIGKILL of its own pid inside the body)', async () => {
      const names = Object.keys(CELLS) as Cell[];
      const all = await limited(3, names.map((n) => () => CELLS[n](kind)));
      names.forEach((n, i) => { seen[n] = all[i]!; });
      expect(seen.personNewAttempt.settled, 'declareInDoubtNotDone must accept the listed call').toBe(true);
      expect(seen.recoverNewAttempt.settled, "recoverInDoubt must hear the tool's 'not done'").toBe('not-happened');
      expect(seen.bFirstThenA.settled, 'declareInDoubtNotDone must accept the listed call').toBe(true);
    }, 300_000);

    // ── A2 / A6(ii): no window in which the call runs and has no record ──
    it("A2: after a person's 'it did not run', while A's NEW attempt is in its body, a semantically same call is asked about as unfinished", () => {
      const s = seen.personNewAttempt;
      expect(s.effectsBeforeB, "A's new attempt landed its effect before B").toBe(1);
      expectAskedAsUnfinished(s.b, s.effectsAfterB, "new attempt after a person's 'it did not run'");
    });
    it("A2: after recoverInDoubt 'not done', while A's NEW attempt is in its body, a semantically same call is asked about as unfinished", () => {
      const s = seen.recoverNewAttempt;
      expect(s.effectsBeforeB, "A's new attempt landed its effect before B").toBe(1);
      expectAskedAsUnfinished(s.b, s.effectsAfterB, "new attempt after recoverInDoubt 'not done'");
    });

    // ── A6(i): B first, then A's new attempt ──
    it("A6: a person says A did not run, B runs and succeeds, then A's run continues: A's new attempt is asked (B succeeded), effects stay 1", () => {
      const s = seen.bFirstThenA;
      expectRanWithoutQuestion(s.b, s.effectsAfterB, 0, "B after a person's 'it did not run'");
      expect(s.effectsAfterA, `A's new attempt ran its body although B had done the same work: ${show(s.a)}`).toBe(1);
      expect(s.a?.ok && s.a?.interrupts?.length === 1, `A's new attempt must be a question: ${show(s.a)}`).toBe(true);
      expect(reasonOf(s.a), 'A meets B\'s FINAL record: the words for a succeeded call').toMatch(SUCCEEDED_WORDS);
    });

    // ── A3: the answers ──
    it('A3: "yes" to the new question, A still open: B runs (effects 2, by a person\'s decision) and the pair is recorded as different work', () => {
      expectYes(seen.yesOpen, 'yes, A open');
    });
    it('A3 control: "yes" to today\'s question (A succeeded) runs B and records the pair as different work — the answer path this file drives', () => {
      const s = seen.yesControl;
      expect(s.effectsAfterAsked, 'B ran before anyone answered').toBe(1);
      expect(reasonOf(s.asked), show(s.asked)).toMatch(SUCCEEDED_WORDS);
      expect(s.effectsAfterAnswer, '"yes" runs B').toBe(2);
      expect(s.tombsAfterAnswer.length, `today's "different work" record: ${show(s.tombsAfterAnswer)}`).toBe(1);
    });
    it('A3: "yes", then A settled "it ran": the pair\'s "different work" record stays', () => {
      const s = seen.yesThenRan;
      expectYes(s, 'yes, then A ran');
      expect(s.settled, 'declareInDoubtDone must accept the listed call').toBe(true);
      expect(s.tombsAfterSettle, 'settling A must not remove the pair\'s record').toEqual(s.tombsAfterAnswer);
    });
    it('A3: "yes", then A settled "it did not run": the pair\'s "different work" record stays', () => {
      const s = seen.yesThenNotRun;
      expectYes(s, 'yes, then A did not run');
      expect(s.settled, 'declareInDoubtNotDone must accept the listed call').toBe(true);
      expect(s.tombsAfterSettle, 'removing A\'s provisional record must not remove the pair\'s record').toEqual(s.tombsAfterAnswer);
    });
    it('A3: "no" to the new question refuses B: effects stay 1, no "different work" record', () => {
      const s = seen.no;
      expectAskedAsUnfinished(s.asked, s.effectsAfterAsked, "no (B's first turn)");
      expect(s.effectsAfterAnswer, '"no" must not run B').toBe(1);
      expect(s.answered?.ok && (s.answered?.interrupts ?? []).length === 0, `after "no" B's run continues without the call: ${show(s.answered)}`).toBe(true);
      expect(s.tombsAfterAnswer, '"no" writes no "different work" record').toEqual([]);
    });
  });
}

// ── A4: two semantically same calls in one step of one run (in-process, every store) ──
const embed = async (texts: string[]): Promise<number[][]> => texts.map(() => new Array(32).fill(0).map((_, i) => (i === 0 ? 1 : 0)));
const semLimits = (extra: Record<string, unknown> = {}, ttlMs?: number) => ({
  sideEffectDuplicates: { action: 'suspend' as const, scope: 'thread' as const, ...(ttlMs !== undefined ? { ttlMs } : {}), semantic: { embed, embedModelId: 'fake-embed', rules: true as const, ...extra } },
});
const result = (r: any) => ({ ok: true, text: r?.text, interrupts: (r?.interrupts ?? []).map((i: any) => ({ toolName: i.toolName, needs: i.needs, reason: i.reason })) });
const oneCall = (runId: string, ref: string) => createMockModel(async ({ prompt }: any) =>
  countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${runId}`, { ref, amount: 50 }) : finalTextResult('paid'));
const go = (journal: any, tools: any, runId: string, ref: string, extra: Record<string, unknown> = {}) =>
  runDurable({ journal, model: oneCall(runId, ref), tools, limits: semLimits(), runId, prompt: 'pay', threadId: THREAD, resourceId: USER, stopWhen: stepCountIs(6), ...extra } as any);

type InProc = 'memory' | 'sqlite' | 'pg';
async function inProcStore(kind: InProc): Promise<{ journal: any; close(): Promise<void> }> {
  if (kind === 'memory') return { journal: new InMemoryJournal(), close: async () => {} };
  if (kind === 'sqlite') {
    const dir = mkdtempSync(join(tmpdir(), 'gnl-k12-a4-'));
    const s = new SqliteStorage(join(dir, 'gnl.db'));
    return { journal: s.runs, close: async () => { try { await (s as any).close?.(); } catch { /* best effort */ } rmSync(dir, { recursive: true, force: true }); } };
  }
  const name = `k12_a4_${process.pid}_${Date.now().toString(36)}`;
  const s = new PostgresStorage({ connectionString: createDatabaseSync(name) });
  (s as any).pool?.on?.('error', () => {});
  return {
    journal: s.runs,
    close: async () => {
      try { await (s as any).close?.(); } catch { /* best effort */ }
      const admin = helperPool(PG!);
      try { await admin.query(`DROP DATABASE IF EXISTS ${name}`); } finally { await admin.end(); }
    },
  };
}

for (const kind of ['memory', 'sqlite', 'pg'] as const) {
  it.skipIf(kind === 'pg' && !PG)(`A4 (${kind}): two semantically same calls in one step of one run — effects 1, exactly one of the two is asked`, async () => {
    const store = await inProcStore(kind);
    try {
      let n = 0;
      const tools = {
        pay: {
          sideEffect: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] },
          // The two bodies overlap if both are let through: neither has finished when the other starts.
          execute: async () => { n++; await new Promise((r) => setImmediate(r)); await new Promise((r) => setTimeout(r, 5)); return { paid: true }; },
        },
      };
      const model = createMockModel(async ({ prompt }: any) => countToolResults(prompt) === 0
        ? {
          content: [
            { type: 'tool-call', toolCallId: 'call-a4-1', toolName: 'pay', input: JSON.stringify({ ref: A_REF, amount: 50 }) },
            { type: 'tool-call', toolCallId: 'call-a4-2', toolName: 'pay', input: JSON.stringify({ ref: B_REF, amount: 50 }) },
          ],
          finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage: { inputTokens: 1, outputTokens: 1 }, warnings: [],
        }
        : finalTextResult('paid'));
      const r = result(await runDurable({ journal: store.journal, model, tools, limits: semLimits(), runId: `k12-a4-${kind}`, prompt: 'pay', threadId: THREAD, resourceId: USER, stopWhen: stepCountIs(6) } as any));
      expect(n, `both bodies ran: ${show(r)}`).toBe(1);
      expect(r.interrupts.length, `exactly one of the two calls must be asked: ${show(r)}`).toBe(1);
      expect(r.interrupts[0].toolName).toBe('pay');
    } finally { await store.close(); }
  });
}

// ── A1, A5: in-memory ──

/** A tool whose FIRST execution holds inside its body until released; `st.n` counts bodies that ran. */
function holding(opts: Record<string, unknown> = {}) {
  const st = { n: 0 };
  let entered!: () => void; const inBody = new Promise<void>((r) => { entered = r; });
  let release!: () => void; const released = new Promise<void>((r) => { release = r; });
  let holdFirst = true;
  const pay = {
    sideEffect: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] }, ...opts,
    execute: async () => { st.n++; if (holdFirst) { holdFirst = false; entered(); await released; } return { paid: true }; },
  };
  /** Resolves once the first execution is inside its body; fails (instead of hanging) if A's run ended first. */
  const until = (aDone: Promise<unknown>) => Promise.race([
    inBody,
    aDone.then((r) => { throw new Error(`setup: A's run ended without reaching its body: ${show(result(r))}`); }),
  ]);
  return { tools: { pay }, st, until, release };
}

/** A journal whose clock the test moves (`now()` is the store clock every semantic `at` is read with). */
class MovedClockJournal extends InMemoryJournal {
  offset = 0;
  override async now(): Promise<number> { return Date.now() + this.offset; }
}

describe('the provisional semantic record lives while the outcome is open (in-memory)', () => {
  it("A1 (depends on K-1 round 5+, Q6): an idempotent tool whose attempts are exhausted ends in a plain failure — a later semantically same call runs unasked", async () => {
    const journal = new InMemoryJournal();
    const MAX = 3;
    let aBodies = 0; let bBodies = 0;
    const tools = {
      pay: {
        sideEffect: true, idempotent: true, maxRetries: MAX, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] },
        execute: async ({ ref }: any) => { if (ref === A_REF) { aBodies++; throw new Error('provider unavailable'); } bBodies++; return { paid: true }; },
      },
    };
    const a = result(await go(journal, tools, 'k12-a1-a', A_REF));
    expect(a.interrupts, `A's exhausted attempts are a plain failure handed to the model, nobody asked: ${show(a)}`).toEqual([]);
    const b = result(await go(journal, tools, 'k12-a1-b', B_REF));
    expect(b.interrupts, `B was asked about A, whose call ended in a plain failure: ${reasonOf(b)}`).toEqual([]);
    expect(bBodies, "B's body must have run once").toBe(1);
    // The precondition of the ruled cell (K-1 Q6): the attempts were exhausted INSIDE A's step.
    expect(aBodies, `A's attempts inside its step (K-1 Q6: up to maxRetries=${MAX})`).toBe(MAX);
  });

  const judgeLimits = () => semLimits({ judge: {
    complete: async () => 'SAME', judgeModelId: 'jm',
    qualification: { v: 1 as const, fixtureSetId: 'fx', judgeModelId: 'jm', judgePromptVersion: '1', paraphraseRecall: 0.9, nearMissFp: 0.02, paraphrasePairs: 20, nearMissAnswered: 20, passedAt: Date.now() },
  } });
  // A constant `describe` puts both calls on one canonical sentence; the identities differ, so only the judge can join them.
  const JUDGED = { semanticIdentity: { keys: ['ref'], describe: () => 'pay' } };

  it('A5: the judge arm treats a provisional record as a candidate — the question says not finished / may have run', async () => {
    const journal = new InMemoryJournal();
    const limits = judgeLimits();
    const h = holding(JUDGED);
    const aDone = go(journal, h.tools, 'k12-a5j-a', 'coupon code invalid', { limits });
    await h.until(aDone);
    const b = result(await go(journal, h.tools, 'k12-a5j-b', 'discount code not working', { limits }));
    const afterB = h.st.n;
    h.release(); await aDone;
    expectAskedAsUnfinished(b, afterB, 'judge arm over a provisional record');
  });
  it('A5 control: over a FINAL record the same configuration reaches the judge arm and asks with today\'s words', async () => {
    const journal = new InMemoryJournal();
    const limits = judgeLimits();
    const h = holding(JUDGED);
    h.release();
    await go(journal, h.tools, 'k12-a5jc-a', 'coupon code invalid', { limits });
    const b = result(await go(journal, h.tools, 'k12-a5jc-b', 'discount code not working', { limits }));
    expect(h.st.n, 'B ran').toBe(1);
    expect(reasonOf(b), show(b)).toMatch(/^Similar work already succeeded .*identity fields differ/);
  });

  it('A5: the confirm decoration over a provisional record says not finished / may have run, never "already completed"', async () => {
    const journal = new InMemoryJournal();
    const h = holding({ confirm: true });
    // A confirm is the requester's consent, and an answer needs its question: A is asked, then its user says yes.
    const asked = result(await go(journal, h.tools, 'k12-a5c-a', A_REF, { caller: user(USER) }));
    expect(asked.interrupts[0]?.needs, `setup: A's own confirm question: ${show(asked)}`).toBe('confirm');
    const aDone = go(journal, h.tools, 'k12-a5c-a', A_REF, { caller: user(USER), approvals: { [gid('k12-a5c-a')]: true } });
    await h.until(aDone);
    const b = result(await go(journal, h.tools, 'k12-a5c-b', B_REF, { caller: user(USER) }));
    const afterB = h.st.n;
    h.release(); await aDone;
    expect(afterB, "B's body ran before anyone confirmed it").toBe(1);
    expect(b.interrupts.length, show(b)).toBe(1);
    const reason = reasonOf(b);
    expect(reason, 'the confirm question must say the earlier attempt has not finished').toMatch(/not (yet )?finished/i);
    expect(reason, 'the confirm question must say the earlier attempt may have run').toMatch(/may have run/i);
    expect(reason).not.toMatch(/already completed|already succeeded/i);
  });

  it('A5 control: over a FINAL record the same configuration decorates the confirm question with today\'s "already completed" note', async () => {
    const journal = new InMemoryJournal();
    const h = holding({ confirm: true });
    const asked = result(await go(journal, h.tools, 'k12-a5cc-a', A_REF, { caller: user(USER) }));
    expect(asked.interrupts[0]?.needs, `setup: A's own confirm question: ${show(asked)}`).toBe('confirm');
    h.release();
    const a = result(await go(journal, h.tools, 'k12-a5cc-a', A_REF, { caller: user(USER), approvals: { [gid('k12-a5cc-a')]: true } }));
    expect(a.text, show(a)).toBe('paid');
    const b = result(await go(journal, h.tools, 'k12-a5cc-b', B_REF, { caller: user(USER) }));
    expect(h.st.n).toBe(1);
    expect(reasonOf(b), show(b)).toMatch(/ALREADY COMPLETED/);
  });

  const TTL = 60_000;
  it('A5: ttlMs counts from the attempt\'s start while provisional — inside the window a semantically same call is asked', async () => {
    const journal = new MovedClockJournal();
    const h = holding();
    const aDone = go(journal, h.tools, 'k12-a5t1-a', A_REF, { limits: semLimits({}, TTL) });
    await h.until(aDone);
    journal.offset = TTL - 5_000;
    const b = result(await go(journal, h.tools, 'k12-a5t1-b', B_REF, { limits: semLimits({}, TTL) }));
    const afterB = h.st.n;
    h.release(); await aDone;
    expectAskedAsUnfinished(b, afterB, 'inside the window from the attempt\'s start');
  });
  it('A5: ttlMs counts from the attempt\'s start while provisional — past the window a semantically same call runs unasked', async () => {
    const journal = new MovedClockJournal();
    const h = holding();
    const aDone = go(journal, h.tools, 'k12-a5t2-a', A_REF, { limits: semLimits({}, TTL) });
    await h.until(aDone);
    journal.offset = TTL + 5_000;
    const b = result(await go(journal, h.tools, 'k12-a5t2-b', B_REF, { limits: semLimits({}, TTL) }));
    const afterB = h.st.n;
    h.release(); await aDone;
    expect(b.interrupts, `B was asked about a provisional record older than ttlMs: ${reasonOf(b)}`).toEqual([]);
    expect(afterB, "B's body must have run").toBe(2);
  });
  it('A5: once final, ttlMs counts from the success — a repeat inside the window from the success is asked although the attempt started earlier', async () => {
    // A call-mode call's semantic record is the store's side row (B4 S2.2 (c)), its success time the store's clock: the
    // passage of time is written on the store's row (as the store's own tests age a row), not by moving the journal's clock.
    const journal = new InMemoryJournal();
    const h = holding();
    const aDone = go(journal, h.tools, 'k12-a5t3-a', A_REF, { limits: semLimits({}, TTL) });
    await h.until(aDone);
    const aRecord = { kinds: ['sem'] as const, scopeKind: 'thread', scopeId: THREAD, toolName: 'pay' };
    // A succeeds late in the window counted from its start: its provisional record began TTL - 10 s ago.
    expect(await ageSideRows(journal, aRecord, TTL - 10_000, ['at', 'settled_at']), 'setup: A\'s provisional record is on the store').toBe(1);
    h.release();
    const a = result(await aDone);
    expect(a.text, show(a)).toBe('paid');
    // The repeat comes TTL - 10 s after the success: past start + ttl (2 TTL - 20 s ago), inside success + ttl.
    expect(await ageSideRows(journal, aRecord, TTL - 10_000, ['at', 'settled_at']), 'setup: A\'s final record is on the store').toBe(1);
    const c = result(await go(journal, h.tools, 'k12-a5t3-c', B_REF, { limits: semLimits({}, TTL) }));
    expect(h.st.n, 'the repeat inside the window from the success ran its body').toBe(1);
    expect(reasonOf(c), show(c)).toMatch(SUCCEEDED_WORDS);
  });
});
