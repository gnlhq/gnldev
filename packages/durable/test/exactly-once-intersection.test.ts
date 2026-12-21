// INTERSECTION VERIFICATION (integration agent): do I (4.1 model-claim + 4.4 stream-checkpoint),
// J (4.2 run-lock fencing) and K (4.3 tool retry/side-effect gating) TOGETHER, in a realistic
// crash/resume flow, still not break EXACTLY-ONCE? Two scenarios:
//
//  A) REAL process-kill + run-level lock: the child process runs the side-effect tool successfully
//     (I: model claim write-ahead + succeeded), then crashes HARD (the lock is NEVER released —
//     J's fencing must kick in). The parent takes over via the same SQLite file after the TTL and
//     resumes → the tool's charge must remain EXACTLY 1, the lock fencing token must change (a real
//     takeover), and after resume the lock must be released cleanly (NO permanent deadlock).
//
//  B) In-process "payment gateway error + operator answer" flow: a sideEffect:true tool THROWS on
//     the first attempt (R12: a side-effecting body that throws is an unknown outcome — the outcome
//     question, OutcomeUnknownError). The run does not finish normally — the sentinel halts the
//     loop and runDurable THROWS OutcomeUnknownError (previously the AI SDK swallowed the
//     error and the model would finish with "ordinary" text → the model could produce a NEW
//     toolCallId and slip past the guard). An approval does not answer the question. The operator
//     answers "it did not happen" (declareInDoubtNotDone) and resumes (SAME runId) → this
//     time the tool
//     ACTUALLY runs and SUCCEEDS (exactly-once: the total real charge is exactly 1). Throughout the
//     run, M4 lock (J) wraps it. Because the run stops on the question before the model's next step is
//     journaled, no stale step text is replayed in run2 (the old failed-then-approved flow had one).
import { describe, it, expect, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tool, stepCountIs } from 'ai';
import { z } from 'zod';
import { runDurable } from '../src/run.js';
import { acquireRunLock } from '../src/run-lock.js';
import { OutcomeUnknownError } from '../src/errors.js';
import { declareInDoubtNotDone } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { InMemoryJournal } from '../src/journal.js';
import { createMockModel } from './mock.js';
import { readModelStep, readToolEntry } from './store-seed.js';
import { mintCallId } from '../src/call-identity.js';
import { spawnFixtureEnv } from './fixtures/watchdog.js';
import { runLockRow } from './fixtures/run-lock-row.js';

const here = dirname(fileURLToPath(import.meta.url));
const tsxBin = join(here, '..', '..', '..', 'node_modules', '.bin', 'tsx');
const childScript = join(here, 'fixtures', 'crash-run-lock.ts');

