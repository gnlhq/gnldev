// MONEY: a cancel (or the caller's own signal) that lands while `recover()` asks whether a body's effect happened must not let the body
// start again: it paid once, the run ends canceled, and the step stays in doubt. Plain, in a retry, in a fallback, in a parallel leg, nested.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { workflow, step, retry, asStep, cancelWorkflowRun, getWorkflowRunStatus } from '@gnldev/workflow';
import { createGnl, toJournal } from '../src/index.js';
import { STORES } from './cancel-test-stores.js';
import { signal, latch } from './karar-a/rig.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });

const WHERE = ['plain', 'retry', 'fallback', 'parallel', 'nested'] as const;
const HOW = ['cancel', 'signal'] as const;

describe.each(STORES)('a cancel during recover() starts no body — %s', (_name, make) => {
  describe.each(WHERE)('%s', (where) => {
    it.each(HOW)('by the run\'s %s: the body ran once, the answer is canceled', async (how) => {
      const storage = await make(); const journal = toJournal(storage.runs as never) as never;
      let ran = 0; let ask = false; const asked = signal(); const held = latch(); const stop = new AbortController();
      const eff = { sideEffect: true, recover: async () => { if (!ask) throw new Error('bank down'); asked.fire(); await held.opened; return { done: false }; } };
      const pay = step('pay', async () => { ran++; if (ran === 1) throw new Error('t/o'); return 'rc'; }, eff);
      const flow = where === 'plain' ? workflow().then(pay)
        : where === 'retry' ? workflow().then(retry(pay, { attempts: 3 }))
        : where === 'fallback' ? workflow().then(retry(step('main', async () => { throw new Error('m'); }), { attempts: 1, fallback: pay }))
        : where === 'parallel' ? workflow().parallel([pay, step('x', async () => 1)], 'p')
        : workflow().then(asStep('in', workflow().then(pay)));
      const gnl = createGnl({ journal, workflows: { flow } } as never) as any;
      await gnl.runWorkflow('flow', {}, { runId: 'r' }).catch(() => undefined);
      expect(ran, 'setup: the body paid and threw').toBe(1);
      ask = true;
      const p = gnl.runWorkflow('flow', {}, { runId: 'r', signal: stop.signal }).then((r: any) => (r.canceled ? 'canceled' : r.suspended ? 'suspended' : r.output), (e: Error) => `threw ${e.name}`);
      await asked.fired; // by order: recover() is being asked
      if (how === 'cancel') await cancelWorkflowRun(journal, 'r', { reason: 'stop' }); else stop.abort(new Error('stop'));
      held.open();
      const answer = await p;
      expect(ran, 'no body after the cancel').toBe(1);
      expect(answer).toBe('canceled');
      if (how === 'cancel') expect((await getWorkflowRunStatus(journal, 'r'))?.status).toBe('canceled');
    });
  });
});
