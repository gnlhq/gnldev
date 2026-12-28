// (1) A canceled run whose call has an effect nobody has told of: the sweep keeps it and names it (`effect`); the caller's word
//     `keepSuspended: false`, or a `suspendedTtlMs` it has outlived, lets it go, and the preview lists exactly what the sweep deletes.
//     `purgeRun` still refuses it. (2) Two calls of one run end at once: the answer is in the thread exactly once.
import { describe, it, expect } from 'vitest';
import { BasicMemory, cancelAgentRun, purgeRun, previewSweepRuns, runDurable, sweepRuns, PurgeUnfinishedRunError } from '../src/index.js';
import { STORES } from './cancel-test-stores.js';
import { createMockModel, finalTextResult } from './mock.js';
import { claimed, facts, markConcludedDead } from './store/tool-calls/fixture.js';
import { unfinishedRig, DAY } from './unfinished-runs.js';

const LATER = { olderThanMs: 1, now: Date.now() + 40 * DAY };

describe.each(STORES)('a canceled run with a call whose effect is not known — %s', (_name, make) => {
  const canceled = async () => {
    const r = await unfinishedRig(make);
    await claimed(r.store, r.org, 'x', await r.born('x'), facts('x', 't1'));
    await markConcludedDead(r.store, r.org, facts('x', 't1').callId);
    expect(await cancelAgentRun(r.journal, 'x', { reason: 'stop' })).toEqual({ canceled: true });
    await r.age('x', 40 * DAY, true);
    return r;
  };

  it('kept and named by default, and refused by purgeRun', async () => {
    const r = await canceled();
    const p = await previewSweepRuns(r.journal, LATER);
    expect(p.wouldPurge.map((x) => x.runId)).toEqual([]);
    expect(p.waitingRuns).toEqual([{ runId: 'x', waitsFor: ['effect'] }]);
    const s = await sweepRuns(r.journal, LATER);
    expect(s.purged).toEqual([]);
    expect(s.waitingRuns).toEqual([{ runId: 'x', waitsFor: ['effect'] }]);
    await expect(purgeRun(r.journal, 'x')).rejects.toBeInstanceOf(PurgeUnfinishedRunError);
    expect(await r.ids()).toEqual(['x']);
  });

  it.each([['keepSuspended: false', { keepSuspended: false }], ['suspendedTtlMs', { suspendedTtlMs: DAY }]] as const)('%s: the preview lists it and the sweep deletes it, whole', async (_w, word) => {
    const r = await canceled();
    const p = await previewSweepRuns(r.journal, { ...LATER, ...word } as never);
    expect(p.wouldPurge.map((x) => x.runId)).toEqual(['x']);
    expect(p.waitingRuns).toEqual([]);
    const s = await sweepRuns(r.journal, { ...LATER, ...word } as never);
    expect(s.purged).toEqual(['x']);
    expect(s.waitingRuns).toEqual([]);
    await r.expectGone('swept', 'x');
  });
});

describe.each(STORES)('two calls of one run end at once — %s', (_name, make) => {
  it('the answer is in the thread exactly once', async () => {
    const storage = await make();
    const journal = storage.runs as never;
    const memory = new BasicMemory(journal);
    const call = (n: number) => runDurable({ runId: 'r', journal, prompt: 'question', maxRetries: 0, memory, threadId: 't', model: createMockModel(async () => { await new Promise((r) => setTimeout(r, 3)); return finalTextResult(`ans-${n}`); }) } as never);
    await Promise.allSettled([call(1), call(2), call(3)]);
    const msgs = (await memory.getMessages('t')).map((m: any) => `${m.role}:${typeof m.content === 'string' ? m.content : m.content.map((c: any) => c.text ?? c.type).join('+')}`);
    expect(msgs.filter((m: string) => m.startsWith('user:'))).toHaveLength(1);
    expect(msgs.filter((m: string) => m.startsWith('assistant:'))).toHaveLength(1);
  });
});
