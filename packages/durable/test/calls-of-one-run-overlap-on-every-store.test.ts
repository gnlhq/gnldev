// TWO CALLS ON ONE RUN AT ONCE. The ending of a run is written by the last call to leave it: a call that fails while another still
// works writes nothing; a canceled run is canceled whatever works on it; a completed run's answer is never written again; a
// follower never reads text that was masked. Every case orders its events with gates, no sleeps. Each case reads the record of the
// run on every store the machine has (cancel-test-stores.ts).
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { workflow, step, cancelWorkflowRun } from '@gnldev/workflow';
import {
  createGnl, drainProcess, endDrain, runDurable, streamDurable, cancelAgentRun, purgeRun, sweepRuns, readRunOutcome, readRunOutputOf, readRunEvents, pendingWork,
} from '../src/index.js';
import { STORES } from './cancel-test-stores.js';

// ── the rig: gates, a scripted model, a tool whose bodies are counted ──────────────────────────────
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const text = (t: string): any => ({ content: [{ type: 'text', text: t }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] });
const call = (toolName: string, input: unknown, id: string): any => ({ content: [{ type: 'tool-call', toolCallId: id, toolName, input: JSON.stringify(input) }], finishReason: { unified: 'tool-calls', raw: 'tool_use' }, usage, warnings: [] });
const toolResults = (o: any) => (o.prompt as any[]).filter((m) => m.role === 'tool').length;
function model(fn: (o: any, n: number) => Promise<any> | any): any {
  let n = 0;
  return {
    specificationVersion: 'v4', provider: 'mock', modelId: 'mock', supportedUrls: {}, calls: () => n,
    doGenerate: async (o: any) => fn(o, n++),
    doStream: async (o: any) => {
      const r = await fn(o, n++);
      return { stream: new ReadableStream({ start(c) {
        c.enqueue({ type: 'stream-start', warnings: [] });
        for (const p of r.content) { if (p.type === 'text') { c.enqueue({ type: 'text-start', id: '1' }); c.enqueue({ type: 'text-delta', id: '1', delta: p.text }); c.enqueue({ type: 'text-end', id: '1' }); } else c.enqueue(p); }
        c.enqueue({ type: 'finish', finishReason: r.finishReason, usage: r.usage }); c.close();
      } }) };
    },
  };
}
/** A side-effecting tool `charge({n})`: every body is written to `did`; the body of `holdAt` waits for its gate. */
const chargeTool = (did: number[], hold?: { n: number; in: ReturnType<typeof gate>; go: ReturnType<typeof gate> }) => ({
  charge: { description: 'charge', inputSchema: z.object({ n: z.number() }), sideEffect: true, execute: async ({ n }: { n: number }) => {
    if (hold && n === hold.n) { hold.in.open(); await hold.go.p; }
    did.push(n); return `charged ${n}`;
  } },
});
/** The model of a run that charges three times, one per step, then says it is done. */
const threeCharges = () => model(async (o) => (toolResults(o) < 3 ? call('charge', { n: toolResults(o) }, `c${toolResults(o)}`) : text('all charged')));
const P = { prompt: 'x', maxRetries: 0 } as const;
const settle = <T>(p: Promise<T>) => p.then((v) => ({ ok: v }), (e) => ({ err: e as Error }));
const down = (status = 401) => Object.assign(new Error(String(status)), { statusCode: status });
const status = async (s: any, runId: string) => (await readRunOutcome(s.runs, runId))?.status;
const streamText = async (args: any) => { const r = await streamDurable({ ...args, onError() {} }); return r.text; };

