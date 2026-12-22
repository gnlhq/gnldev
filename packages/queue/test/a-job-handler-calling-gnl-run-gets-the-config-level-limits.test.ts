// Ruling R5 as narrowed by answer A1 (K-1, round 2): `createGnl({ limits })` applies to every run born
// THROUGH the instance — a job handler that calls `gnl.run(...)` included. The queue's own `ctx.run` is the
// low-level path, like bare `runDurable`: it is not born from an instance and takes its limits from the
// handler's own arguments. Binding a worker to an instance is not part of K-1.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { InMemoryStorage, createGnl } from '@gnldev/durable';
import { enqueue, createWorker } from '../src/index.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
/** Calls `ping` three times, one call per turn, then answers. */
const thrice = (): any => ({
  specificationVersion: 'v3', provider: 'scripted', modelId: 'thrice', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => {
    const done = (prompt ?? []).filter((m: any) => m.role === 'tool').length;
    return done < 3
      ? { content: [{ type: 'tool-call', toolCallId: `ping-${done}`, toolName: 'ping', input: JSON.stringify({ n: done }) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] }
      : { content: [{ type: 'text', text: 'done' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] };
  },
});

function setup() {
  const counter = { n: 0 };
  const ping: any = { description: 'ping', execute: async () => { counter.n++; return { pong: true }; } };
  const storage = new InMemoryStorage();
  const gnl: any = createGnl({ storage, limits: { maxToolCalls: 1 }, agents: { a: { model: thrice(), tools: { ping } } } } as any);
  return { counter, ping, storage, gnl };
}

async function drainOne(storage: InMemoryStorage, handler: (p: any, ctx: any) => Promise<unknown>, id: string): Promise<string[]> {
  const errors: string[] = [];
  const worker = createWorker(storage, { job: handler }, { maxAttempts: 1, pollMs: 5, onError: (e: unknown) => errors.push(String((e as Error)?.message ?? e)) } as any);
  await enqueue(storage.work, 'job', {}, { id } as any);
  await worker.drain();
  return errors;
}

describe('createGnl({ limits }) reaches a job that runs its work through the instance', () => {
  it('a handler calling gnl.run of an instance made with limits { maxToolCalls: 1 } is held to it', async () => {
    const { counter, storage, gnl } = setup();
    const errors = await drainOne(storage, (_p, ctx) => gnl.run('a', { runId: ctx.runId, prompt: 'go', caller: ctx.caller }), 'limits-gnl-run');
    expect(counter.n, `the config-level maxToolCalls: 1 did not reach a job's gnl.run: the tool ran ${counter.n} times`).toBe(1);
    expect(errors.join(' | ')).toMatch(/maxToolCalls/);
  });

  it("a handler's per-call limits on gnl.run override the instance's field by field", async () => {
    const { counter, storage, gnl } = setup();
    await drainOne(storage, (_p, ctx) => gnl.run('a', { runId: ctx.runId, prompt: 'go', caller: ctx.caller, limits: { maxToolCalls: 3 } }), 'limits-gnl-run-override');
    expect(counter.n).toBe(3);
  });
});

describe("the queue's ctx.run takes its limits from the handler's own arguments (the low-level path)", () => {
  it('ctx.run with limits { maxToolCalls: 1 } in its arguments is held to them', async () => {
    const { counter, ping, storage } = setup();
    const errors = await drainOne(storage, (_p, ctx) => ctx.run({ model: thrice(), tools: { ping }, prompt: 'go', limits: { maxToolCalls: 1 } }), 'ctx-run-own-limits');
    expect(counter.n).toBe(1);
    expect(errors.join(' | ')).toMatch(/maxToolCalls/);
  });

  it('ctx.run without limits of its own is not limited by an instance it was not born from', async () => {
    const { counter, ping, storage } = setup();
    await drainOne(storage, (_p, ctx) => ctx.run({ model: thrice(), tools: { ping }, prompt: 'go' }), 'ctx-run-no-limits');
    expect(counter.n).toBe(3);
  });
});
