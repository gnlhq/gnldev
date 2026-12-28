// What a run that handed work to another agent is told of how that agent's run ended, through every way of handing it: a named
// sub-agent (`agents: ['a']`), a tool built with `createAgentTool`, a member of a network.
//
// STOPPED BY ITS STEP BOUND the sub-agent has no answer. Its parent's model reads a failed call and goes on (it read an empty
// answer of a completed run); a network ends with the member's error. AN ANSWER CUT at the model's output limit is an answer, and
// says so by `finishReason: 'length'`. An answer the model ended by itself says nothing more: the field is absent.
import { describe, it, expect } from 'vitest';
import { createAgentTool, createGnl, InMemoryStorage, readRunOutcome, runDurable, streamDurable, toJournal } from '../src/index.js';
import { caught } from './canceled-at-a-point.js';
import { lookTool, scriptedModel, type Turn } from './scripted-model.js';

const asks = (): Turn => ({ call: true });
const cut = (): Turn => ({ say: 'HALF an ans', end: 'length' });
const whole = (): Turn => ({ say: 'THE ANSWER' });

interface Way { name: string; bound: number; start: (sub: () => Turn, maxSteps?: number) => World }
interface World { journal: any; subPrompts: any[]; bodies: number[]; seen: () => any; run: () => Promise<string> }

/** The parent: hands the work over once, then answers. `seen`: the result its model read of that call. */
function parentOf(tool: string) {
  const prompts: any[] = [];
  const model = scriptedModel((results) => (results === 0 ? { call: { tool, input: { task: 'go' } } } : { say: 'PARENT DONE' }), prompts);
  return { model, seen: () => prompts.at(-1).at(-1).content[0].output };
}
const WAYS: Way[] = [
  ...(['run', 'stream'] as const).map((how): Way => ({
    name: `a sub-agent of gnl.${how}`, bound: 3, start: (sub, maxSteps = 3) => {
      const storage = new InMemoryStorage(); const subPrompts: any[] = []; const bodies: number[] = [];
      const parent = parentOf('agent_a');
      const gnl = createGnl({ storage, agents: { a: { model: scriptedModel(sub, subPrompts), tools: lookTool((n) => { bodies.push(n); }), maxSteps }, p: { model: parent.model, agents: ['a'] } } } as never) as any;
      return { journal: toJournal(storage.runs), subPrompts, bodies, seen: parent.seen, run: async () => (await gnl[how]('p', { runId: 'p', prompt: 'p' })).text };
    },
  })),
  ...([['runDurable', runDurable], ['streamDurable', streamDurable]] as const).map(([how, door]): Way => ({
    name: `createAgentTool in ${how}`, bound: 2, start: (sub, maxSteps = 2) => {
      const journal = toJournal(new InMemoryStorage().runs); const subPrompts: any[] = []; const bodies: number[] = [];
      const parent = parentOf('sub');
      const delegate = createAgentTool({ journal, model: scriptedModel(sub, subPrompts), tools: lookTool((n) => { bodies.push(n); }) as never, ...(maxSteps > 0 ? { maxSteps } : {}) });
      return { journal, subPrompts, bodies, seen: parent.seen, run: async () => (await door({ runId: 'p', journal, model: parent.model, tools: { sub: delegate }, prompt: 'p' } as never)).text };
    },
  })),
];
const readsLimit = (w: World, limit: number) => {
  expect(w.seen()).toMatchObject({ type: 'error-text', value: expect.stringMatching(new RegExp(`^RunLimitExceededError: .*step bound \\(maxSteps: ${limit}\\)`)) });
};