describe.each(STORES)('calls of one run overlap — %s', (_store, make) => {
  const world = async () => { const s = await make(); return { s, journal: s.runs as any }; };

  describe('a failing call beside a working one writes no ending', () => {
    it.each(['runDurable', 'streamDurable'] as const)('the newer call fails at its model (%s): the record is not failed; the older answers and the run completes', async (door) => {
      const { s, journal } = await world();
      const aIn = gate(), aGo = gate();
      const a = settle(runDurable({ runId: 'r1', journal, ...P, model: model(async () => { aIn.open(); await aGo.p; return text('A done'); }) } as never));
      await aIn.p;
      const failing = model(async () => { throw down(); });
      const b = await settle(door === 'runDurable' ? runDurable({ runId: 'r1', journal, ...P, model: failing } as never) : streamText({ runId: 'r1', journal, ...P, model: failing }));
      expect(b).toHaveProperty('err');
      expect(await status(s, 'r1'), 'the failure of the second call ended nothing while the first works').not.toBe('failed');
      aGo.open();
      expect(await a).toMatchObject({ ok: { text: 'A done' } });
      expect(await status(s, 'r1')).toBe('completed');
    });

    it('a processor of the newer call throws while the older is still inside its own: the older leaves last and ends the run', async () => {
      const { s, journal } = await world();
      const aIn = gate(), aGo = gate();
      const a = settle(runDurable({ runId: 'r2', journal, ...P, model: model(async () => text('the answer')), processors: [{ name: 'p', processOutput: async (o: any) => { aIn.open(); await aGo.p; return o; } }] } as never));
      await aIn.p;
      const b = await settle(runDurable({ runId: 'r2', journal, ...P, model: model(async () => text('the answer')), processors: [{ name: 'p', processOutput: async () => { throw new Error('moderation service 503'); } }] } as never));
      expect(b).toHaveProperty('err');
      expect(await status(s, 'r2')).not.toBe('failed');
      aGo.open();
      expect(await a).toMatchObject({ ok: { text: 'the answer' } });
      expect(await status(s, 'r2')).toBe('completed');
    });
  });

  describe('the last call to leave writes the ending', () => {
    it.each(['runDurable', 'streamDurable'] as const)('the older call wins its step and its processor throws, the newer call (a stream) then loses: the run ends, nothing stays in hand (%s)', async (door) => {
      const { s, journal } = await world();
      const aIn = gate(), aGo = gate(), bIn = gate(), bGo = gate();
      const argsA = { runId: 'r3', journal, ...P, onError() {}, model: model(async () => { aIn.open(); await aGo.p; return text('A'); }), processors: [{ name: 'p', processOutput: async () => { throw new Error('processor down'); } }] };
      const a = settle(door === 'runDurable' ? runDurable(argsA as never) : streamText(argsA));
      await aIn.p;
      const b = settle(streamText({ runId: 'r3', journal, ...P, model: model(async () => { bIn.open(); await bGo.p; return text('B'); }) }));
      await bIn.p;
      aGo.open();
      expect(await a).toHaveProperty('err');
      bGo.open();
      await b;
      await drainProcess({ deadlineMs: 2_000 }); // the hold is let go a moment after the last call settles
      endDrain();
      const end = await status(s, 'r3');
      expect(['failed', 'completed'], `the run has an ending, it is '${end}'`).toContain(end);
      expect((await pendingWork(journal)).running.filter((r: any) => r.runId === 'r3')).toEqual([]);
    });

    it('six calls fail at the same moment: the run ends failed, whatever order they leave in', async () => {
      const { s, journal } = await world();
      for (let round = 0; round < 5; round++) {
        const runId = `six-${round}`;
        const all = gate(); let n = 0;
        const m = model(async () => { if (++n === 6) all.open(); await all.p; throw down(400); });
        await Promise.all(Array.from({ length: 6 }, () => settle(runDurable({ runId, journal, ...P, model: m } as never))));
        expect(await status(s, runId), runId).toBe('failed');
      }
    });
  });

  describe('a caller\'s own stop is not the run\'s end while another call works', () => {
    it('the older call stops by its own stopWhen, the newer goes on: the record is not completed, a cancel lands, no later call runs', async () => {
      const { s, journal } = await world();
      const did: number[] = [];
      const bIn = gate(), bGo = gate(), aP = gate(), aGo = gate();
      const a = settle(runDurable({ runId: 'r4', journal, ...P, model: threeCharges(), tools: chargeTool(did), stopWhen: ({ steps }: any) => steps.length >= 1,
        processors: [{ name: 'slow', processOutput: async (o: any) => { aP.open(); await aGo.p; return o; } }] } as never));
      await aP.p;
      const b = settle(runDurable({ runId: 'r4', journal, ...P, model: threeCharges(), tools: chargeTool(did, { n: 1, in: bIn, go: bGo }) } as never));
      await bIn.p;
      aGo.open();
      await a;
      expect(await status(s, 'r4'), 'the older call stopped by its own rule; the newer works on').not.toBe('completed');
      await cancelAgentRun(journal, 'r4', { reason: 'stop' });
      bGo.open();
      await b;
      expect(did, 'the charge the newer call was in ran; the next did not').toEqual([0, 1]);
      expect(await status(s, 'r4')).toBe('canceled');
    });
  });

  describe('a cancel lands on a run a living call works on', () => {
    it.each(['cancel', 'purge'] as const)('a failed second call, then %s: the first call\'s later charges do not run', async (act) => {
      const { s, journal } = await world();
      const did: number[] = [];
      const t1 = gate(), t1go = gate();
      const a = settle(runDurable({ runId: 'r5', journal, ...P, model: threeCharges(), tools: chargeTool(did, { n: 0, in: t1, go: t1go }) } as never));
      await t1.p;
      const b = await settle(runDurable({ runId: 'r5', journal, ...P, model: model(async () => { throw new Error('unused'); }),
        processors: [{ name: 'p', prepareStep: async () => { throw new Error('policy service 503'); }, processInput: async () => { throw new Error('policy service 503'); } }] } as never));
      expect(b).toHaveProperty('err');
      if (act === 'cancel') await cancelAgentRun(journal, 'r5', { reason: 'stop!' });
      else await expect(purgeRun(journal, 'r5')).rejects.toBeTruthy(); // an unfinished run is not purged unasked
      t1go.open();
      await a;
      if (act === 'cancel') {
        expect(did, 'only the charge in hand ran').toEqual([0]);
        expect(await status(s, 'r5')).toBe('canceled');
      } else {
        expect(await status(s, 'r5'), 'the run was not deleted').toBeDefined();
      }
    });

    it('a detached call fails while a direct call works: the record is not failed; a cancel lands; the direct call charges once and stops', async () => {
      const { s, journal } = await world();
      const did: number[] = [];
      const dIn = gate(), dGo = gate(), t1 = gate(), t1go = gate();
      const gnl = createGnl({ storage: s, agents: { a: { model: model(async () => { dIn.open(); await dGo.p; throw down(); }), tools: chargeTool(did) } } } as never) as any;
      const d = settle(gnl.run('a', { runId: 'r6', prompt: 'x' }));
      await dIn.p;
      const a = settle(runDurable({ runId: 'r6', journal, ...P, model: threeCharges(), tools: chargeTool(did, { n: 0, in: t1, go: t1go }) } as never));
      await t1.p;
      dGo.open();
      expect(await d).toHaveProperty('err');
      expect(await status(s, 'r6'), 'the detached call failed, the direct one works').not.toBe('failed');
      await cancelAgentRun(journal, 'r6', { reason: 'stop!' });
      t1go.open();
      await a;
      expect(did).toEqual([0]);
      expect(await status(s, 'r6')).toBe('canceled');
    });

    it('a workflow: a second call fails at step one while the first is in it; a cancel lands; step two never runs', async () => {
      const { s, journal } = await world();
      const did: string[] = []; const in1 = gate(), go1 = gate(); let entries = 0;
      const wf = workflow()
        .then(step('one', async () => { if (++entries === 2) throw new Error('step one 503'); in1.open(); await go1.p; did.push('one'); return 1; }))
        .then(step('two', async () => { did.push('two'); return 2; }));
      const gnl = createGnl({ storage: s, workflows: { w: wf } } as never) as any;
      const a = settle(gnl.runWorkflow('w', {}, { runId: 'w1' }));
      await in1.p;
      expect(await settle(gnl.runWorkflow('w', {}, { runId: 'w1' }))).toHaveProperty('err');
      expect(await status(s, 'w1')).not.toBe('failed');
      await cancelWorkflowRun(journal, 'w1', { reason: 'stop!' });
      go1.open();
      await a;
      expect(did).toEqual(['one']);
      expect(await status(s, 'w1')).toBe('canceled');
    });

    it('a network: a second call fails at its member while the first is in it; a cancel lands; the router asks no more', async () => {
      const { s, journal } = await world();
      const did: string[] = []; const inM = gate(), goM = gate(); let routed = 0;
      const router = model(async () => { routed++; return text(JSON.stringify(routed < 4 ? { action: 'route', agent: 'a', task: `t${routed}` } : { action: 'final', answer: 'done' })); });
      const gnl = createGnl({ storage: s, agents: { a: { model: model(async () => { did.push('member'); if (did.length === 1) { inM.open(); await goM.p; } return text('m'); }) } }, networks: { n: { router, agents: ['a'] } } } as never) as any;
      const a = settle(gnl.runNetwork('n', { runId: 'n1', task: 't', maxRetries: 0 }));
      await inM.p;
      const other = createGnl({ storage: s, agents: { a: { model: model(async () => { throw new Error('member 401'); }) } }, networks: { n: { router, agents: ['a'] } } } as never) as any;
      expect(await settle(other.runNetwork('n', { runId: 'n1', task: 't' }))).toHaveProperty('err');
      expect(await status(s, 'n1')).not.toBe('failed');
      await cancelAgentRun(journal, 'n1', { reason: 'stop!' });
      goM.open();
      await a;
      expect(did, 'only the member in hand ran').toEqual(['member']);
      expect(await status(s, 'n1')).toBe('canceled');
    });
  });

  describe('a completed answer is never rewritten', () => {
    it.each(['runDurable', 'streamDurable', 'gnl.run', 'gnl.stream'] as const)('asked again through %s without the processor: the recorded answer stays the masked one', async (again) => {
      const { s, journal } = await world();
      const m = () => model(async () => text('card SECRET'));
      const mask = [{ name: 'p', processOutput: async (o: any) => ({ ...o, text: o.text.replace(/SECRET/, '[MASKED]') }) }];
      await runDurable({ runId: 'r7', journal, ...P, model: m(), processors: mask } as never);
      expect(await readRunOutputOf(journal, 'r7')).toBe('card [MASKED]');
      const gnl = createGnl({ storage: s, agents: { a: { model: m() } } } as never) as any;
      await settle(again === 'runDurable' ? runDurable({ runId: 'r7', journal, ...P, model: m() } as never)
        : again === 'streamDurable' ? streamText({ runId: 'r7', journal, ...P, model: m() })
        : again === 'gnl.run' ? gnl.run('a', { runId: 'r7', prompt: 'x' })
        : gnl.stream('a', { runId: 'r7', prompt: 'x' }).then((r: any) => r.text));
      expect(await readRunOutputOf(journal, 'r7')).toBe('card [MASKED]');
      expect(await status(s, 'r7')).toBe('completed');
    });
  });

  describe('a run deleted under a living call, its id used again', () => {
    it.each(['a model step', 'an output processor'] as const)('the old call inside %s: the id is erased, a new call is refused, and the old one writes nothing into it', async (where) => {
      const { s, journal } = await world();
      const aIn = gate(), aGo = gate();
      const hold = async () => { aIn.open(); await aGo.p; };
      const a = settle(runDurable({ runId: 'r8', journal, ...P, prompt: 'OLD', model: model(async () => { if (where === 'a model step') await hold(); return text('OLD ANSWER'); }),
        processors: [{ name: 'p', processOutput: async (o: any) => { if (where !== 'a model step') await hold(); return o; } }] } as never));
      await aIn.p;
      await purgeRun(journal, 'r8', undefined, { allowUnfinished: true } as never);
      const b = await settle(runDurable({ runId: 'r8', journal, ...P, prompt: 'NEW', model: model(async () => text('NEW ANSWER')) } as never));
      expect(b).toMatchObject({ err: { name: 'RunErasedError' } });
      aGo.open();
      expect(await a).toHaveProperty('err');
      expect(await status(s, 'r8'), 'nothing of either call was written into the erased run').toBeUndefined();
    });
  });

  describe('a sweep does not take a run a living call executes', () => {
    // A run a call works on, wherever the call is (a tool body, a model call, an output processor), is kept by `keepUnfinished: false`.
    describe.each(['a side-effecting tool body', 'a model call', 'an output processor'] as const)('inside %s', (where) => {
      it('a sweep with a shorter horizon keeps the run, which then completes', async () => {
      const { s, journal } = await world();
      const inn = gate(), go = gate(); const hold = async (w: string) => { if (w === where) { inn.open(); await go.p; } };
      const pay = { description: 'pay', inputSchema: z.object({}), sideEffect: true, execute: async () => { await hold('a side-effecting tool body'); return 'ok'; } };
      const a = settle(runDurable({ runId: 'r9', journal, ...P, tools: { pay },
        model: model(async (o) => { if (toolResults(o)) { await hold('a model call'); return text('paid'); } return call('pay', {}, 'c1'); }),
        processors: [{ name: 'p', processOutput: async (o: any) => { await hold('an output processor'); return o; } }] } as never));
      await inn.p;
      await new Promise((r) => setTimeout(r, 30)); // the run is older than the horizon below: the only wait of the file
      const r: any = await sweepRuns(journal, { olderThanMs: 10, keepUnfinished: false } as never);
      expect(JSON.stringify(r.purged ?? []), 'the run a call executes is not swept').not.toContain('r9');
      go.open();
      expect(await a).toMatchObject({ ok: { text: 'paid' } });
      expect(await status(s, 'r9')).toBe('completed');
      });
    });
  });

  describe('gnl.follow after a masked answer never carries the raw text', () => {
    const mask = [{ name: 'mask', processOutput: async (o: any) => ({ ...o, text: o.text.replace(/SECRET-\d+/g, '[MASKED]'), messages: JSON.parse(JSON.stringify(o.messages).replace(/SECRET-\d+/g, '[MASKED]')) }) }];
    const follow = async (gnl: any, runId: string) => {
      const f = await gnl.follow(runId);
      const parts: any[] = [];
      for await (const p of f.fullStream) parts.push(p);
      return { parts, text: await f.text };
    };
    const logOf = async (journal: any, runId: string) => JSON.stringify(await readRunEvents(journal, runId, 0));

    it('a detached call failed, a direct call with the processor completed: the followed text, deltas and the event log hold no raw text', async () => {
      const { s, journal } = await world();
      let fail = true;
      const m = model(async () => { if (fail) throw down(400); return text('card SECRET-4242'); });
      const gnl = createGnl({ storage: s, agents: { a: { model: m, processors: mask } } } as never) as any;
      await settle(gnl.run('a', { runId: 'r10', prompt: 'x' }));
      fail = false;
      await runDurable({ runId: 'r10', journal, ...P, model: m, processors: mask } as never);
      const got = await follow(gnl, 'r10');
      expect(JSON.stringify(got), 'followed').not.toContain('SECRET');
      expect(got.text).toContain('[MASKED]');
      expect(await logOf(journal, 'r10'), 'event log').not.toContain('SECRET');
    });

    it('a run completed by a direct call only, then followed through a registry that has no processor', async () => {
      const { s, journal } = await world();
      const m = model(async () => text('card SECRET-1'));
      await runDurable({ runId: 'r11', journal, ...P, model: m, processors: [{ name: 'mask', processOutput: async (o: any) => ({ ...o, text: 'card [MASKED]' }) }] } as never);
      const gnl = createGnl({ storage: s, agents: { a: { model: m } } } as never) as any;
      const got = await follow(gnl, 'r11');
      expect(JSON.stringify(got)).not.toContain('SECRET');
      expect(await logOf(journal, 'r11')).not.toContain('SECRET');
    });
  });
});
