// A play that did not finish (the connection broke off) showed nothing. A scenario with one has not passed, it says how
// many there were and what the first ended with; and a form with unfinished runs is never the best one, whatever the
// runs that did finish scored.
import { describe, it, expect } from 'vitest';
import type { Scenario } from '@gnldev/experiment';
import { createMockModel, finalTextResult } from '../../durable/test/mock.js';
import { bestForm, measureAgent, promptSection, runScenarios, type SavedScenario } from '../src/index.js';

const usage = { inputTokens: 100, outputTokens: 10 };
const textOf = (o: any) => JSON.stringify(o.prompt);
const systemOf = (o: any) => String(o.prompt.find((p: any) => p.role === 'system')?.content ?? '');
/** Answers right, except in the plays named: those break off with the error given. */
const breaking = (plays: Record<number, string>) => {
  let n = 0;
  return createMockModel(async () => { const broke = plays[++n]; if (broke) throw new Error(broke); return finalTextResult('Order 42 has shipped.'); });
};
const saved = (id: string): SavedScenario => ({
  v: 1, id, title: id, agent: 'a', by: 'me', at: 1, from: { playground: true }, system: 's',
  messages: [{ role: 'user', content: `where is ${id}?` }], results: [], answers: [], expect: { answerIncludes: ['shipped'] },
});
const run = (model: any, scenarios: SavedScenario[], trials = 3) => runScenarios({ model, scenarios, trials, concurrency: 1 });

describe('runScenarios', () => {
  it('two plays of three break off: the scenario has not passed, and tells how many and why', async () => {
    const r = await run(breaking({ 2: 'socket hang up', 3: 'other side closed' }), [saved('s1')]);
    expect(r.allPassed).toBe(0);
    expect(r.scenarios[0]).toMatchObject({ passed: 1, failed: 0, undetermined: 0, errored: 2, error: 'socket hang up' });
    // The rate is over the plays that ran, and says over how few.
    expect(r.scenarios[0]!.passRate).toMatchObject({ value: 1, n: 1 });
  });

  it('it is counted scenario by scenario: the one beside it, whose every play finished, has passed', async () => {
    const r = await run(breaking({ 5: 'socket hang up' }), [saved('s1'), saved('s2')]);
    expect(r.allPassed).toBe(1);
    expect(r.scenarios.map((s) => [s.id, s.passed, s.errored, s.error])).toEqual([['s1', 3, 0, undefined], ['s2', 2, 1, 'socket hang up']]);
    expect(r.scenarios[0]).not.toHaveProperty('error');
  });

  it('no play finished: not passed, and no rate is made up', async () => {
    const r = await run(breaking({ 1: 'socket hang up', 2: 'x', 3: 'x' }), [saved('s1')]);
    expect(r.allPassed).toBe(0);
    expect(r.scenarios[0]).toMatchObject({ passed: 0, errored: 3, error: 'socket hang up', passRate: { n: 0 } });
    expect(r.scenarios[0]!.passRate.value).toBeNaN();
  });
});

describe('the playground', () => {
  it('counts the plays that broke off for each definition by itself, with the first error of each', async () => {
    const model = createMockModel(async (o: any) => {
      if (systemOf(o).includes('old')) { if (++old === 2) throw new Error('other side closed'); } else if (++now >= 2) throw new Error(now === 2 ? 'socket hang up' : 'later');
      return finalTextResult('Order 42 has shipped.');
    });
    let now = 0, old = 0;
    const r = await measureAgent({
      agent: { system: 'new', tools: [] }, compareTo: { system: 'old', tools: [] }, model, trials: 3, concurrency: 1,
      messages: [{ role: 'user', content: 'where is 42?' }], expect: { answerIncludes: ['shipped'] },
    });
    expect(r.measure).toMatchObject({ passed: 1, failed: 0, undetermined: 0, errored: 2, error: 'socket hang up' });
    expect(r.compared).toMatchObject({ passed: 2, failed: 0, undetermined: 0, errored: 1, error: 'other side closed' });
  });

  it('every play finished: no error is told', async () => {
    const r = await measureAgent({ agent: { system: 's', tools: [] }, model: breaking({}), trials: 2, messages: [{ role: 'user', content: 'where is 42?' }], expect: { answerIncludes: ['shipped'] } });
    expect(r.measure).toMatchObject({ passed: 2, errored: 0 });
    expect(r.measure).not.toHaveProperty('error');
  });
});

describe('bestForm', () => {
  const RULE = 'Say where the order is.', TONE = 'Be warm, polite and brief in every answer.';
  const scenarios: Scenario[] = ['41', '42'].map((id) => ({ id, category: 'support', system: '', prompt: `Where is order ${id}?`, tools: {}, expect: { answerIncludes: ['shipped'] } }));
  /** Right only when told the rule. `breaksOff` says which question, asked with which prompt, never gets an answer. */
  const model = (breaksOff: (system: string, prompt: string) => boolean) => {
    const m = createMockModel(async (o: any) => {
      const system = systemOf(o);
      if (breaksOff(system, textOf(o))) throw new Error('socket hang up');
      return { content: [{ type: 'text', text: system.includes(RULE) ? 'It has shipped.' : 'I do not know.' }], finishReason: 'stop', usage: { ...usage, inputTokens: 100 + system.length }, response: { modelId: 'm' } };
    });
    m.modelId = 'm';
    return m;
  };
  const search = (breaksOff: Parameters<typeof model>[0], extra: { target?: number } = {}) =>
    bestForm({ model: model(breaksOff), scenarios, trials: 1, components: { rule: promptSection(RULE), tone: promptSection(TONE) }, ...extra });
  const named = (r: Awaited<ReturnType<typeof search>>, name: string) => r.forms.find((f) => f.components.join() === name)!;

  it('the cheapest form answered one question and broke off on the other: the dearer one, measured in full, is best', async () => {
    const r = await search((system, prompt) => system.includes(RULE) && !system.includes(TONE) && prompt.includes('42'));
    expect(named(r, 'rule')).toMatchObject({ errored: 1, passRate: { value: 1, n: 1 } });
    expect(named(r, 'rule').tokens).toBeLessThan(named(r, 'rule,tone').tokens);
    expect(r.best!.components).toEqual(['rule', 'tone']);
    expect(r.best!.errored).toBe(0);
  });

  it('nothing breaks off: the cheapest one is best', async () => {
    expect((await search(() => false)).best!.components).toEqual(['rule']);
  });

  it('the only form that reaches the target did not finish: no form reached it', async () => {
    const breaksOff = (system: string, prompt: string) => system.includes(RULE) && prompt.includes('42');
    await expect(search(breaksOff, { target: 1 })).rejects.toThrow(/no form reached the target pass rate 1/);
    expect((await search(breaksOff)).best).toBeUndefined();
  });

  it.each([undefined, 1])('every form had runs that did not finish: none is best, and all are listed (target %s)', async (target) => {
    const r = await search((_, prompt) => prompt.includes('42'), target !== undefined ? { target } : {});
    expect(r.best).toBeUndefined();
    expect(r.forms).toHaveLength(4);
    expect(r.forms.every((f) => f.errored === 1)).toBe(true);
  });
});
