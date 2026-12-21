// The spend of an observational-memory pass is the triggering run's.
//
// 0.18 ran the observer under a made-up run id and counted its tokens nowhere. Now the observe step is the THREAD's step
// on the store, and its call's tokens count on the run whose memory load started the pass — on the run's counters and its
// request's totals — never as one of the run's model steps. A triggering run that is canceled makes no call at all.
// Run on SQLite (a real store with rows to read), the mock models' usage exact.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGnl, cancelAgentRun, user, toJournal, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { AgentMemory } from '../src/index.js';
import { runSpendOnStore, obsOnStore, convOf } from './store-rows.js';

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;
const mainUsage = { inputTokens: { total: 3, text: 3 }, outputTokens: { total: 2, text: 2, reasoning: undefined }, totalTokens: 5 };
const mainModel: any = {
  specificationVersion: 'v4', provider: 'mock', modelId: 'main', supportedUrls: {},
  doGenerate: async () => ({ content: [{ type: 'text', text: 'ok' }], finishReason: { unified: 'stop', raw: 'stop' }, usage: mainUsage, warnings: [] }),
};
/** The observer: every call costs exactly 100 input + 50 output tokens. */
function observer(counter: { calls: number }): any {
  return {
    specificationVersion: 'v2', provider: 'mock', modelId: 'obs', supportedUrls: {},
    doGenerate: async () => { counter.calls++; return { content: [{ type: 'text', text: 'OBS' }], finishReason: 'stop', usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 }, warnings: [] }; },
    doStream: async () => { throw new Error('no'); },
  };
}

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** A thread of `u1` holding 10 turns, over a SQLite store; `threshold` decides whether the next load observes. */
async function world(threshold: number, counter: { calls: number }) {
  const dir = mkdtempSync(join(tmpdir(), 'b12a-om-')); dirs.push(dir);
  const storage = new SqliteStorage(join(dir, 'w.db')) as unknown as Storage;
  const memory = new AgentMemory({ storage, observationalMemory: { enabled: true, observerModel: observer(counter), observation: { messageThreshold: threshold } } });
  await memory.createThread({ id: 'th', resourceId: 'u1' });
  for (let i = 0; i < 10; i++) await memory.append('th', [{ role: 'user', content: `earlier message ${i}` }]);
  const gnl: any = createGnl({ storage, memory, agents: { main: { model: mainModel } } } as never);
  return { storage, memory, gnl };
}

describe('observational memory spend', () => {
  it("an observe step's tokens land on the triggering run's counters and its request's totals, never as a model step", async () => {
    // Baseline: the same run over the same thread with a threshold nothing reaches — no observation, the run's own spend only.
    const baseCalls = { calls: 0 };
    const base = await world(1_000_000, baseCalls);
    await base.gnl.run('main', { runId: 'r-base', prompt: 'hello', threadId: 'th', caller: user('u1') });
    const b = await runSpendOnStore(base.storage, 'r-base');
    expect(baseCalls.calls).toBe(0);
    expect(b.modelSteps).toBe(1);
    expect(b.totalTokens).toBe(5);
    expect(b.requestTotalTokens).toBe(5);

    const calls = { calls: 0 };
    const w = await world(4, calls);
    await w.gnl.run('main', { runId: 'r-om', prompt: 'hello', threadId: 'th', caller: user('u1') });
    expect(calls.calls, 'the load observed once').toBe(1);
    expect((await obsOnStore(w.storage, 'th')).length).toBe(1);

    const s = await runSpendOnStore(w.storage, 'r-om');
    expect(s.modelSteps, 'the observer call is not one of the run\'s model steps').toBe(b.modelSteps);
    expect(s.inputTokens).toBe(b.inputTokens + 100);
    expect(s.outputTokens).toBe(b.outputTokens + 50);
    expect(s.totalTokens).toBe(b.totalTokens + 150);
    expect(s.requestTotalTokens, "the request's totals carry the same spend").toBe(b.requestTotalTokens + 150);
  });

  it('a canceled triggering run makes no builder call, and the positions stay', async () => {
    const calls = { calls: 0 };
    const w = await world(4, calls);
    // The run is canceled after admission and before its memory load starts the pass.
    const load = w.memory.loadContext.bind(w.memory);
    (w.memory as any).loadContext = async (...a: Parameters<typeof load>) => { await cancelAgentRun(toJournal(w.storage.runs), 'r-c'); return load(...a); };
    await w.gnl.run('main', { runId: 'r-c', prompt: 'hello', threadId: 'th', caller: user('u1') }).catch(() => undefined);

    expect(calls.calls, 'no observer call for a canceled run').toBe(0);
    expect(await obsOnStore(w.storage, 'th')).toEqual([]);
    const c = await convOf(w.storage);
    expect((await c.memory.omState({ ...c.at, threadId: 'th' }))!.observedSeq, 'the observed position did not move').toBe(0);
    const s = await runSpendOnStore(w.storage, 'r-c');
    expect(s.inputTokens).toBeLessThan(100); // none of the observer's 100 input tokens
  });
});
