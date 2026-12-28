// In bestForm a scenario that hit timeoutMs ran and failed: the form's pass rate is 0 (not "no scenario
// the model could be asked for"), and it is not counted as errored.
import { describe, it, expect } from 'vitest';
import { createMockModel, finalTextResult } from '../../durable/test/mock.js';
import { DEFAULT_SUITE } from '@gnldev/experiment';
import { bestForm, promptSection } from '../src/index.js';

describe('a form that times out counts as failed', () => {
  it('the form whose prompt makes the model hang has pass rate 0 and errored 0; the other one is best', async () => {
    const model = createMockModel(async (o: any) => {
      if (JSON.stringify(o.prompt).includes('HANG-RULE')) return new Promise((_, reject) => { o.abortSignal?.addEventListener('abort', () => reject(o.abortSignal.reason)); });
      return finalTextResult('Thank you!');
    });
    model.modelId = 'm';
    const r = await bestForm({
      model, scenarios: DEFAULT_SUITE.filter((s) => s.id === 'greeting'), trials: 1, timeoutMs: 150,
      components: { hang: promptSection('HANG-RULE') },
    });
    const form = (k: string) => r.forms.find((f) => f.components.join() === k)!;
    expect(form('hang').passRate.value).toBe(0);
    expect(form('hang').errored).toBe(0);
    expect(form('').passRate.value).toBe(1);
    expect(r.best!.components).toEqual([]);
  });
});
