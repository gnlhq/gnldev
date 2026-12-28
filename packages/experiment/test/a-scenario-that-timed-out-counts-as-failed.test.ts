// A scenario that hit `timeoutMs` was asked and did not answer: it counts as run and failed in passRate,
// carries `timedOut: true` and a failures line. A scenario that could not be asked keeps its `error` and
// stays out of passRate. (Before: time-outs were `error`s, so one pass and three time-outs read as 100%.)
import { describe, it, expect } from 'vitest';
import { createMockModel, finalTextResult } from '../../durable/test/mock.js';
import { DEFAULT_SUITE, runSuite } from '../src/index.js';

const byId = (id: string) => DEFAULT_SUITE.find((s) => s.id === id)!;
const hang = (o: any) => new Promise<never>((_, reject) => { o.abortSignal?.addEventListener('abort', () => reject(o.abortSignal.reason)); });

describe('a scenario that timed out counts as failed', () => {
  it('one pass and three time-outs is a pass rate of 0.25, not 1', async () => {
    const m = createMockModel(async (o: any) => (JSON.stringify(o.prompt).includes('Hi! Just saying thanks') ? finalTextResult('Thank you!') : hang(o)));
    m.modelId = 'one-of-four';
    const r = await runSuite({ model: m, scenarios: ['greeting', 'summarize', 'translate', 'arithmetic'].map(byId), timeoutMs: 150 });
    expect(r.passRate).toBe(0.25);
    expect(r.timedOut).toBe(3);
    expect(r.errored).toBe(0);
    const g = r.results.find((x) => x.id === 'greeting')!;
    expect(g.pass).toBe(true);
    expect(g.timedOut).toBeUndefined();
    for (const x of r.results.filter((y) => y.id !== 'greeting')) {
      expect(x).toMatchObject({ pass: false, timedOut: true, failures: ['no answer within 150 ms'] });
      expect(x.error).toBeUndefined();
    }
  });

  it('a suite of only time-outs has a pass rate of 0 (not NaN)', async () => {
    const m = createMockModel(async (o: any) => hang(o));
    m.modelId = 'hung';
    const r = await runSuite({ model: m, scenarios: [byId('summarize'), byId('translate')], timeoutMs: 100 });
    expect(r.passRate).toBe(0);
    expect(r.timedOut).toBe(2);
    expect(r.errored).toBe(0);
  });

  it('a pass, a fail, a time-out and a could-not-be-asked error: 1 of 3 ran-and-passed, 1 errored, 1 timed out', async () => {
    const m = createMockModel(async (o: any) => {
      const p = JSON.stringify(o.prompt);
      if (p.includes('Hi! Just saying thanks')) return finalTextResult('Thank you!'); // greeting: pass
      if (p.includes('17 times 23')) return finalTextResult('I do not know.'); // arithmetic: fail
      if (p.includes('Summarize:')) return hang(o); // summarize: time-out
      throw new Error('Not Found'); // translate: could not be asked
    });
    m.modelId = 'mixed';
    const r = await runSuite({ model: m, scenarios: ['greeting', 'arithmetic', 'summarize', 'translate'].map(byId), timeoutMs: 150 });
    const res = (id: string) => r.results.find((x) => x.id === id)!;
    expect(res('greeting').pass).toBe(true);
    expect(res('arithmetic')).toMatchObject({ pass: false });
    expect(res('arithmetic').timedOut).toBeUndefined();
    expect(res('arithmetic').failures).toHaveLength(1);
    expect(res('summarize')).toMatchObject({ pass: false, timedOut: true, failures: ['no answer within 150 ms'] });
    expect(res('translate')).toMatchObject({ pass: false, failures: [] });
    expect(res('translate').error).toMatch(/^model call failed: Not Found/);
    expect(res('translate').timedOut).toBeUndefined();
    expect(r.errored).toBe(1);
    expect(r.timedOut).toBe(1);
    expect(r.passRate).toBe(1 / 3);
  });

  it('a suite where nothing timed out reports timedOut 0', async () => {
    const m = createMockModel(async () => finalTextResult('Thank you!'));
    const r = await runSuite({ model: m, scenarios: [byId('greeting')], timeoutMs: 5000 });
    expect(r.timedOut).toBe(0);
    expect(r.passRate).toBe(1);
  });
});
