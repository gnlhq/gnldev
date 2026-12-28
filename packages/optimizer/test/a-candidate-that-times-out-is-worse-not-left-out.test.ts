// A model that was asked and did not answer within timeoutMs ran and failed: in a comparison it is a
// regression, not a scenario left out (only a model that could not be asked is left out).
import { describe, it, expect } from 'vitest';
import { createMockModel, finalTextResult } from '../../durable/test/mock.js';
import { DEFAULT_SUITE } from '@gnldev/experiment';
import { compareOnSuite } from '../src/index.js';

describe('a candidate that times out is worse, not left out', () => {
  it('the scenario it did not answer is a regression and stays in `compared`', async () => {
    const baseline = createMockModel(async () => finalTextResult('Thank you!'));
    baseline.modelId = 'base';
    const slow = createMockModel((o: any) => new Promise((_, reject) => { o.abortSignal?.addEventListener('abort', () => reject(o.abortSignal.reason)); }));
    slow.modelId = 'slow';
    const c = await compareOnSuite({ baseline, candidate: slow, scenarios: DEFAULT_SUITE.filter((s) => s.id === 'greeting'), timeoutMs: 150 });
    expect(c.compared).toEqual(['greeting']);
    expect(c.regressions).toEqual(['greeting']);
    expect(c.improvements).toEqual([]);
    expect(c.candidate.passRate).toBe(0);
    expect(c.candidate.timedOut).toBe(1);
  });
});
