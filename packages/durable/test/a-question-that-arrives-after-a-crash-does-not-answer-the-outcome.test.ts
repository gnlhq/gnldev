// Ruling R1 (K-1, round 2): a call that carries a dead attempt owes the OUTCOME question ("did its effect
// happen?") before any other question may be asked or any approval may count.
//
// The scenario the round-1 tests did not build: the question arrives AFTER the crash. `pay` runs with no
// question at all, lands its effect, and its process is SIGKILLed before the result is journaled. Then
// something changes before a healthy process takes over — the run becomes tainted (untrusted content
// reached it), a guard starts asking about payments, the tool is redeployed with `confirm: true`, or another
// run of the same conversation pays the same order (the thread's repeat question). The takeover meets that
// gate over the dead attempt. Measured on the branch (verifier, `.verify/me/h1.out`, `h3.out`): when the tool
// has a recover() that throws or answers in a shape gnl cannot read, the taint gate writes ITS question over
// the dead attempt; approving it runs the call again (2 rows, run completed); denying it records the call
// as `denied` ("it did NOT run") although the effect happened.
//
// A third form of the same state: a journal written by 0.18, where the gate question already sits over the
// dead attempt (0.18 had no outcome question). It is built here by writing the records exactly as 0.18
// writes them — they were captured from a 0.18 (`main` @ 7cfef901) process run against Postgres; see
// outcome-unknown/journal-018-gate-over-dead-attempt.json — and then approved by this version.
//
// Each case: one effect, the run not over, the call listed in `pendingWork(...).inDoubt` (what `gnl pending`
// reads), not offered as an ordinary approval, and never recorded as `denied`.
//
// PROPOSED SURFACE: none beyond round 1 (outcome-unknown/harness.ts): the open outcome question is read from
// the store — `pendingWork(journal).inDoubt` lists the call; `awaitingApproval` does not.
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { helperPool } from '../../../test/support/pg-admin.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { runKeys, toJournal } from '../src/index.js';
import { readToolEntry } from './store-seed.js';
import { PG_BASE, TERMINAL, freshDb, observe, runProcess, type Db } from './outcome-unknown/harness.js';
import { restore018Upgraded, type Legacy018Tables } from './legacy-018-pg.js';

const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'outcome-unknown-late-gate-worker.ts');
const EFFECTS = 'outcome_unknown_late_gate_effects';

type Gate = 'taint' | 'guard' | 'confirm' | 'duplicate';
type Recover = 'none' | 'throw' | 'bad';

const dbs: Db[] = [];
afterEach(() => { dbs.splice(0).forEach((d) => d.drop()); });

let seq = 0;
function turn(db: Db, o: { runId: string; gate: Gate; gateActive: boolean; recover: Recover; crash?: 'after' | 'none'; approvals?: Record<string, boolean>; threadId?: string }) {
  const result = join(db.dir, `late-gate-${seq++}.json`);
  return runProcess(WORKER, { db: db.url, result, crash: 'none', ...o }, result);
}

async function effectsOf(db: Db, runId: string): Promise<number> {
  const pool = helperPool(db.url);
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS ${EFFECTS} (id bigserial PRIMARY KEY, run text NOT NULL, pid int NOT NULL)`);
    return Number((await pool.query(`SELECT count(*)::int AS n FROM ${EFFECTS} WHERE run = $1`, [runId])).rows[0].n);
  } finally { await pool.end(); }
}

async function toolRecord(db: Db, key: string): Promise<any> {
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  // A call's record is the store's (`tool_calls`): the run's entry of the call, read as the engine reads it.
  try { return await readToolEntry(toJournal(storage.runs) as never, key.split(':tool:')[0]!, key); } finally { await storage.close?.().catch(() => {}); }
}

/** One effect, never recorded as "it did not run", the run not over, the outcome question open — and no ordinary question offered over it. */
async function expectTheOutcomeQuestionOpen(db: Db, runId: string, callId: string, what: string) {
  expect(await effectsOf(db, runId), `${what}: the dead attempt's call ran again — a question asked after the crash answered "did it already run?"`).toBe(1);
  const rec = await toolRecord(db, runKeys.tool(runId, callId));
  expect(rec?.status, `${what}: the call is recorded as '${rec?.status}' — a refusal said "it did NOT run" about a call whose effect may have happened`).not.toBe('denied');
  const seen = await observe(db, runId);
  expect(TERMINAL.has(String(seen.status)), `${what}: the run must wait on the outcome question, but the run list says '${seen.status}'`).toBe(false);
  const call = seen.pending.inDoubt.find((c) => c.runId === runId && c.toolCallId === callId);
  expect(call, `${what}: gnl pending must list the call in doubt; inDoubt=${JSON.stringify(seen.pending.inDoubt.map((c) => [c.runId, c.toolCallId]))} awaitingApproval=${JSON.stringify(seen.pending.awaitingApproval.map((a) => [a.runId, a.toolCallId]))}`).toBeDefined();
  expect(seen.pending.awaitingApproval.filter((a) => a.runId === runId).map((a) => a.toolCallId), `${what}: an ordinary approval question is open over a call whose outcome is unknown`).toEqual([]);
}

