// One agent run, executed through any door, canceled at a point the test names: its first model call asks for a tool,
// its second answers. The cancel is made INSIDE the piece of work the point names (or beside the store's own write of
// the ending), so its place is the test's and not a clock's.
import { expect } from 'vitest';
import { z } from 'zod';
import { cancelAgentRun, composeRunId, createGnl, runDurable, streamDurable, toJournal, type Storage } from '../src/index.js';
import { RunCanceledError } from '../src/cancel.js';
import { scopeOf } from '../src/store-scope.js';
import { createMockModel, countToolResults, finalTextResult, toolCallResult } from './mock.js';

export const OWN_DOORS = ['runDurable', 'streamDurable', 'gnl.run', 'gnl.stream'] as const;
export type OwnDoor = (typeof OWN_DOORS)[number];
export type Door = OwnDoor | 'delegated' | 'member';
/** `input`: admitted, before the first model call. `ending`: the ending's write is asked for and not made. `written`: it is made. */
export type Point = 'never' | 'input' | 'm0' | 'tool' | 'between' | 'm1' | 'ending' | 'written';

export interface RigOptions {
  /** The tool waits for a person's approval. */
  asks?: boolean;
  /** The second model call fails, after the point's cancel. */
  providerFails?: boolean;
  /** Given to `streamDurable` as they are. */
  callbacks?: Record<string, unknown>;
}

export const caught = (p: Promise<unknown>): Promise<any> => p.then((v) => ({ answered: v }), (e: unknown) => e);

export async function rig(make: () => Promise<Storage>, door: Door, at: Point, o: RigOptions = {}) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as never;
  /** Every model call and tool body, and the cancel's answer among them. */
  const log: string[] = [];
  /** What the parent's model or the router was told of the run. */
  const told: string[] = [];
  let id = door === 'delegated' ? '' : door === 'member' ? composeRunId('net', 'p', 0) : 'x';
  let done = false;
  const st = { at };
  const listed = async () => (await storage.runs.listRuns({ limit: 50 } as never)).items as Array<{ runId: string }>;
  const runId = async () => (id ||= (await listed()).find((r) => r.runId.startsWith('agent:'))!.runId);
  const cancel = async () => {
    const c = await cancelAgentRun(journal, await runId(), { reason: 'live' }) as { canceled: boolean; ended?: string };
    log.push(c.canceled ? 'CANCEL' : `already ${c.ended}`);
  };
  const reached = async (p: Point) => { if (p !== st.at || done) return; done = true; await cancel(); };

  // The ending's write of the run under test, and of no other (a parent and a network write theirs too).
  const endings = (await scopeOf(journal, 'cancel-rig')).store.endings as { completeRun(i: { runId: string }): Promise<unknown> };
  const complete = endings.completeRun.bind(endings);
  endings.completeRun = async (i) => {
    const mine = id ? i.runId === id : i.runId.startsWith('agent:');
    if (mine) await reached('ending');
    const r = await complete(i);
    if (mine) await reached('written');
    return r;
  };

  const model = createMockModel(async ({ prompt }: any) => {
    const turn = countToolResults(prompt);
    log.push(`m${turn}`);
    await reached(turn === 0 ? 'm0' : 'm1');
    if (turn > 0 && o.providerFails) throw Object.assign(new Error('declined'), { name: 'DeclinedError' });
    return turn === 0 ? toolCallResult('look', 'call_0', {}) : finalTextResult('ANSWER');
  });
  const tools = { look: { description: 'look', inputSchema: z.object({}), idempotent: true, execute: async () => { log.push('tool'); await reached('tool'); return 'seen'; } } };
  let step = 0;
  const processors = [{
    name: 'points',
    processTools: async (t: Record<string, unknown>) => { await reached('input'); return t; },
    processOutputStep: async () => { if (step++ === 0) await reached('between'); },
  }];
  const guard = o.asks ? { guard: (c: { toolName: string }) => (c.toolName === 'look' ? { action: 'require-approval', reason: 'a person decides' } : { action: 'allow' }) } : {};
  const parent = createMockModel(async ({ prompt }: any) => {
    const turn = countToolResults(prompt);
    log.push(`parent${turn}`);
    if (turn === 0) return toolCallResult('agent_a', 'call_p', { task: 'go' });
    told.push(JSON.stringify(prompt.at(-1).content[0].output));
    return finalTextResult('PARENT');
  });
  let routed = 0;
  const router = createMockModel(async () => {
    const turn = routed++;
    log.push(`router${turn}`);
    return finalTextResult(JSON.stringify(turn === 0 ? { action: 'route', agent: 'a', task: 'go' } : { action: 'final', answer: 'NET' }));
  });
  const gnl = createGnl({
    storage, agents: { a: { model, tools, processors, ...guard, maxSteps: 4 }, p: { model: parent, agents: ['a'] } }, networks: { n: { router, agents: ['a'] } },
  } as never) as any;
  const direct = (extra: object) => ({ runId: 'x', journal, model, tools, processors, ...guard, prompt: 'p', ...extra }) as never;

  /** The door's stream result, for the two that have one. */
  const stream = async (extra: object = {}): Promise<any> => (door === 'streamDurable' ? streamDurable(direct({ ...o.callbacks, ...extra })) : gnl.stream('a', { runId: 'x', prompt: 'p', ...extra }));
  /** The door called once, to its answer: `{ text, interrupts }`, or what it throws. */
  const go = async (extra: object = {}): Promise<{ text: string; interrupts?: unknown[] }> => {
    if (door === 'runDurable') return runDurable(direct(extra)) as never;
    if (door === 'gnl.run') return gnl.run('a', { runId: 'x', prompt: 'p', ...extra });
    if (door === 'delegated') return gnl.run('p', { runId: 'p', prompt: 'p', ...extra });
    if (door === 'member') return gnl.runNetwork('n', { runId: 'p', task: 'p', ...extra });
    return { text: await (await stream(extra)).text };
  };
  return { storage, journal, log, told, st, runId, cancel, stream, go };
}

/** The one answer of a run canceled by this rig: the typed error, its code and the run it names; and why it was canceled. */
export function expectCanceled(e: unknown, runId: string, reason: 'live' | 'not asked' = 'live'): void {
  expect(e).toBeInstanceOf(RunCanceledError);
  expect(e).toMatchObject({ name: 'RunCanceledError', code: 'run_canceled', runId, ...(reason === 'live' ? { reason } : {}) });
}

/** A stream read to its end: its parts, and what it ended with when it did not just close. */
export async function readAll(stream: AsyncIterable<any>): Promise<{ parts: any[]; threw?: any }> {
  const parts: any[] = [];
  try { for await (const p of stream) parts.push(p); } catch (threw) { return { parts, threw }; }
  return { parts };
}
