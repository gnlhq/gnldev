// Ruling Q6 (K-1, answered by the product owner 2026-11-15, points 1-5): a tool declared `idempotent: true` whose
// body throws is attempted again BY THE ENGINE, inside the same step, at once, with the same idempotency key, up to
// `maxRetries` attempts in total (engine default DEFAULT_MAX_RETRIES = 3), before anything is handed to the model.
// Every attempt is visible as it happens. The model is told at the end of the step. A process that dies during the
// attempts has them continued after takeover within the same `maxRetries` (same key). `ToolDidNotRunError` and
// `recover()` keep their meaning.
//
// Where the claim lives, and why each part runs where it does:
//  - Points 1, 2, 3 and 5 are about ONE step's behaviour (how many bodies run inside one `runDurable` call, what the
//    model's next prompt holds, what is emitted per attempt, what a sibling kind does). Nothing in them crosses a
//    process boundary, so they run in-process on `InMemoryStorage` / `InMemoryJournal`.
//  - Point 4 is about a process that dies between attempts: a real process, real Postgres (GNL_PG_URL), a real
//    SIGKILL of the exact pid (fixtures/an-idempotent-tool-attempts-worker.ts). Gated with describe.skipIf.
//
// PROPOSED SURFACE (point 2 of the ruling, the smallest shape in the repo's vocabulary; nothing beyond it):
//   - ONE new run-event kind, `tool-attempt`, beside the existing `tool-call` / `tool-result` / `tool-error` kinds
//     of the run's event log (event-codec.ts `encodePart`, read with `readRunEvents`):
//         { kind: 'tool-attempt', data: { toolCallId, toolName, attempt, error? } }
//     one event per attempt, written as the attempt ends; `attempt` is 1-based; `error` (ErrorData, as in
//     `tool-error`) is present for a failed attempt and absent for the one that succeeded. No existing kind fits:
//     `tool-error` is the call's FINAL error and `tool-result` its final result, and both exist once per call.
//     Ruling sentence: "one run event per attempt (attempt number, the error of the failed one) on the run's event
//     stream / trace".
//   - the call's terminal record carries `attempts` (the count of attempts made; today the field exists on
//     `failed` / `running` / `suspended` records only), so a succeeded call after 3 attempts reads `attempts: 3`.
//     Ruling sentence: "the attempt count on the call's record".
//   - (architect V1) "succeeded on attempt N" is its OWN note, always on (no `replayDisclosure`), carried by the NEXT
//     model step's instructions addendum - the transport `withReplayDisclosure` (run.ts) uses: a head `system` message of
//     the prompt - naming the tool, the call and the attempt number, emitted only when the call took more than one
//     attempt and derived from the record's `attempts` (so a continuation after a kill says the same). The tool result
//     part stays byte-identical to a first-attempt success.
//   - (architect V2) the in-step retry applies to ToolDidNotRunError: up to maxRetries, then a plain failure marked
//     `didNotRun`, no question. (V3) recover() is asked before every attempt after the first, with the same key:
//     {done:true, output} ends the call (no further body); {done:false}, a throw, or an unreadable answer run the body;
//     the end state is the same with or without a process death between attempts.
import { describe, it, expect, afterEach, vi, beforeAll } from 'vitest';
import { z } from 'zod';
import { readToolEntry } from './store-seed.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  InMemoryStorage, InMemoryJournal, DetachedRuns, runDurable, streamDurable, gnlTool, pendingWork, readRunEvents, runKeys, mintCallId, ToolDidNotRunError,
  type Journal,
} from '../src/index.js';
import { helperPool } from '../../../test/support/pg-admin.js';
import { PG_BASE, freshDb, runProcess, observe, type Db } from './outcome-unknown/harness.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

/** The engine default for a tool that declares no `maxRetries` (durable-tool.ts DEFAULT_MAX_RETRIES). */
const DEFAULT_MAX_RETRIES = 3;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const fin = (u: string) => ({ unified: u, raw: u });

/** What the model's prompt held for the tool: every tool-result part, in order (name, output). */
type SeenResult = { toolName: string; output: any };
const resultsIn = (prompt: any[]): SeenResult[] => (prompt ?? [])
  .filter((m: any) => m.role === 'tool').flatMap((m: any) => (Array.isArray(m.content) ? m.content : []))
  .filter((p: any) => p?.type === 'tool-result').map((p: any) => ({ toolName: p.toolName, output: p.output }));