describe.each(WAYS)('$name', ({ bound, start }) => {
  it('its step bound stopped it: the parent reads a failed call, and goes on', async () => {
    const w = start(asks);
    expect(await w.run()).toBe('PARENT DONE');
    readsLimit(w, bound);
    expect(w.subPrompts).toHaveLength(bound);
    expect(w.bodies).toHaveLength(bound);
    expect(await readRunOutcome(w.journal, 'p')).toMatchObject({ status: 'completed' });
    const child = (await w.journal.listRuns() as Array<{ runId: string }>).find((r) => r.runId !== 'p')!.runId;
    expect(await readRunOutcome(w.journal, child)).toMatchObject({ status: 'failed', errorName: 'RunLimitExceededError' });
    // The parent again: answered from its record, and the sub-agent is not run again.
    expect(await w.run()).toBe('PARENT DONE');
    expect(w.subPrompts).toHaveLength(bound);
  });

  it("its answer was cut at the model's output limit: the parent reads the text, and that it was cut", async () => {
    const w = start(cut);
    expect(await w.run()).toBe('PARENT DONE');
    expect(w.seen()).toMatchObject({ type: 'json', value: { status: 'completed', text: 'HALF an ans', finishReason: 'length' } });
  });

  it('it answered in full: the parent reads no finish reason', async () => {
    const w = start(whole);
    expect(await w.run()).toBe('PARENT DONE');
    expect(w.seen()).toMatchObject({ type: 'json', value: { status: 'completed', text: 'THE ANSWER' } });
    expect(w.seen().value).not.toHaveProperty('finishReason');
  });
});

it('a tool built with createAgentTool and no maxSteps is held to 8 steps', async () => {
  const w = WAYS.find((x) => x.name === 'createAgentTool in runDurable')!.start(asks, 0);
  expect(await w.run()).toBe('PARENT DONE');
  readsLimit(w, 8);
  expect(w.subPrompts).toHaveLength(8);
});

describe('a member of a network', () => {
  const network = (member: () => Turn) => {
    const storage = new InMemoryStorage(); const routed: any[] = []; const memberPrompts: any[] = [];
    const router = scriptedModel(() => ({ say: JSON.stringify(routed.length === 1 ? { action: 'route', agent: 'a', task: 'go' } : { action: 'final', answer: 'NETWORK DONE' }) }), routed);
    const gnl = createGnl({ storage, agents: { a: { model: scriptedModel(member, memberPrompts), tools: lookTool(), maxSteps: 3 } }, networks: { n: { router, agents: ['a'] } } } as never) as any;
    return { journal: toJournal(storage.runs) as any, routed, memberPrompts, run: () => gnl.runNetwork('n', { runId: 'n', task: 'p' }) as Promise<any> };
  };

  it('its step bound stopped it: the network ends with that error, recorded failed, and answers it again without a model call', async () => {
    const w = network(asks);
    const told = { name: 'RunLimitExceededError', detail: { kind: 'maxSteps', value: 3, limit: 3 } };
    expect(await caught(w.run())).toMatchObject(told);
    expect(await readRunOutcome(w.journal, 'n')).toMatchObject({ status: 'failed', errorName: 'RunLimitExceededError' });
    const calls = [w.routed.length, w.memberPrompts.length];
    expect(calls).toEqual([1, 3]);
    expect(await caught(w.run())).toMatchObject(told);
    expect([w.routed.length, w.memberPrompts.length]).toEqual(calls);
  });

  it('its answer was cut: its step says so, to the caller and to the router', async () => {
    const w = network(cut);
    const r = await w.run();
    expect(r.steps[0]).toMatchObject({ agent: 'a', status: 'completed', text: 'HALF an ans', finishReason: 'length' });
    expect(JSON.stringify(w.routed.at(-1))).toMatch(/finish reason 'length'/);
  });

  it('it answered in full: its step has no finish reason', async () => {
    const w = network(whole);
    const r = await w.run();
    expect(r.steps[0]).toMatchObject({ agent: 'a', status: 'completed', text: 'THE ANSWER' });
    expect(r.steps[0]).not.toHaveProperty('finishReason');
    expect(JSON.stringify(w.routed.at(-1))).not.toMatch(/finish reason/);
  });
});