describe('INTERSECTION — I (model-claim) + J (lock fencing) + K (tool retry): real crash/resume', () => {
  // 60s, above the child's own 50s spawnSync bound — otherwise the 30s default fires first and the
  // subprocess guard is unreachable. Same ordering as multi-process-race.test.ts.
  it('child (holding lock) crashes hard → parent takes over via fencing after TTL → charge EXACTLY 1, lock clean', { timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gnl-durable-intersect-'));
    const dbPath = join(dir, 'runs.db');
    const sePath = join(dir, 'charges.txt');
    const runId = 'order-intersect';
    try {
      // Run 1 — child process: acquires the lock (ttl=150ms), performs the charge (succeeded), then process.exit(1).
      // process.exit does NOT run the finally block → the lock stays 'alive' in the journal (owner=child).
      const child = spawnSync(tsxBin, [childScript, dbPath, sePath, runId, '150'], { encoding: 'utf8', timeout: 50_000, env: spawnFixtureEnv() });
      // See process-kill.test.ts: a timed-out child comes back as `status: null`, which slips past a
      // bare `not.toBe(0)` and reads as a crash. Reachable since the ceiling went to 60s.
      expect(child.error, 'the child did not exit on its own — spawnSync gave up on it').toBeUndefined();
      expect(typeof child.status).toBe('number');
      expect(child.status).not.toBe(0); // really crashed
      expect(Number(readFileSync(sePath, 'utf8'))).toBe(1); // the charge happened once (BEFORE the crash)

      const b = new SqliteStorage(dbPath);

      // Does the lock still appear owned by 'child' after the crash? (real crash → release never ran)
      const lockAfterCrash = await runLockRow(b.runs, runId);
      expect(lockAfterCrash?.owner).toBe('child');

      // Model step 1's claim (AFTER the charge, AT the moment of the crash) must remain 'running' — the crash is VISIBLE (I).
      const claim1 = await readModelStep(b.runs, runId, 1);
      expect(claim1?.state).toBe('running');

      // spawnSync itself (process start/end) typically takes much longer than the lock TTL (150ms)
      // (see process-kill.test.ti ~500ms) — but wait until the TTL expires anyway, to be safe.
      const remaining = (lockAfterCrash?.expiresMs ?? 0) - Date.now();
      if (remaining > 0) await new Promise((r) => setTimeout(r, remaining + 20));

      // Parent — resumes with the SAME file + runId, with a NEW lock owner (representing a real "new process").
      const chargeCard = tool({
        description: 'charge',
        inputSchema: z.object({ amount: z.number() }),
        sideEffect: true,
        maxRetries: 5,
        execute: async ({ amount }) => {
          const n = Number(readFileSync(sePath, 'utf8')) || 0;
          writeFileSync(sePath, String(n + 1));
          return { charged: amount };
        },
      } as any);
      const model = createMockModel(async ({ prompt }: any) => {
        const done = (prompt ?? []).filter((m: any) => m.role === 'tool').length;
        if (done === 0) return { content: [{ type: 'tool-call', toolCallId: 'call-charge', toolName: 'chargeCard', input: JSON.stringify({ amount: 20 }) }], finishReason: 'tool-calls', usage: {}, warnings: [] };
        return { content: [{ type: 'text', text: 'Charged.' }], finishReason: 'stop', usage: {}, warnings: [] };
      });

      const res = await runDurable({
        runId,
        journal: b.runs,
        model,
        tools: { chargeCard },
        prompt: 'charge',
        stopWhen: stepCountIs(6),
        lock: { owner: 'parent', ttlMs: 5000 },
      } as any);

      // EXACTLY-ONCE: DESPITE the crash + fencing takeover + retry-gating, the charge remained EXACTLY 1.
      expect(Number(readFileSync(sePath, 'utf8'))).toBe(1);
      expect(res.text).toContain('Charged');

      // Fencing really took over (the parent got in: the child's row was taken over, its token is invalid), and the
      // resume finished normally → runDurable's finally released the lock CLEANLY (its row deleted).
      expect(await runLockRow(b.runs, runId)).toBeUndefined();

      // Model claim step1 is now 'succeeded' (it ran again during resume and SUCCEEDED).
      const claim1After = await readModelStep(b.runs, runId, 1);
      expect(claim1After?.state).toBe('succeeded');

      // NO permanent deadlock: the released lock can immediately be acquired by someone else.
      const nextLock = await acquireRunLock(b.runs, runId, 'someone-else', 5000);
      expect(nextLock).not.toBeNull();
      await nextLock!.release();

      await b.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('INTERSECTION — I (model-claim divergence) + J (lock) + K (approval-gated retry): no crash, approval flow', () => {
  it('sideEffect tool throws → the run stops on the outcome question → an approval does not answer it → "it did not happen" re-runs it: exactly 1 real charge (total always 1)', async () => {
    const journal = new InMemoryJournal();
    const runId = 'combo-approval';
    let charges = 0;
    let attempt = 0;

    const paymentTool = {
      description: 'payment',
      sideEffect: true,
      maxRetries: 5,
      execute: async ({ amount }: { amount: number }) => {
        attempt++;
        if (attempt === 1) throw new Error('gateway-timeout'); // FIRST attempt: fails WITHOUT a real charge occurring
        charges++; // only a SUCCESSFUL attempt produces a real side effect
        return { charged: amount };
      },
    };

    // Model: if there is no tool result yet → tool-call. If a tool result EXISTS (regardless of
    // success or error, the AI SDK adds it to the prompt with the 'tool' role) → finishes with a
    // completion text (realistic: the model does NOT itself TRIGGER a retry in one go; the operator
    // resumes with approval).
    function makeModel() {
      return createMockModel(async ({ prompt }: any) => {
        const toolMsg = (prompt ?? []).find((m: any) => m.role === 'tool');
        if (!toolMsg) {
          return {
            content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'paymentTool', input: JSON.stringify({ amount: 50 }) }],
            finishReason: 'tool-calls' as const,
            usage: {},
            warnings: [],
          };
        }
        const out = toolMsg.content?.[0]?.output;
        const isError = out?.type === 'error-text' || out?.type === 'error-json';
        return {
          content: [{ type: 'text', text: isError ? 'Waiting for approval (payment failed).' : 'Payment completed.' }],
          finishReason: 'stop' as const,
          usage: {},
          warnings: [],
        };
      });
    }

    // Run 1: the side-effecting tool THROWS on its first attempt (no real charge). R12: that is an unknown
    // outcome — the run stops on the outcome question and runDurable rejects with OutcomeUnknownError.
    const run = (owner: string, extra: Record<string, unknown> = {}) => runDurable({
      runId,
      journal,
      model: makeModel(),
      tools: { paymentTool },
      prompt: 'pay',
      stopWhen: stepCountIs(4),
      lock: { owner, ttlMs: 5000 },
      ...extra,
    } as any);
    await expect(run('r1')).rejects.toThrow(OutcomeUnknownError);
    expect(charges).toBe(0); // the first attempt failed WITHOUT creating a charge
    const toolKey = `${runId}:tool:${mintCallId('call-1', runId, 0, 0)}`;
    const toolRec1 = await readToolEntry(journal, runId, toolKey);
    expect(toolRec1?.status).toBe('failed');
    expect(toolRec1?.attempts).toBe(1);

    // Did the lock release cleanly at the end of run1? (the throw path → finally release)
    expect(await runLockRow(journal, runId)).toBeUndefined();

    // Run 2a — no answer yet: the question is asked again, WITH or WITHOUT an approval (an approval is no
    // answer). The sentinel halts the loop — the model can never get to a turn where it circumvents the
    // guard — the charge is still 0, attempts UNCHANGED (the question never counts as an attempt).
    await expect(run('r2a')).rejects.toThrow(OutcomeUnknownError);
    await expect(run('r2a2', { approvals: { [mintCallId('call-1', runId, 0, 0)]: true } })).rejects.toThrow(OutcomeUnknownError);
    expect(charges).toBe(0);
    const toolRecBlocked = await readToolEntry(journal, runId, toolKey);
    expect(toolRecBlocked?.status).toBe('failed');
    expect(toolRecBlocked?.attempts).toBe(1); // the question never wrote an attempt to the journal
    // J: even on the throw path, the lock was released cleanly via finally (no permanent deadlock).
    expect(await runLockRow(journal, runId)).toBeUndefined();

    // The operator answers "it did not happen" (declareInDoubtNotDone) — the one deliberate re-run.
    expect(await declareInDoubtNotDone(journal, { runId, key: toolKey, status: 'failed', attempts: 1, record: toolRecBlocked }, { by: 'operator' })).toBe(true);

    // Run 2b — the answer is given + replay:'strict' (let's also observe I's divergence detector).
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res2b = await runDurable({
      runId,
      journal,
      model: makeModel(),
      tools: { paymentTool },
      prompt: 'pay',
      stopWhen: stepCountIs(4),
      replay: 'strict',
      lock: { owner: 'r2b', ttlMs: 5000 },
    } as any);

    // EXACTLY-ONCE — the core guarantee: the approved retry produced the real charge EXACTLY 1 time
    // (the first failed attempt made no charge at all; the approved 2nd attempt made exactly 1; no
    // matter HOW MANY more times the run is invoked, it is now 'succeeded' → it never runs again).
    expect(charges).toBe(1);
    expect(attempt).toBe(2); // total real execute calls: 1 failed + 1 succeeded
    const toolRecFinal = await readToolEntry(journal, runId, `${runId}:tool:${mintCallId('call-1', runId, 0, 0)}`);
    expect(toolRecFinal?.status).toBe('succeeded');

    // The run stopped on the question BEFORE the model's step after the tool, so nothing stale was journaled:
    // the model sees the real (successful) tool result — the stale-replay limit of the old failed-then-approved
    // flow no longer applies, and `replay:'strict'` has no divergence to warn about.
    expect(res2b.text).toContain('Payment completed.');
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();

    // Lock (J): run2b also finished normally → released cleanly; none of the 3 consecutive different
    // owners (r1/r2a/r2b) CAUSED a permanent deadlock.
    expect(await runLockRow(journal, runId)).toBeUndefined();
  });
});
