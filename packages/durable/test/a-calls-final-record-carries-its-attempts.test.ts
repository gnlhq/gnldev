// Ruling W6 (K-1, round 6; with Q6.2 and V1): `attempts` is on the call's FINAL record whatever settled it, and the
// V1 note ("succeeded on attempt N", carried by the next model step's instructions) follows the record: it appears
// only when more than one attempt was made.
//
// Routes that settle a call (each a cell; every cell counts the bodies it really ran and compares):
//   body       the body succeeded: on attempt 1, 2 or 3 (an `idempotent` tool retried inside its step)
//   recover    the engine settled it from recover() `{done: true, output}`: asked after attempt 1 (1 body), and
//              after attempt 2 (recover() says "not done" once, then "done": 2 bodies)
//   person     `declareInDoubtDone` over a side-effecting call whose body threw: after 1 attempt (1 body), and after
//              "it did not run" + a second thrown attempt (2 bodies)
//   late       the timeout path (R16): the body outlives `timeoutMs`, reports late, and its own report settles the
//              call (1 body)
// Asserted per cell: the final record is `succeeded`; `attempts` is a number >= 1 and equals the bodies run; and
// (separate test per cell) the note "succeeded on attempt" is in the head system text of a later model step IF AND
// ONLY IF attempts > 1.
//
// In-process (InMemoryStorage): nothing here crosses a process boundary: the claim is about what the record a route
// writes carries (the late report is the same process's own body finishing after its wait ended, as R16's fixture
// does, minus the app around it). The kill/takeover side of the attempt count is Q6.4's and W7's.
//
// Measured before pinning: see the `[w6-table]` line. Known from the implementer's notes: the engine's settle from
// recover() (`settleWith`) writes no `attempts`. The `attempts` of the person's route and the late route are what
// the run prints.
//
// PROPOSED SURFACE: none beyond Q6.2's `attempts` on the call's final record and V1's note (both accepted).
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryStorage, runDurable, gnlTool, pendingWork, declareInDoubtDone, declareInDoubtNotDone, mintCallId, type Journal } from '../src/index.js';
import { callRecordOnStore } from './store-side-rows.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

