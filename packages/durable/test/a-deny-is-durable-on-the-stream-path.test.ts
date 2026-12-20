// K-1 round 4, R29 (2): on the STREAM path a deny is durable.
//
// The stream twin in approval-persistence.test.ts ('STREAM path: approve → crash → deny…') lost its assertion
// that the deny is journaled; the generate-path twin keeps it. This file mirrors the generate twin through
// streamDurable:
//   1. after an approved body threw, a deny then a yes through streamDurable: the call never runs again, the
//      deny is journaled (`decisionOf(...) === false`), the later yes does not overwrite it, and the outcome
//      question stays listed in pendingWork().inDoubt;
//   2. a plain stream-path deny of an ordinary approval question (no throw) is journaled and survives a later
//      stream turn that carries no approvals.
// In-memory journal: the claim is about what the stream path writes, not about a process boundary.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { tool, stepCountIs } from 'ai';
import { z } from 'zod';
import { InMemoryJournal, streamDurable, mintCallId, OutcomeUnknownError, pendingWork } from '../src/index.js';
import { callRecord, recordedDecision } from './fixtures/recorded-answer.js';
import { createMockStreamAgent } from './mock.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

const gid = (runId: string) => mintCallId('call-charge', runId, 0, 0);
const askFirst = () => ({ action: 'require-approval' as const, reason: 'a human decides' });

function setup() {
  const journal = new InMemoryJournal();
  const counter = { charges: 0 };
  const crash = { active: true };
  const tools = {
    chargeCard: tool({
      description: 'charge',
      inputSchema: z.object({ amount: z.number() }),
      execute: async ({ amount }) => {
        if (crash.active) throw new Error('CRASH: process died mid-execute');
        counter.charges++;
        return { charged: amount };
      },
    }),
  };
  const turn = (runId: string, approvals?: Record<string, boolean>) => streamDurable({
    runId, journal, model: createMockStreamAgent(), tools, guard: askFirst, prompt: 'charge 20', stopWhen: stepCountIs(3),
    ...(approvals ? { approvals } : {}),
  } as any);
  const decision = (runId: string) => recordedDecision(journal, runId, gid(runId));
  return { journal, counter, crash, turn, decision };
}

describe('the stream path: a deny is durable', () => {
  it('after an approved body threw: a deny then a yes — the call never runs again, the deny stays journaled, the outcome question stays listed', async () => {
    const runId = 'sd-1'; const id = gid(runId);
    const { journal, counter, crash, turn, decision } = setup();
    await (await turn(runId)).text;                                       // the guard asks
    await expect((await turn(runId, { [id]: true })).text).rejects.toThrow(OutcomeUnknownError);
    expect(await decision(runId), 'the yes is journaled').toBe(true);
    crash.active = false;
    for (const answer of [false, true]) {
      await expect((await turn(runId, { [id]: answer })).text).rejects.toThrow(OutcomeUnknownError);
      expect(counter.charges, `an approval of ${answer} re-ran the call whose outcome is unknown`).toBe(0);
      expect(await decision(runId), `the journaled decision after ${answer}`).toBe(false);
    }
    expect((await pendingWork(journal)).inDoubt.some((c) => c.runId === runId && c.toolCallId === id), 'the outcome question stays listed').toBe(true);
  });

  it('a plain deny of an ordinary approval question (no throw) is journaled, the call does not run, and it survives a later turn without approvals', async () => {
    const runId = 'sd-2'; const id = gid(runId);
    const { journal, counter, crash, turn, decision } = setup();
    crash.active = false;
    await (await turn(runId)).text;                                       // the guard asks
    expect(await decision(runId), 'precondition: no answer yet').toBeUndefined();
    await (await turn(runId, { [id]: false })).text;
    expect(await decision(runId), 'the deny is on file').toBe(false);
    expect(counter.charges).toBe(0);
    await (await turn(runId)).text;                                       // a later turn, no approvals
    expect(await decision(runId), 'the deny survived a turn that carried no answer').toBe(false);
    expect(counter.charges, 'the denied call still did not run').toBe(0);
    expect((await callRecord(journal, runId, id))?.status).toBe('denied');
  });
});
