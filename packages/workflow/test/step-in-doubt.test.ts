// A side-effect step that threw (KARAR K5): `recover()` is asked at once: done = the step's output, not done = an ordinary failure,
// it threw or answered nonsense = the run waits and says the step's OWN error (the recover error beside it). A step says it did
// nothing with `StepDidNotRunError` (an ordinary failure, with or without `retry`); that mark counts on the thrown error only, not
// on its `cause`, and a tool's `ToolDidNotRunError` is no mark for a step. A verdict of 'landed' needs the step's output.
import { describe, it, expect } from 'vitest';
import { workflow, step, retry, resolveWorkflowStep, StepDidNotRunError, RetryExhaustedError, getWorkflowRunStatus } from '../src/index.js';
import { ToolDidNotRunError } from '../../durable/src/errors.js';
import { storeJournal, sqliteJournal, stepRowOf } from './fixtures/store-journal.js';

const WORLDS: Array<[string, () => object]> = [['in-memory', storeJournal], ['sqlite', sqliteJournal]];
const settled = (p: Promise<unknown>) => p.then((v) => ({ answered: v }), (e: unknown) => ({ threw: e as Error }));

describe.each(WORLDS)('a side-effect step in doubt — %s', (_world, mk) => {
  describe('recover()', () => {
    it.each([
      ['done', async () => ({ done: true as const, output: 'found' }), { answered: { status: 'completed', output: 'found' } }],
      ['not done', async () => ({ done: false as const }), { threw: { message: expect.stringContaining('the effect failed') } }],
    ])('says %s: at once, without a person', async (_n, recover, expected) => {
      const journal = mk(); let body = 0;
      const wf = workflow<any>().then(step('pay', async () => { body++; throw new Error('the effect failed'); }, { sideEffect: true, recover }));
      expect(await settled(wf.runResumable({}, { runId: 'x', journal } as never))).toMatchObject(expected);
      expect(body).toBe(1);
    });

    it('throws: the run waits, the reason carries the step\'s OWN error and the recover error beside it', async () => {
      const journal = mk();
      const wf = workflow<any>().then(step('pay', async () => { throw new Error('connection reset'); }, { sideEffect: true, recover: async () => { throw new Error('lookup down'); } }));
      const got = await wf.runResumable({}, { runId: 'x', journal } as never) as any;
      expect(got).toMatchObject({ status: 'suspended', waitId: 'outcome:wf:pay', reason: { kind: 'outcome', stepId: 'pay', message: expect.stringContaining('connection reset'), recoverError: expect.stringContaining('lookup down') } });
      expect(got.reason.message).not.toContain('lookup down');
    });
  });

  describe('StepDidNotRunError', () => {
    it('without retry: an ordinary failure, the run fails (it does not wait), the step is tried again by the next start', async () => {
      const journal = mk(); let body = 0;
      const wf = workflow<any>().then(step('pay', async () => { body++; if (body === 1) throw new StepDidNotRunError('connection refused'); return 'receipt'; }, { sideEffect: true }));
      const first = await settled(wf.runResumable({}, { runId: 'x', journal } as never));
      expect(first).toMatchObject({ threw: { message: expect.stringContaining('connection refused') } });
      expect((await getWorkflowRunStatus(journal, 'x'))?.status).toBe('failed');
      expect(await wf.runResumable({}, { runId: 'x', journal } as never)).toMatchObject({ status: 'completed', output: 'receipt' });
      expect(body).toBe(2);
    });

    it('with retry: attempts are spent and the fallback may stand in, since nothing was sent', async () => {
      const journal = mk(); let body = 0; let fb = 0;
      const wf = workflow<any>().then(retry(step('pay', async () => { body++; throw new StepDidNotRunError('connection refused'); }, { sideEffect: true }),
        { attempts: 3, backoffMs: 0, fallback: step('payOther', async () => { fb++; return 'receipt-2'; }, { sideEffect: true }) }));
      expect(await wf.runResumable({}, { runId: 'x', journal } as never)).toMatchObject({ status: 'completed', output: 'receipt-2' });
      expect({ body, fb }).toEqual({ body: 3, fb: 1 });
    });

    it('with retry and no fallback: exhausted after its attempts', async () => {
      const journal = mk(); let body = 0;
      const wf = workflow<any>().then(retry(step('pay', async () => { body++; throw new StepDidNotRunError('refused'); }, { sideEffect: true }), { attempts: 2, backoffMs: 0 }));
      expect(await settled(wf.runResumable({}, { runId: 'x', journal } as never))).toMatchObject({ threw: { name: 'RetryExhaustedError' } });
      expect(body).toBe(2);
      expect(RetryExhaustedError).toBeDefined();
    });

    it('on `cause` it does not count: the run waits for a person', async () => {
      const journal = mk();
      const wf = workflow<any>().then(step('pay', async () => { throw new Error('wrapped', { cause: new StepDidNotRunError('refused') }); }, { sideEffect: true }));
      expect(await wf.runResumable({}, { runId: 'x', journal } as never)).toMatchObject({ status: 'suspended', reason: { kind: 'outcome' } });
    });

    it('a tool\'s ToolDidNotRunError is no mark for a step: the run waits', async () => {
      const journal = mk();
      const wf = workflow<any>().then(step('pay', async () => { throw new ToolDidNotRunError('refused' as never); }, { sideEffect: true }));
      expect(await wf.runResumable({}, { runId: 'x', journal } as never)).toMatchObject({ status: 'suspended', reason: { kind: 'outcome' } });
    });
  });

  describe('the person\'s answer', () => {
    it('`landed` needs the step\'s output (`null` for none); `null` is read by the next step', async () => {
      const journal = mk();
      const wf = workflow<any>().then(step('pay', async () => { throw new Error('lost'); }, { sideEffect: true })).then(step('next', async (x: unknown) => ({ got: x })));
      expect(await wf.runResumable({}, { runId: 'x', journal } as never)).toMatchObject({ status: 'suspended' });
      await expect(resolveWorkflowStep(journal as never, { runId: 'x', stepKey: 'wf:pay' }, { kind: 'landed' } as never)).rejects.toThrow(/needs the step's output/);
      expect((await stepRowOf(journal, 'x', 'pay'))?.state).toBe('failed'); // nothing was written
      expect(await resolveWorkflowStep(journal as never, { runId: 'x', stepKey: 'wf:pay' }, { kind: 'landed', output: null })).toBe(true);
      expect(await wf.runResumable({}, { runId: 'x', journal } as never)).toMatchObject({ status: 'completed', output: { got: null } });
    });
  });
});