/** The head system text of a prompt (where the instructions addendum, and so the attempt note, travels). */
const systemOf = (prompt: any[]): string => (prompt ?? []).filter((m: any) => m.role === 'system').map((m: any) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
/** Loose: the attempt number near the word "attempt". */
const attemptNote = (n: number) => new RegExp(`attempt[^]{0,80}\\b${n}\\b|\\b${n}\\b[^]{0,40}attempt`, 'i');

/**
 * A scripted model: step 1 calls `charge` (provider id `call-1`); the next step answers in text. Every call's prompt
 * is kept (`prompts`), so a test reads what each model step was given. Both entry points (generate, stream).
 */
function scriptedModel() {
  const prompts: any[][] = [];
  const decide = (prompt: any[]) => {
    prompts.push(prompt);
    const seen = resultsIn(prompt);
    if (seen.length === 0) return { call: true as const };
    return { call: false as const, text: `saw ${JSON.stringify(seen.map((s) => s.output))}` };
  };
  const call = { type: 'tool-call', toolCallId: 'call-1', toolName: 'charge', input: JSON.stringify({ order: 'o-1' }) };
  const model: any = {
    specificationVersion: 'v3', provider: 'scripted', modelId: 'retry-in-step', supportedUrls: {},
    doGenerate: async ({ prompt }: any) => {
      const d = decide(prompt);
      return d.call ? { content: [call], finishReason: fin('tool-calls'), usage, warnings: [] } : { content: [{ type: 'text', text: d.text }], finishReason: fin('stop'), usage, warnings: [] };
    },
    doStream: async ({ prompt }: any) => {
      const d = decide(prompt);
      return {
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: 'stream-start', warnings: [] });
            if (d.call) { c.enqueue(call); c.enqueue({ type: 'finish', finishReason: fin('tool-calls'), usage }); } else {
              c.enqueue({ type: 'text-start', id: 't' }); c.enqueue({ type: 'text-delta', id: 't', delta: d.text }); c.enqueue({ type: 'text-end', id: 't' });
              c.enqueue({ type: 'finish', finishReason: fin('stop'), usage });
            }
            c.close();
          },
        }),
      };
    },
  };
  return { model, prompts };
}

type Durability = Record<string, unknown>;
/** The tool under test: `charge`, its body counted and its key recorded; `behave(n)` decides execution n (1-based). */
function chargeTool(durability: Durability, behave: (n: number) => unknown | Promise<unknown>) {
  const executions: Array<{ n: number; key: unknown }> = [];
  const t = gnlTool({
    description: 'Charges an order.', inputSchema: z.object({ order: z.string() }),
    execute: async (_input: { order: string }, options: any) => {
      const n = executions.push({ n: executions.length + 1, key: options?.idempotencyKey });
      return behave(n);
    },
  } as any, durability as any);
  return { tool: t, executions };
}

const T = { timeout: 60_000 };
let ids = 0;
const rid = (tag: string) => `q6a-${tag}-${process.pid}-${ids++}`;
/** The call's gnl id: what the model boundary mints for the provider's `call-1` (first answer of the run). */
const callIdOf = (runId: string) => mintCallId('call-1', runId, 0, 0);

async function inProcess(tool: unknown, tag: string) {
  const storage = new InMemoryStorage();
  const journal = storage.runs as unknown as Journal;
  const runId = rid(tag);
  const m = scriptedModel();
  // A call whose outcome is unknown does not return: the engine refuses with OutcomeUnknownError (caught here, kept as `refused`).
  let r: any; let refused: any;
  try { r = await runDurable({ runId, journal, model: m.model, tools: { charge: tool }, prompt: 'charge order o-1' } as any); } catch (e) { refused = e; }
  return { storage, journal, runId, r, refused, ...m };
}

/** Nothing waits on a person: no pending work, no interrupt on the result. */
async function expectNoQuestion(journal: Journal, r: any) {
  const p = await pendingWork(journal);
  expect({ inDoubt: p.inDoubt.length, running: p.running.length, awaitingApproval: p.awaitingApproval.length }, 'pendingWork must list nothing').toEqual({ inDoubt: 0, running: 0, awaitingApproval: 0 });
  expect(r?.interrupts ?? [], 'no interrupt on the result').toHaveLength(0);
}

