// Two semantically same side-effect calls in ONE step of one run, whose provisional records become readable
// in the reverse of their date order, must still run once.
//
// The interleaving (forced here, not left to timing):
//   1. Y (the call whose args digest orders LATER) writes its provisional semantic record; its race check
//      lists the records and sees nothing; it heads to its commit.
//   2. X (the other call) writes its record in the SAME millisecond as Y's, so the date ties and the digest
//      breaks the tie: Y orders after X.
//   3. X's race check lists the records and sees Y's: live, provisional, not committed, "later" than X.
//      Before the fix X read that as "the other call yields to me" and skipped it; Y's check had already
//      ended, so Y skipped X's record too, and both bodies ran (effects 2, no question).
// The fix: X waits for Y's check to end, and then X is asked (effects 1, exactly one question).
//
// The sibling: the same order, but Y ends plainly failed (nobody is asked), so its record is removed and X,
// which waited for Y's check, finds nothing to yield to and runs: one payment lands, no question.
// Y's check ends with its commit, BEFORE its body; X, still waiting, then reads again. Were that read made while Y is
// in its body, X would meet a committed record whose outcome is open and be asked, as it should. The sibling is about
// the record being REMOVED, so X's reads after its race check are held until Y's record is gone: without that hold
// the case was a race between X's poll and Y's body (red on a loaded CI runner, 23 Dec 2026: one body, X asked).
//
// Stores: in-memory and a SQLite file always; Postgres when GNL_PG_URL names a server (as A4 does).
// PROPOSED SURFACE: none beyond today's API.
import { it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stepCountIs } from 'ai';
import { createDatabaseSync, helperPool } from '../../../test/support/pg-admin.js';
import { InMemoryJournal } from '../src/journal.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import { exactTime } from '../src/store/time.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { runDurable, ToolDidNotRunError } from '../src/index.js';
import { createMockModel, finalTextResult, countToolResults } from './mock.js';
import { THREAD, USER, A_REF, B_REF, PG } from './semantic-in-doubt/harness.js';

const embed = async (texts: string[]): Promise<number[][]> => texts.map(() => new Array(32).fill(0).map((_, i) => (i === 0 ? 1 : 0)));
const semLimits = () => ({ sideEffectDuplicates: { action: 'suspend' as const, scope: 'thread' as const, semantic: { embed, embedModelId: 'fake-embed', rules: true as const } } });
const latch = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };

type Kind = 'memory' | 'sqlite' | 'pg';
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) { try { await c(); } catch { /* best effort */ } } });

async function store(kind: Kind): Promise<any> {
  if (kind === 'memory') return new InMemoryJournal();
  if (kind === 'sqlite') {
    const dir = mkdtempSync(join(tmpdir(), 'gnl-two-same-'));
    const s = new SqliteStorage(join(dir, 'gnl.db'));
    cleanups.push(async () => { try { await (s as any).close?.(); } catch { /* best effort */ } rmSync(dir, { recursive: true, force: true }); });
    return s.runs;
  }
  const name = `two_same_${process.pid}_${Date.now().toString(36)}`;
  const s = new PostgresStorage({ connectionString: createDatabaseSync(name) });
  (s as any).pool?.on?.('error', () => {});
  cleanups.push(async () => {
    try { await (s as any).close?.(); } catch { /* best effort */ }
    const admin = helperPool(PG!);
    try { await admin.query(`DROP DATABASE IF EXISTS ${name}`); } finally { await admin.end(); }
  });
  return s.runs;
}

/**
 * Runs the two calls with the forced order. `ySettles` is how Y's attempt ends: its body succeeds (its record is
 * committed) or throws plainly (its record is removed). Y's settle is held until X's race check has listed.
 */
