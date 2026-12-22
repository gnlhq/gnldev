// Ruling Y6 (K-1 round 6; W6, V1): `attempts` counts the bodies that started, whatever settled the call afterwards, and
// the V1 note the model gets in the step that receives the call's success says HOW MANY attempts the call took - not
// that the last body succeeded (which is false when `recover()` or a person settled it: no body succeeded).
//
// Today's note (run.ts `withAttemptNote`): "'charge' (call ...) succeeded on attempt N: the N-1 attempt(s) before it
// failed and gnl attempted it again with the same idempotency key. The result shown is the successful attempt's."
// The truthful negative check picked here: the note must not match /succeeded on attempt|attempt \d+ succeeded|successful
// attempt/i (the three shapes of "the last attempt succeeded" today's wording uses), and it must contain the count
// as a number (/\b2\b/ for the cells below: both took 2 attempts). Loose on purpose: the exact words are the
// implementer's. a-calls-final-record-carries-its-attempts.test.ts pins that the note exists exactly when attempts > 1
// (and, loosely, "attempt N"); it does not pin the negative, which is new here.
//
// Cells (in-process, InMemoryStorage: nothing here crosses a process boundary, the claim is about the text the model
// receives): `recover()` answers "not done" once then "done" (2 bodies); a person answers "it did not run" after the
// first thrown attempt, then "it ran" after the second (2 bodies). Control: the body itself succeeding on attempt 2
// keeps a note that names the count (GREEN today: the original wording is true there; pinned only for the count).
//
// PROPOSED SURFACE: none beyond V1's note (the words are not pinned beyond the two checks above).
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { z } from 'zod';
import { InMemoryStorage, runDurable, gnlTool, pendingWork, declareInDoubtDone, declareInDoubtNotDone, mintCallId, type Journal } from '../src/index.js';
import { callRecordOnStore } from './store-side-rows.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

const T = { timeout: 60_000 };
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const fin = (u: string) => ({ unified: u, raw: u });
const systemOf = (prompt: any[]): string => (prompt ?? []).filter((m: any) => m.role === 'system').map((m: any) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');

function scriptedModel() {
  const prompts: any[][] = [];
  const call = { type: 'tool-call', toolCallId: 'call-1', toolName: 'charge', input: JSON.stringify({ order: 'o-1' }) };
  const model: any = {
    specificationVersion: 'v3', provider: 'scripted', modelId: 'attempt-note', supportedUrls: {},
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
interface Seen { record: any; bodies: number; notes: string[] }
async function drive(tool: unknown, runId: string, journal: Journal, m: ReturnType<typeof scriptedModel>): Promise<{ r?: any; refused?: any }> {
  try { return { r: await runDurable({ runId, journal, model: m.model, tools: { charge: tool }, prompt: 'charge order o-1' } as any) }; } catch (e) { return { refused: e }; }
}
const finish = async (journal: Journal, runId: string, m: ReturnType<typeof scriptedModel>, bodies: () => number): Promise<Seen> => ({
  record: (await callRecordOnStore(journal, runId, callIdOf(runId)))?.record, bodies: bodies(),
  // The note is the only system text of these runs that speaks of attempts.
  notes: m.prompts.map(systemOf).filter((s) => /attempt/i.test(s)),
});

const recoverDoneAfter2: () => Promise<Seen> = async () => {
  const journal = new InMemoryStorage().runs as unknown as Journal; const runId = `y6-rec-${process.pid}-${ids++}`; const m = scriptedModel();
  let n = 0; let asked = 0;
  const tool = gnlTool({ description: 'Charges.', inputSchema: z.object({ order: z.string() }), execute: async () => { n++; throw new Error(`boom ${n}`); } } as any, {
    idempotent: true, recover: async () => (++asked > 1 ? { done: true, output: { charged: 'recovered' } } : { done: false }),
  } as any);
  const d = await drive(tool, runId, journal, m);
  expect(d.r?.text, `setup: the run completed: ${d.refused?.message}`).toBe('done');
  return finish(journal, runId, m, () => n);
};
const personDoneAfter2: () => Promise<Seen> = async () => {
  const journal = new InMemoryStorage().runs as unknown as Journal; const runId = `y6-person-${process.pid}-${ids++}`; const m = scriptedModel();
  let n = 0;
  const tool = gnlTool({ description: 'Charges.', inputSchema: z.object({ order: z.string() }), execute: async () => { n++; throw new Error(`boom ${n}`); } } as any, { sideEffect: true } as any);
  for (let i = 0; i < 2; i++) {
    const d = await drive(tool, runId, journal, m);
    expect(d.refused, `setup: round ${i}: the thrown call waits on the outcome question`).toBeDefined();
    const call = (await pendingWork(journal)).inDoubt.find((c) => c.runId === runId);
    expect(call, `setup: round ${i}: the call is listed in doubt`).toBeDefined();
    expect(await (i === 0 ? declareInDoubtNotDone : declareInDoubtDone)(journal, call as any, { by: 'ayse-y6' }), `setup: round ${i}: answer recorded`).toBe(true);
  }
  const d = await drive(tool, runId, journal, m);
  expect(d.r?.text, `setup: the run completed after the answer: ${d.refused?.message}`).toBe('done');
  return finish(journal, runId, m, () => n);
};
const bodySucceedsOn2: () => Promise<Seen> = async () => {
  const journal = new InMemoryStorage().runs as unknown as Journal; const runId = `y6-body-${process.pid}-${ids++}`; const m = scriptedModel();
  let n = 0;
  const tool = gnlTool({ description: 'Charges.', inputSchema: z.object({ order: z.string() }), execute: async () => { n++; if (n < 2) throw new Error(`boom ${n}`); return { charged: 'o-1' }; } } as any, { idempotent: true } as any);
  const d = await drive(tool, runId, journal, m);
  expect(d.r?.text, `setup: the run completed: ${d.refused?.message}`).toBe('done');
  return finish(journal, runId, m, () => n);
};

const WRONG = /succeeded on attempt|attempt \d+ succeeded|successful attempt/i;
describe('Y6 · the attempt note says how many attempts the call took, not that the last body succeeded', () => {
  for (const [label, route] of [['recover() "not done", then "done" (2 bodies)', recoverDoneAfter2], ['a person: "did not run", then "it ran" (2 bodies)', personDoneAfter2]] as const) {
    it(`${label}: a note names the count 2 and does not say the last attempt succeeded`, T, async () => {
      const s = await route();
      expect(s.bodies, 'setup: two bodies started').toBe(2);
      // (that the record carries `attempts` is W6's cell in a-calls-final-record-carries-its-attempts.test.ts)
      expect(s.notes.length, `V1: the call took 2 attempts, so a later model step is told (record: ${JSON.stringify(s.record)})`).toBeGreaterThan(0);
      const note = s.notes.join('\n');
      expect(note, `the note names how many attempts the call took: ${note}`).toMatch(/\b2\b/);
      expect(note, `the note says the last body / attempt succeeded, which no body did here: ${note}`).not.toMatch(WRONG);
    });
  }
  it('CONTROL: the body succeeding on attempt 2 keeps a note that names the count (and does not contradict the record)', T, async () => {
    const s = await bodySucceedsOn2();
    expect(s.bodies, 'setup: two bodies started').toBe(2);
    expect(s.notes.join('\n'), 'the note names the count').toMatch(/\b2\b/);
  });
});