// ---------------------------------------------------------------------------------------------------------------
describe('Q6.1 · an idempotent tool that throws is attempted again inside ONE step (in-process: one step\'s behaviour)', () => {
  it('throws twice then succeeds: ONE runDurable call, 3 bodies with the SAME key, ONE result in the history (the success), no question', T, async () => {
    const { tool, executions } = chargeTool({ idempotent: true }, (n) => { if (n <= 2) throw new Error(`boom ${n}`); return { charged: 'o-1' }; });
    const { journal, r, prompts } = await inProcess(tool, 'twice');
    expect(executions.length, 'the engine attempts an idempotent tool again inside the step: 3 bodies in one call (today: the error goes to the model after the first)').toBe(3);
    const keys = executions.map((e) => e.key);
    expect(keys[0], 'every execution received a key').toBeTruthy();
    expect(new Set(keys).size, `the three attempts carry ONE idempotency key: ${JSON.stringify(keys)}`).toBe(1);
    // The model step after the tool: its prompt holds one result for the call, the success.
    const after = prompts.at(-1)!;
    const seen = resultsIn(after);
    expect(seen, `the model's history holds ONE result for the call: ${JSON.stringify(seen)}`).toHaveLength(1);
    expect(seen[0]!.output, 'and it is the success').toEqual({ type: 'json', value: { charged: 'o-1' } });
    expect(prompts, 'the model was called twice: the call, then the answer').toHaveLength(2);
    expect(r.text, 'the run completes').toContain('charged');
    await expectNoQuestion(journal, r);
  });

  it(`throws on every attempt: exactly maxRetries (the default, ${DEFAULT_MAX_RETRIES}) bodies in that step, then the model receives an error that says how many attempts were made`, T, async () => {
    const { tool, executions } = chargeTool({ idempotent: true }, (n) => { throw new Error(`always ${n}`); });
    const { journal, r, prompts } = await inProcess(tool, 'always');
    expect(executions.length, `exactly maxRetries (${DEFAULT_MAX_RETRIES}) executions in the step`).toBe(DEFAULT_MAX_RETRIES);
    expect(new Set(executions.map((e) => e.key)).size, 'one key').toBe(1);
    const seen = resultsIn(prompts.at(-1)!);
    expect(seen, 'the model receives ONE result for the call: the error').toHaveLength(1);
    const text = JSON.stringify(seen[0]!.output);
    expect(text, `the error the model receives states the number of attempts (loose: the number near "attempt"): ${text}`)
      .toMatch(new RegExp(`attempt[^]{0,60}\\b${DEFAULT_MAX_RETRIES}\\b|\\b${DEFAULT_MAX_RETRIES}\\b[^]{0,30}attempt`, 'i'));
    expect(r.text, 'the run goes on with the error').toContain('saw');
    await expectNoQuestion(journal, r);
  });

  it('a non-default maxRetries (gnlTool(..., { maxRetries: 2 })) is respected: 2 bodies, and the error says 2', T, async () => {
    const { tool, executions } = chargeTool({ idempotent: true, maxRetries: 2 }, (n) => { throw new Error(`always ${n}`); });
    const { journal, r, prompts } = await inProcess(tool, 'max2');
    expect(executions.length, 'maxRetries: 2 means 2 executions in the step').toBe(2);
    const text = JSON.stringify(resultsIn(prompts.at(-1)!)[0]?.output);
    expect(text, `the error states 2 attempts: ${text}`).toMatch(/attempt[^]{0,60}\b2\b|\b2\b[^]{0,30}attempt/i);
    await expectNoQuestion(journal, r);
  });

  it('a larger maxRetries (5) lets a tool that succeeds on its 5th attempt finish in one step', T, async () => {
    const { tool, executions } = chargeTool({ idempotent: true, maxRetries: 5 }, (n) => { if (n < 5) throw new Error(`boom ${n}`); return { charged: 'o-1' }; });
    const { r } = await inProcess(tool, 'max5');
    expect(executions.length, '5 bodies, the 5th succeeds').toBe(5);
    expect(r.text).toContain('charged');
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('Q6.2 · every attempt is visible: one run event per attempt, and the attempt count on the call\'s record', () => {
  /** The run through DetachedRuns (the event log is the executor's), InMemoryStorage. */
  async function detached(tool: unknown, tag: string) {
    const storage = new InMemoryStorage();
    const journal = storage.runs as unknown as Journal;
    const runId = rid(tag);
    const m = scriptedModel();
    const launch = (signal: AbortSignal) => streamDurable({ journal, runId, model: m.model, tools: { charge: tool }, prompt: 'charge order o-1', abortSignal: signal } as any);
    const runs = new DetachedRuns({ journal, resume: () => launch, sweepMs: 0 });
    await runs.start({ runId, launch });
    const end = Date.now() + 20_000;
    let events = await readRunEvents(journal, runId, 0);
    const last = () => events.filter((e) => e.kind === 'status').at(-1)?.data as any;
    while (!['completed', 'failed'].includes(last()?.state)) {
      if (Date.now() > end) throw new Error(`timed out waiting for the run to end; last status ${JSON.stringify(last())}`);
      await sleep(20); events = await readRunEvents(journal, runId, 0);
    }
    await runs.close();
    return { journal, runId, events, ...m };
  }

  it('throws twice then succeeds: events tool-attempt 1, 2, 3 (the first two with an error, the third without), and the call record shows attempts: 3', T, async () => {
    const { tool, executions } = chargeTool({ idempotent: true }, (n) => { if (n <= 2) throw new Error(`boom ${n}`); return { charged: 'o-1' }; });
    const d = await detached(tool, 'ev');
    const attemptEvents = d.events.filter((e) => e.kind === 'tool-attempt');
    const view = attemptEvents.map((e) => ({ attempt: (e.data as any).attempt, error: (e.data as any).error?.message ?? null, tool: (e.data as any).toolName }));
    expect(executions.length, 'setup: three bodies ran').toBe(3);
    expect(view.map((v) => v.attempt), `one tool-attempt event per attempt, in order (kinds seen: ${[...new Set(d.events.map((e) => e.kind))].join(',')})`).toEqual([1, 2, 3]);
    expect(view.map((v) => v.tool), 'each names the tool').toEqual(['charge', 'charge', 'charge']);
    expect(view[0]!.error, 'attempt 1 failed: its error is on the event').toMatch(/boom 1/);
    expect(view[1]!.error, 'attempt 2 failed: its error is on the event').toMatch(/boom 2/);
    expect(view[2]!.error, 'attempt 3 succeeded: no error').toBeNull();
    expect(new Set(attemptEvents.map((e) => (e.data as any).toolCallId)).size, 'all three are about the same call').toBe(1);
    // The call's record.
    const rec: any = await readToolEntry(d.journal as never, d.runId, runKeys.tool(d.runId, callIdOf(d.runId)));
    expect(rec?.status, 'the call is recorded as succeeded').toBe('succeeded');
    expect(rec?.attempts, `the call's record shows the attempt count: ${JSON.stringify(rec)}`).toBe(3);
  });

  it('a tool that throws on every attempt: three events, all with an error, and the record shows attempts: 3', T, async () => {
    const { tool } = chargeTool({ idempotent: true }, (n) => { throw new Error(`always ${n}`); });
    const d = await detached(tool, 'ev-fail');
    const view = d.events.filter((e) => e.kind === 'tool-attempt').map((e) => ({ attempt: (e.data as any).attempt, error: (e.data as any).error?.message ?? null }));
    expect(view.map((v) => v.attempt), 'three attempt events').toEqual([1, 2, 3]);
    expect(view.every((v) => typeof v.error === 'string' && /always/.test(v.error)), `every failed attempt carries its error: ${JSON.stringify(view)}`).toBe(true);
    const rec: any = await readToolEntry(d.journal as never, d.runId, runKeys.tool(d.runId, callIdOf(d.runId)));
    expect(rec?.attempts, `the record shows the attempt count: ${JSON.stringify(rec)}`).toBe(3);
  });

  it('a tool that succeeds at once: ONE attempt event (attempt 1, no error), attempts: 1 (control, green once the surface exists)', T, async () => {
    const { tool } = chargeTool({ idempotent: true }, () => ({ charged: 'o-1' }));
    const d = await detached(tool, 'ev-ok');
    const view = d.events.filter((e) => e.kind === 'tool-attempt').map((e) => ({ attempt: (e.data as any).attempt, error: (e.data as any).error ?? null }));
    expect(view, 'one attempt, no error').toEqual([{ attempt: 1, error: null }]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('Q6.3 / V1 · the model is told how many attempts it took, beside the result - the tool\'s own output is not altered', () => {
  const out = { charged: 'o-1', receipt: { id: 'rcpt-9', lines: [1, 2, 3] } };
  /** The result part of the model step after the tool, without the call id (it differs by run). */
  const partOf = (prompt: any[]) => {
    const p = (prompt ?? []).filter((m: any) => m.role === 'tool').flatMap((m: any) => m.content).find((x: any) => x?.type === 'tool-result');
    return JSON.stringify({ type: p?.type, toolName: p?.toolName, output: p?.output });
  };

  it('throws twice then succeeds: the output the model sees is byte-identical to what the body returned', T, async () => {
    const { tool } = chargeTool({ idempotent: true }, (n) => { if (n <= 2) throw new Error(`boom ${n}`); return out; });
    const { prompts } = await inProcess(tool, 'out');
    const seen = resultsIn(prompts.at(-1)!);
    expect(seen, 'one result').toHaveLength(1);
    expect(JSON.stringify(seen[0]!.output), 'the tool\'s own output reaches the model unaltered').toBe(JSON.stringify({ type: 'json', value: out }));
  });

  it('V1 · succeeded on attempt 3: the NEXT model call carries a note naming the tool, the call and attempt 3; the result part is the same as a first-attempt success\'s', T, async () => {
    const slow = chargeTool({ idempotent: true }, (n) => { if (n <= 2) throw new Error(`boom ${n}`); return out; });
    const fast = chargeTool({ idempotent: true }, () => out);
    const a = await inProcess(slow.tool, 'note');
    const b = await inProcess(fast.tool, 'note-fast');
    const sys = systemOf(a.prompts.at(-1)!);
    expect(sys, `the next model call's instructions carry the attempt note (attempt 3): ${JSON.stringify(sys)}`).toMatch(attemptNote(3));
    expect(sys, 'the note names the tool').toContain('charge');
    expect(sys, 'the note names the call').toContain('call-1');
    expect(partOf(a.prompts.at(-1)!), 'the tool result part is byte-identical to a first-attempt success\'s').toBe(partOf(b.prompts.at(-1)!));
  });

  it('V1 · a first-attempt success has no such note (control)', T, async () => {
    const { tool } = chargeTool({ idempotent: true }, () => out);
    const { prompts } = await inProcess(tool, 'nonote');
    expect(systemOf(prompts.at(-1)!), 'no attempt note').not.toMatch(/attempt/i);
  });
});

// ---------------------------------------------------------------------------------------------------------------
describe('Q6.5 · siblings that keep their meaning (green today, must stay)', () => {
  it('a NON-idempotent side-effecting tool that throws: ONE execution, the outcome question (the engine never retries it)', T, async () => {
    const { tool, executions } = chargeTool({ sideEffect: true }, () => { throw new Error('boom after effect'); });
    const { journal, r, runId, refused } = await inProcess(tool, 'sidefx');
    expect(executions.length, 'a side-effecting tool is never retried by the engine').toBe(1);
    expect(refused?.name, `the engine refuses with the outcome question (OutcomeUnknownError), not a result: ${JSON.stringify(r)}`).toBe('OutcomeUnknownError');
    const p = await pendingWork(journal);
    const asked = p.inDoubt.filter((c) => c.runId === runId);
    expect(asked.length, `the outcome question is listed: ${JSON.stringify(p)} result=${JSON.stringify({ interrupts: r?.interrupts, text: r?.text })}`).toBe(1);
    expect(asked[0]!.toolName).toBe('charge');
  });

  it('a side-effect-free tool (sideEffect: false) that throws: executed ONCE, its error goes to the model, no question', T, async () => {
    const { tool, executions } = chargeTool({ sideEffect: false }, () => { throw new Error('boom read'); });
    const { journal, r, prompts } = await inProcess(tool, 'readonly');
    expect(executions.length, 'one execution').toBe(1);
    const text = JSON.stringify(resultsIn(prompts.at(-1)!)[0]?.output);
    expect(text, 'the error reaches the model').toMatch(/boom read/);
    expect(text, 'and says nothing of retried attempts').not.toMatch(/attempt/i);
    await expectNoQuestion(journal, r);
  });

});

// ---------------------------------------------------------------------------------------------------------------
describe('V2 · an idempotent tool that throws ToolDidNotRunError is attempted again inside the step (the class has one rule)', () => {
  it('every attempt throws it: exactly maxRetries bodies, then a plain failure to the model, the record marked didNotRun, nobody asked', T, async () => {
    const { tool, executions } = chargeTool({ idempotent: true }, () => { throw new ToolDidNotRunError('charge did not run: network refused'); });
    const { journal, r, prompts, runId } = await inProcess(tool, 'dnr');
    expect(executions.length, `exactly maxRetries (${DEFAULT_MAX_RETRIES}) bodies in the step (today: the failure goes to the model after the first)`).toBe(DEFAULT_MAX_RETRIES);
    const text = JSON.stringify(resultsIn(prompts.at(-1)!)[0]?.output);
    expect(text, `a plain failure reaches the model: ${text}`).toMatch(/did not run/);
    const rec: any = await readToolEntry(journal as never, runId, runKeys.tool(runId, callIdOf(runId)));
    expect(rec?.didNotRun, `the record is marked didNotRun: ${JSON.stringify(rec)}`).toBe(true);
    await expectNoQuestion(journal, r);
  });

  it('it throws ToolDidNotRunError once, then succeeds: 2 bodies, and the success reaches the model', T, async () => {
    const { tool, executions } = chargeTool({ idempotent: true }, (n) => { if (n === 1) throw new ToolDidNotRunError('charge did not run'); return { charged: 'o-1' }; });
    const { journal, r, prompts } = await inProcess(tool, 'dnr-once');
    expect(executions.length, '2 bodies').toBe(2);
    expect(resultsIn(prompts.at(-1)!)[0]?.output, 'the success').toEqual({ type: 'json', value: { charged: 'o-1' } });
    await expectNoQuestion(journal, r);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Q6.4 · a real process dies between attempts; a healthy one takes over.
const WORKER = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'an-idempotent-tool-attempts-worker.ts');
const TABLES = [
  'CREATE TABLE IF NOT EXISTS retry_execs (id bigserial PRIMARY KEY, run_id text NOT NULL, key text, pid int NOT NULL)',
  'CREATE TABLE IF NOT EXISTS retry_flags (name text PRIMARY KEY)',
  'CREATE TABLE IF NOT EXISTS retry_seen (id bigserial PRIMARY KEY, run_id text NOT NULL, pid int NOT NULL, seen text NOT NULL, sys text NOT NULL DEFAULT \'\')',
  'CREATE TABLE IF NOT EXISTS retry_log (id bigserial PRIMARY KEY, run_id text NOT NULL, what text NOT NULL, key text, pid int NOT NULL)',
];
const dbs: Db[] = [];
afterEach(() => { dbs.splice(0).forEach((d) => d.drop()); });
let seq = 0;
type Mode = 'always-throw' | 'twice-then-succeed' | 'once-then-succeed' | 'first-try';
function turn(db: Db, o: { runId: string; mode: Mode; die: boolean; recover?: 'done' | 'notdone' | 'throw' | 'garbage'; killAt?: 'recover' | 'next-step' }) {
  const result = join(db.dir, `attempts-${seq++}.json`);
  return runProcess(WORKER, { db: db.url, result, ...o }, result);
}
async function rows(db: Db, runId: string) {
  const pool = helperPool(db.url);
  try {
    for (const sql of TABLES) await pool.query(sql);
    const execs = (await pool.query('SELECT key, pid FROM retry_execs WHERE run_id = $1 ORDER BY id', [runId])).rows as Array<{ key: string | null; pid: number }>;
    const seen = (await pool.query('SELECT pid, seen, sys FROM retry_seen WHERE run_id = $1 ORDER BY id', [runId])).rows as Array<{ pid: number; seen: string; sys: string }>;
    const log = (await pool.query('SELECT what, key, pid FROM retry_log WHERE run_id = $1 ORDER BY id', [runId])).rows as Array<{ what: string; key: string | null; pid: number }>;
    return { execs, seen, log };
  } finally { await pool.end(); }
}

describe.skipIf(!PG_BASE)('Q6.4 · a process that dies between attempts: the attempts continue after takeover within the same maxRetries, same key (real processes, real Postgres, SIGKILL of the exact pid)', () => {
  for (const mode of ['twice-then-succeed', 'always-throw'] as const) {
    it(`${mode}: attempt 1 fails, the process is SIGKILLed at the start of attempt 2, a healthy process takes over: ${mode === 'always-throw' ? `exactly ${DEFAULT_MAX_RETRIES} bodies overall` : '3 bodies overall, the run completes'}, one key`, { timeout: 120_000 }, async () => {
      const db = freshDb(); dbs.push(db);
      const runId = rid(`kill-${mode}`);
      const first = await turn(db, { runId, mode, die: true });
      const afterFirst = await rows(db, runId);
      expect(
        { signal: first.signal, bodies: afterFirst.execs.length },
        `the engine attempts again inside the step: attempt 1 throws, attempt 2 starts in the SAME process and kills it (today the error goes to the model after attempt 1 and the run completes: ${JSON.stringify(first.result)} ${first.stderr.slice(-200)})`,
      ).toEqual({ signal: 'SIGKILL', bodies: 2 });
      const second = await turn(db, { runId, mode, die: true });
      const all = await rows(db, runId);
      expect(second.result?.ok, `the takeover finishes: ${JSON.stringify(second.result)} ${second.stderr.slice(-300)}`).toBe(true);
      expect(all.execs.length, mode === 'always-throw' ? `exactly maxRetries (${DEFAULT_MAX_RETRIES}) bodies overall, the killed attempt counted` : '3 bodies overall: the failed one, the killed one, the one that succeeds').toBe(DEFAULT_MAX_RETRIES);
      expect(all.execs[0]!.key, 'every execution received a key').toBeTruthy();
      expect(new Set(all.execs.map((e) => e.key)).size, `ONE idempotency key across both processes: ${JSON.stringify(all.execs.map((e) => e.key))}`).toBe(1);
      expect(all.execs[2]!.pid, 'the last body ran in the healthy process, not the dead one').not.toBe(first.pid);
      const seen = JSON.stringify(all.seen.at(-1)?.seen);
      if (mode === 'always-throw') expect(seen, `the model receives the error and it states the number of attempts: ${seen}`).toMatch(new RegExp(`attempt[^]{0,60}\\b${DEFAULT_MAX_RETRIES}\\b|\\b${DEFAULT_MAX_RETRIES}\\b[^]{0,30}attempt`, 'i'));
      else expect(seen, 'the model sees the success').toContain('charged');
      // The ceiling holds for good: further continuations execute nothing.
      await turn(db, { runId, mode, die: true });
      expect((await rows(db, runId)).execs.length, 'a later continuation never goes past maxRetries').toBe(DEFAULT_MAX_RETRIES);
      const status = (await observe(db, runId)).status;
      expect(status, 'the run ended; nothing waits on a person').toBe('completed');
      expect((await observe(db, runId)).pending.inDoubt.filter((c) => c.runId === runId), 'no question').toHaveLength(0);
    });
  }
});

describe.skipIf(!PG_BASE)('V1 · the attempt note survives a kill between the success and the next model step (real process, exact pid)', () => {
  it('succeeded on attempt 3, SIGKILL before the next model step is recorded: the continuation\'s model call still carries the note (from the record\'s attempts)', { timeout: 120_000 }, async () => {
    const db = freshDb(); dbs.push(db);
    const runId = rid('note-kill');
    const first = await turn(db, { runId, mode: 'twice-then-succeed', die: false, killAt: 'next-step' });
    const afterFirst = await rows(db, runId);
    expect({ signal: first.signal, bodies: afterFirst.execs.length }, `setup: three attempts in the step, then the process dies in the next model call (today the error goes to the model after attempt 1: ${JSON.stringify(first.result)})`).toEqual({ signal: 'SIGKILL', bodies: 3 });
    const second = await turn(db, { runId, mode: 'twice-then-succeed', die: false, killAt: 'next-step' });
    const all = await rows(db, runId);
    expect(second.result?.ok, `the continuation finishes: ${JSON.stringify(second.result)} ${second.stderr.slice(-200)}`).toBe(true);
    expect(all.execs.length, 'the body does not run again').toBe(3);
    const sys = all.seen.at(-1)?.sys ?? '';
    expect(sys, `the continuation's model call carries the attempt note: ${JSON.stringify(sys)}`).toMatch(attemptNote(3));
    expect(sys).toContain('charge');
  });

  it('first-try success, SIGKILL before the next model step: the continuation carries no note (control)', { timeout: 120_000 }, async () => {
    const db = freshDb(); dbs.push(db);
    const runId = rid('nonote-kill');
    const first = await turn(db, { runId, mode: 'first-try', die: false, killAt: 'next-step' });
    expect(first.signal, `setup: the process dies in the next model call: ${JSON.stringify(first.result)} ${first.stderr.slice(-200)}`).toBe('SIGKILL');
    const second = await turn(db, { runId, mode: 'first-try', die: false, killAt: 'next-step' });
    expect(second.result?.ok, JSON.stringify(second.result)).toBe(true);
    expect((await rows(db, runId)).seen.at(-1)?.sys ?? '', 'no attempt note').not.toMatch(/attempt/i);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// V3 · recover() before every attempt after the first. Three ways to the same end state: in-process, a real process
// that is not killed, a real process killed (SIGKILL of the exact pid) inside the first recover() call, i.e. between
// attempts 1 and 2. The scenario: execution 1 throws, later executions succeed. recover() logs AFTER it computed its
// answer, so the killed call leaves no line: a takeover that asks again leaves the same log as the straight run.
type Answer = 'done' | 'notdone' | 'throw' | 'garbage';
const EXPECTED: Record<Answer, { seq: string; bodies: number; recovers: number; text: RegExp }> = {
  done: { seq: 'body,recover', bodies: 1, recovers: 1, text: /recovered o-1/ },
  notdone: { seq: 'body,recover,body', bodies: 2, recovers: 1, text: /charged/ },
  throw: { seq: 'body,recover,body', bodies: 2, recovers: 1, text: /charged/ },
  garbage: { seq: 'body,recover,body', bodies: 2, recovers: 1, text: /charged/ },
};
const table: string[] = [];
interface State { seq: string; bodies: number; recovers: number; text: string; keysEqual: boolean }

async function recoverInProcess(answer: Answer): Promise<State> {
  const log: Array<{ what: string; key: unknown }> = [];
  const { tool } = chargeTool({
    idempotent: true,
    recover: async (_i: unknown, ctx: any) => {
      log.push({ what: 'recover', key: ctx?.idempotencyKey });
      if (answer === 'throw') throw new Error('recover failed');
      return answer === 'done' ? { done: true, output: 'recovered o-1' } : answer === 'notdone' ? { done: false } : ('banana' as any);
    },
  }, (n) => n === 1 ? (() => { throw new Error('boom 1'); })() : { charged: 'o-1' });
  // the body logs through its own execution list: merge in order by wrapping execute
  const orig = (tool as any).execute;
  (tool as any).execute = async (i: unknown, o: any) => { log.push({ what: 'body', key: o?.idempotencyKey }); return orig(i, o); };
  const { r } = await inProcess(tool, `rec-${answer}`);
  const keys = new Set(log.map((l) => l.key));
  return { seq: log.map((l) => l.what).join(','), bodies: log.filter((l) => l.what === 'body').length, recovers: log.filter((l) => l.what === 'recover').length, text: String(r?.text), keysEqual: keys.size === 1 && !keys.has(undefined) };
}

async function recoverInProcesses(answer: Answer, kill: boolean): Promise<State & { firstSignal: NodeJS.Signals | null }> {
  const db = freshDb(); dbs.push(db);
  const runId = rid(`rec-${answer}-${kill ? 'kill' : 'plain'}`);
  const base = { runId, mode: 'once-then-succeed' as const, die: false, recover: answer, ...(kill ? { killAt: 'recover' as const } : {}) };
  const first = await turn(db, base);
  let last = first;
  if (kill && first.signal === 'SIGKILL') last = await turn(db, base);
  const all = await rows(db, runId);
  return {
    firstSignal: first.signal, seq: all.log.map((l) => l.what).join(','), bodies: all.log.filter((l) => l.what === 'body').length, recovers: all.log.filter((l) => l.what === 'recover').length,
    text: String(last.result?.text), keysEqual: new Set(all.log.map((l) => l.key)).size === 1 && all.log[0]?.key != null,
  };
}

describe('V3 · idempotent + recover(): asked before every attempt after the first, with the same key; one end state whether or not a process died between attempts', () => {
  for (const answer of ['done', 'notdone', 'throw', 'garbage'] as const) {
    const want = EXPECTED[answer];
    const label = answer === 'done' ? '{done:true, output}: the call ends with that output, no further body' : answer === 'notdone' ? '{done:false}: the body runs' : answer === 'throw' ? 'recover() throws: the idempotent rung, the body runs' : 'an unreadable answer: the idempotent rung, the body runs';
    const check = (st: State, how: string) => {
      table.push(`${answer.padEnd(8)} ${how.padEnd(10)} order=${st.seq || '(none)'} bodies=${st.bodies} recovers=${st.recovers}`);
      expect(st.seq, `${how}: the order of body / recover() calls (today recover() is not asked in the step: the failure goes to the model after the first body)`).toBe(want.seq);
      expect({ bodies: st.bodies, recovers: st.recovers }, `${how}: bodies and recover() calls`).toEqual({ bodies: want.bodies, recovers: want.recovers });
      expect(st.text, `${how}: what the run ended with`).toMatch(want.text);
      expect(st.keysEqual, `${how}: recover() was asked with the SAME key the body got`).toBe(true);
    };
    it(`${label} · in-process`, T, async () => { check(await recoverInProcess(answer), 'in-process'); });
    it.skipIf(!PG_BASE)(`${label} · real process, no kill`, { timeout: 120_000 }, async () => { check(await recoverInProcesses(answer, false), 'process'); });
    it.skipIf(!PG_BASE)(`${label} · real process, SIGKILL inside the first recover() (between attempts) and a takeover`, { timeout: 120_000 }, async () => {
      const st = await recoverInProcesses(answer, true);
      expect(st.firstSignal, 'setup: the first process is killed inside its first recover() call, so recover() IS asked between attempts (today it is not asked in the step and the run completes)').toBe('SIGKILL');
      check(st, 'kill');
    });
  }
  it('[table] order of recover/body calls, as measured', () => { console.log(`[q6c-table]\n${table.join('\n')}`); });
});