async function forced(kind: Kind, ySettles: 'succeeds' | 'fails') {
  const journal = await store(kind);
  const sc = await scopeOf(journal, 'two-same-calls');
  const tc: any = sc.store.toolCalls;
  const e = engineOf(sc.store) as SqlEngine;
  const d = e.dialect;

  const yCheckEnded = latch(); // Y reached its settle: its race scan is over
  const xWritten = latch();
  const xRaceListed = latch();
  const yRemoved = latch();
  let xWrittenFlag = false; let xRaceListedFlag = false;
  void xWritten.p.then(() => { xWrittenFlag = true; });
  let yHash: string | undefined; let xHash: string | undefined; let yAt: any;

  // Which call reaches its write first is not fixed (on Postgres the second call often does): both are held until
  // both have come, and Y is the one whose digest orders later, whichever came first.
  const write = tc.writeSemProvisional.bind(tc);
  const arrived: string[] = []; const bothArrived = latch();
  tc.writeSemProvisional = async (i: any) => {
    const h: string = i.draft.argsHash;
    arrived.push(h);
    if (arrived.length === 2) { [xHash, yHash] = [...arrived].sort(); bothArrived.open(); }
    await bothArrived.p;
    if (h === yHash) { const r = await write(i); yAt = r?.at; return r; }
    await yCheckEnded.p; // X's record does not exist before Y's race scan is over
    const r = await write(i);
    // The two writes land in one millisecond (as on a host where both are in one tick, or on Postgres where a
    // write's date is its transaction's start): X's record carries Y's date, and the digest breaks the tie.
    await e.query(`UPDATE ${d.table('call_claims')} SET ${d.id('at')} = $1 WHERE ${d.id('kind')} = 'sem' AND ${d.id('at')} = $2`, [yAt.raw, r.at.raw]);
    xWritten.open();
    return { at: exactTime(yAt.family, yAt.raw) };
  };
  const list = tc.listSemRows.bind(tc);
  tc.listSemRows = async (i: any) => {
    // A read after X's race check, in the sibling: made once Y's record is gone (see the header).
    if (ySettles === 'fails' && xRaceListedFlag) await yRemoved.p;
    const afterXWrote = xWrittenFlag;
    const r = await list(i);
    if (afterXWrote) { xRaceListedFlag = true; xRaceListed.open(); }
    return r;
  };
  const isY = (hash: string) => hash === yHash;
  const commit = tc.commitSemProvisional.bind(tc);
  tc.commitSemProvisional = async (i: any) => {
    if (isY(i.argsHash)) { yCheckEnded.open(); await xRaceListed.p; }
    return commit(i);
  };
  const remove = tc.removeSemProvisional.bind(tc);
  tc.removeSemProvisional = async (i: any) => {
    if (ySettles === 'fails' && isY(i.argsHash)) {
      yCheckEnded.open(); await xRaceListed.p;
      try { return await remove(i); } finally { yRemoved.open(); }
    }
    return remove(i);
  };

  let bodies = 0; let paid = 0; const paidRefs: string[] = [];
  const tools = {
    pay: {
      sideEffect: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] },
      execute: async ({ ref }: any) => {
        bodies++;
        await new Promise((r) => setImmediate(r));
        if (ySettles === 'fails' && ref === A_REF) throw new ToolDidNotRunError('provider unavailable');
        paid++; paidRefs.push(ref);
        return { paid: true };
      },
    },
  };
  // Y is the call whose digest orders later; with these arguments that is A_REF's (asserted below through who ran).
  const model = createMockModel(async ({ prompt }: any) => countToolResults(prompt) === 0
    ? {
      content: [
        { type: 'tool-call', toolCallId: 'call-two-same-1', toolName: 'pay', input: JSON.stringify({ ref: A_REF, amount: 50 }) },
        { type: 'tool-call', toolCallId: 'call-two-same-2', toolName: 'pay', input: JSON.stringify({ ref: B_REF, amount: 50 }) },
      ],
      finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage: { inputTokens: 1, outputTokens: 1 }, warnings: [],
    }
    : finalTextResult('done'));
  const r: any = await runDurable({ journal, model, tools, limits: semLimits(), runId: `two-same-${kind}-${ySettles}`, prompt: 'pay', threadId: THREAD, resourceId: USER, stopWhen: stepCountIs(6) } as any);
  const records = await list({ ...sc.at, threadId: THREAD, toolName: 'pay' });
  return { r, bodies, paid, paidRefs, records, yHash, xHash };
}

for (const kind of ['memory', 'sqlite', 'pg'] as const) {
  it.skipIf(kind === 'pg' && !PG)(`(${kind}) two same calls whose records become readable out of date order: one runs, the other is asked, its record is gone`, async () => {
    const { r, bodies, paidRefs, records, yHash, xHash } = await forced(kind, 'succeeds');
    expect(yHash !== undefined && xHash !== undefined && yHash > xHash, 'setup: both calls reached their write, Y orders later').toBe(true);
    expect(bodies, 'the two bodies must not both run').toBe(1);
    expect((r.interrupts ?? []).length, 'exactly one of the two calls must be asked').toBe(1);
    expect(r.interrupts[0].toolName).toBe('pay');
    // Y ran and committed its record; X was asked, so its record is gone.
    expect(records.length, 'the asked call must leave no semantic record').toBe(1);
    expect(records[0].state).toBe('succeeded');
    expect(paidRefs, 'Y is the call that ran').toEqual([A_REF]);
  }, 60_000);

  it.skipIf(kind === 'pg' && !PG)(`(${kind}) same order, Y ends plainly failed and its record is removed: X, which waited for Y's check, runs unasked`, async () => {
    const { r, bodies, paid, paidRefs, records, yHash, xHash } = await forced(kind, 'fails');
    expect(yHash !== undefined && xHash !== undefined && yHash > xHash, 'setup: both calls reached their write, Y orders later').toBe(true);
    expect(bodies, 'Y failed once and X ran once').toBe(2);
    expect(paid, 'exactly one payment lands (X)').toBe(1);
    expect((r.interrupts ?? []).length, 'nobody is asked').toBe(0);
    expect(records.length, 'only the record of the call that ran stays').toBe(1);
    expect(records[0].state).toBe('succeeded');
    expect(paidRefs, 'X is the call that ran').toEqual([B_REF]);
  }, 60_000);
}