const T = { timeout: 60_000 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const fin = (u: string) => ({ unified: u, raw: u });
const systemOf = (prompt: any[]): string => (prompt ?? []).filter((m: any) => m.role === 'system').map((m: any) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');

/** Step 1 calls `charge` (provider id `call-1`); the next step answers in text. Every prompt is kept. */
function scriptedModel() {
  const prompts: any[][] = [];
  const call = { type: 'tool-call', toolCallId: 'call-1', toolName: 'charge', input: JSON.stringify({ order: 'o-1' }) };
  const model: any = {
    specificationVersion: 'v3', provider: 'scripted', modelId: 'final-record', supportedUrls: {},
    doGenerate: async ({ prompt }: any) => {
      prompts.push(prompt);
      const has = (prompt ?? []).some((m: any) => m.role === 'tool');
      return has
        ? { content: [{ type: 'text', text: 'done' }], finishReason: fin('stop'), usage, warnings: [] }
        : { content: [call], finishReason: fin('tool-calls'), usage, warnings: [] };
    },
  };
  return { model, prompts };
}
let ids = 0;
const callIdOf = (runId: string) => mintCallId('call-1', runId, 0, 0);

interface Seen { record: any; bodies: number; notes: string[]; table: string }
type Route = (tag: string) => Promise<Seen>;

async function drive(tool: unknown, runId: string, journal: Journal, m: ReturnType<typeof scriptedModel>): Promise<{ r?: any; refused?: any }> {
  try { return { r: await runDurable({ runId, journal, model: m.model, tools: { charge: tool }, prompt: 'charge order o-1' } as any) }; } catch (e) { return { refused: e }; }
}
const finish = async (journal: Journal, runId: string, m: ReturnType<typeof scriptedModel>, bodies: () => number, tag: string): Promise<Seen> => {
  const record: any = (await callRecordOnStore(journal, runId, callIdOf(runId)))?.record;
  const notes = m.prompts.map(systemOf).filter((s) => /attempt/i.test(s));
  return { record, bodies: bodies(), notes, table: `${tag.padEnd(34)} bodies=${bodies()} attempts=${record?.attempts} status=${record?.status} note=${notes.length > 0}` };
};
const table: string[] = [];

/** `idempotent` tool: executions 1..k-1 throw, execution k succeeds. */
const bodySucceedsOn = (k: number): Route => async (tag) => {
  const journal = new InMemoryStorage().runs as unknown as Journal; const runId = `w6-${tag}-${process.pid}-${ids++}`; const m = scriptedModel();
  let n = 0;
  const tool = gnlTool({ description: 'Charges.', inputSchema: z.object({ order: z.string() }), execute: async () => { n++; if (n < k) throw new Error(`boom ${n}`); return { charged: 'o-1' }; } } as any, { idempotent: true } as any);
  const d = await drive(tool, runId, journal, m);
  expect(d.r?.text, `setup: the run completed: ${d.refused?.message}`).toBe('done');
  return finish(journal, runId, m, () => n, tag);
};
/** `idempotent` tool whose body always throws; recover() answers "not done" `notDoneFirst` times, then "done". */
const recoverDoneAfter = (notDoneFirst: number): Route => async (tag) => {
  const journal = new InMemoryStorage().runs as unknown as Journal; const runId = `w6-${tag}-${process.pid}-${ids++}`; const m = scriptedModel();
  let n = 0; let asked = 0;
  const tool = gnlTool({ description: 'Charges.', inputSchema: z.object({ order: z.string() }), execute: async () => { n++; throw new Error(`boom ${n}`); } } as any, {
    idempotent: true,
    recover: async () => (++asked > notDoneFirst ? { done: true, output: { charged: 'recovered' } } : { done: false }),
  } as any);
  const d = await drive(tool, runId, journal, m);
  expect(d.r?.text, `setup: the run completed: ${d.refused?.message}`).toBe('done');
  return finish(journal, runId, m, () => n, tag);
};
/** A side-effecting tool whose body throws; a person answers: "it did not run" `notDoneFirst` times, then "it ran". */
const personDoneAfter = (notDoneFirst: number): Route => async (tag) => {
  const journal = new InMemoryStorage().runs as unknown as Journal; const runId = `w6-${tag}-${process.pid}-${ids++}`; const m = scriptedModel();
  let n = 0;
  const tool = gnlTool({ description: 'Charges.', inputSchema: z.object({ order: z.string() }), execute: async () => { n++; throw new Error(`boom ${n}`); } } as any, { sideEffect: true } as any);
  for (let i = 0; i <= notDoneFirst; i++) {
    const d = await drive(tool, runId, journal, m);
    expect(d.refused, `setup: round ${i}: the thrown side-effecting call waits on the outcome question`).toBeDefined();
    const p = await pendingWork(journal);
    const call = p.inDoubt.find((c) => c.runId === runId);
    expect(call, `setup: round ${i}: the call is listed in doubt`).toBeDefined();
    const answer = i < notDoneFirst ? declareInDoubtNotDone : declareInDoubtDone;
    expect(await answer(journal, call as any, { by: 'ayse-w6' }), `setup: round ${i}: the answer was recorded`).toBe(true);
  }
  const d = await drive(tool, runId, journal, m);
  expect(d.r?.text, `setup: the run completed after the answer: ${d.refused?.message}`).toBe('done');
  return finish(journal, runId, m, () => n, tag);
};
/** A side-effecting tool whose body outlives `timeoutMs` and reports late: its own report settles the call (R16). */
const lateReport: Route = async (tag) => {
  const journal = new InMemoryStorage().runs as unknown as Journal; const runId = `w6-${tag}-${process.pid}-${ids++}`; const m = scriptedModel();
  let n = 0;
  const tool = gnlTool({ description: 'Charges.', inputSchema: z.object({ order: z.string() }), execute: async () => { n++; await sleep(400); return { charged: 'o-1' }; } } as any, { sideEffect: true, timeoutMs: 60 } as any);
  const d = await drive(tool, runId, journal, m);
  expect(d.refused, 'setup: the wait ended with the outcome question; the body is still running').toBeDefined();
  const end = Date.now() + 15_000;
  while (Date.now() < end && (await callRecordOnStore(journal, runId, callIdOf(runId)))?.record?.status !== 'succeeded') await sleep(50);
  const d2 = await drive(tool, runId, journal, m);
  expect(d2.r?.text, `setup: the run completed on the late report: ${d2.refused?.message}`).toBe('done');
  return finish(journal, runId, m, () => n, tag);
};

const CELLS: Array<[string, Route, number]> = [
  ['body · succeeds on attempt 1', bodySucceedsOn(1), 1],
  ['body · succeeds on attempt 2 (in-step retry)', bodySucceedsOn(2), 2],
  ['body · succeeds on attempt 3 (in-step retries)', bodySucceedsOn(3), 3],
  ['recover() "done" after attempt 1', recoverDoneAfter(0), 1],
  ['recover() "not done", then "done" after 2', recoverDoneAfter(1), 2],
  ['a person: "it ran" after attempt 1', personDoneAfter(0), 1],
  ['a person: "did not run", then "it ran" after 2', personDoneAfter(1), 2],
  ['a late report after the timeout', lateReport, 1],
];

describe('W6 · `attempts` on the call\'s final record, whatever settled it', () => {
  for (const [label, route, expected] of CELLS) {
    it(`${label}: the final record is succeeded and \`attempts\` is a number >= 1 equal to the bodies run (${expected})`, T, async () => {
      const s = await route(label.replace(/\W+/g, '-'));
      table.push(s.table);
      expect(s.bodies, `setup: the cell ran the bodies it is about (${expected})`).toBe(expected);
      expect(s.record?.status, `the call's final record is succeeded: ${JSON.stringify(s.record)}`).toBe('succeeded');
      expect(typeof s.record?.attempts, `the final record carries \`attempts\` (a number): ${JSON.stringify(s.record)}`).toBe('number');
      expect(s.record.attempts, `\`attempts\` is >= 1: ${JSON.stringify(s.record)}`).toBeGreaterThanOrEqual(1);
      expect(s.record.attempts, `\`attempts\` equals the attempts actually made (${s.bodies} bodies ran)`).toBe(s.bodies);
    });
    it(`${label}: the V1 note "succeeded on attempt N" reaches the model ${expected > 1 ? 'in the next step (more than one attempt)' : 'NOT at all (one attempt)'}`, T, async () => {
      const s = await route(`note-${label.replace(/\W+/g, '-')}`);
      if (expected > 1) {
        expect(s.notes.length, `V1: the call took ${s.bodies} attempts, so a later model step is told (record: ${JSON.stringify(s.record)})`).toBeGreaterThan(0);
        expect(s.notes.join('\n'), 'the note names the attempt number').toMatch(new RegExp(`attempt[^]{0,80}\\b${expected}\\b|\\b${expected}\\b[^]{0,40}attempt`, 'i'));
      } else {
        expect(s.notes, 'one attempt: no note').toEqual([]);
      }
    });
  }
  it('[table] what each route wrote, as measured', () => { console.log(`[w6-table]\n${table.join('\n')}`); });
});