/**
 * The dead attempt, then the late gate. Returns what the takeover asked (if anything) and the id a caller
 * would answer: the gate's question when one was asked, else the call itself.
 */
async function crashThenLateGate(gate: Gate, recover: Recover) {
  const db = freshDb(); dbs.push(db);
  const runId = `late-${gate}-${recover}`;
  const threadId = gate === 'duplicate' ? 'conversation-1' : undefined;
  const died = await turn(db, { runId, gate, gateActive: false, recover, crash: 'after', threadId });
  expect(died.signal, `setup: the first attempt is SIGKILLed after its effect: ${died.stderr.slice(-300)}`).toBe('SIGKILL');
  expect(await effectsOf(db, runId), 'setup: one effect landed').toBe(1);
  if (gate === 'duplicate') {
    // Another run of the same conversation pays the same order (answering its own repeat question if it
    // is asked one): the thread now holds a repeat of this work.
    const other = `${runId}-other`;
    let approvals: Record<string, boolean> = {};
    for (let i = 0; i < 3; i++) {
      const t = await turn(db, { runId: other, gate, gateActive: true, recover: 'none', threadId, approvals });
      const asked: string | undefined = t.result?.interrupts?.find((x: any) => !(x.toolCallId in approvals))?.toolCallId;
      if (!asked) break;
      approvals = { ...approvals, [asked]: true };
    }
    expect(await effectsOf(db, other), 'setup: the other run of the conversation paid').toBe(1);
  }
  const takeover = await turn(db, { runId, gate, gateActive: true, recover, threadId });
  const seen = await observe(db, runId);
  const asked: string | undefined = takeover.result?.interrupts?.[0]?.toolCallId
    ?? seen.pending.inDoubt.find((c) => c.runId === runId)?.toolCallId
    ?? seen.pending.awaitingApproval.find((a) => a.runId === runId)?.toolCallId;
  expect(asked, `setup: the takeover neither asked nor left the call listed: ${JSON.stringify(takeover.result)}`).toBeDefined();
  return { db, runId, threadId, asked: asked! };
}

const GATES: Gate[] = ['taint', 'guard', 'confirm', 'duplicate'];
const RECOVERS: Recover[] = ['none', 'throw', 'bad'];

describe.skipIf(!PG_BASE)('a question that arrives after a crash is not the answer to whether the effect happened', () => {
  for (const gate of GATES) {
    for (const recover of RECOVERS) {
      const how = recover === 'none' ? 'no recover()' : recover === 'throw' ? 'a recover() that throws' : 'a recover() that answers in an unreadable shape';
      it(`${gate} · ${how}: approving the question the takeover meets, twice, leaves one effect and the outcome question open`, { timeout: 120_000 }, async () => {
        const { db, runId, threadId, asked } = await crashThenLateGate(gate, recover);
        for (let i = 0; i < 2; i++) await turn(db, { runId, gate, gateActive: true, recover, threadId, approvals: { [asked]: true } });
        await expectTheOutcomeQuestionOpen(db, runId, asked, `${gate}/${recover}/approved`);
      });
    }
    it(`${gate} · a recover() that throws: DENYING the question the takeover meets does not record the call as "it did not run"`, { timeout: 120_000 }, async () => {
      const { db, runId, threadId, asked } = await crashThenLateGate(gate, 'throw');
      await turn(db, { runId, gate, gateActive: true, recover: 'throw', threadId, approvals: { [asked]: false } });
      await expectTheOutcomeQuestionOpen(db, runId, asked, `${gate}/throw/denied`);
    });
  }

  it('a journal written by 0.18 with the taint question already over the dead attempt: approving it on this version leaves one effect and the outcome question open', { timeout: 120_000 }, async () => {
    const db = freshDb(); dbs.push(db);
    const fixture = JSON.parse(readFileSync(join(here, 'outcome-unknown', 'journal-018-gate-over-dead-attempt.json'), 'utf8')) as {
      runId: string; asked: string; effects: number; tables: Record<string, unknown[]>;
    };
    // The effect 0.18 landed (a table of the test's own), then the rows exactly as 0.18 left them: 0.18's own storage makes its tables
    // (`write018Postgres`), the capture goes in, today's `upgrade()` runs.
    const pool = helperPool(db.url);
    try {
      await pool.query(`CREATE TABLE IF NOT EXISTS ${EFFECTS} (id bigserial PRIMARY KEY, run text NOT NULL, pid int NOT NULL)`);
      for (let i = 0; i < fixture.effects; i++) await pool.query(`INSERT INTO ${EFFECTS} (run, pid) VALUES ($1, 0)`, [fixture.runId]);
    } finally { await pool.end(); }
    await restore018Upgraded(db.url, { tables: fixture.tables as Legacy018Tables });
    expect(await effectsOf(db, fixture.runId), 'setup: the effect 0.18 landed').toBe(1);
    for (let i = 0; i < 2; i++) await turn(db, { runId: fixture.runId, gate: 'taint', gateActive: false, recover: 'none', approvals: { [fixture.asked]: true } });
    await expectTheOutcomeQuestionOpen(db, fixture.runId, fixture.asked, '0.18 journal/taint/approved');
  });
});
