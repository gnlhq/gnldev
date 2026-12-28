// The report recommends a candidate for doing the recorded work. A run it gave no answer to (a time-out, a model error)
// is work it did not do: it counts against it and is named, and the newest replay of a candidate decides over an older
// one. A run that had nothing to replay says nothing about the candidate.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal, runDurable } from '@gnldev/durable';
import { replayCounterfactual } from '@gnldev/experiment';
import { createMockModel, finalTextResult } from '../../durable/test/mock.js';
import { diagnoseAgent, listExperiments, renderReport, replayAgent, saveExperiment, type AgentDiagnosis, type ExperimentRecord } from '../src/index.js';

const diagnosis = {
  agent: 'support', runs: 10, modelSteps: 10, costUsd: 1, inputTokens: 1000, outputTokens: 100, cachedTokens: 0, cacheWriteTokens: 0, byModel: {},
  repeatedPrefix: { tokens: 0, uncachedTokens: 0, cacheableUncachedTokens: 0, share: 0, medianOpening: 0 },
  sharedInstructions: { estimatedTokens: 0, cacheableUncachedTokens: 0, runs: 0, share: 0 },
  oldToolOutput: { estimatedTokens: 0, share: 0, keepLast: 2 }, findings: [], notes: [],
} as AgentDiagnosis;
const DAY = (d: number) => Date.UTC(2026, 11, d);
const NO_ANSWER = 'no answer within 120000 ms';

/** One kept replay over ten runs: `silent` of them ended with `error`, the rest did the same work (but for `diverged`). */
const kept = (model: string, at: number, x: { silent?: number; error?: string; diverged?: number; missed?: number; costRatio?: number; keepLast?: number } = {}): ExperimentRecord => {
  const silent = x.silent ?? 0, replayed = 10 - silent, costRatio = x.costRatio ?? 0.5;
  return {
    v: 1, at, agent: 'support', model, limit: 10, runs: [], ...(x.keepLast !== undefined ? { keepLast: x.keepLast } : {}),
    errors: Array.from({ length: silent }, (_, i) => ({ runId: `r${replayed + i + 1}`, error: x.error ?? NO_ANSWER })),
    summary: {
      replayed, diverged: x.diverged ?? 0, divergenceRate: replayed ? (x.diverged ?? 0) / replayed : NaN, missedCallRuns: x.missed ?? 0, reorderedRuns: 0,
      recordedCostUsd: 1, candidateCostUsd: costRatio, costRatio, recordedTokens: 100, candidateTokens: 50, priced: true,
    },
  };
};
const report = (...experiments: ExperimentRecord[]) => renderReport({ agent: 'support', diagnosis, experiments, generatedAt: DAY(28) });
/** What the report recommends: its own section, and the candidate it names in bold. */
const advice = (md: string) => md.slice(md.indexOf('## Recommendation'));
const recommended = (md: string) => /^\*\*(.+?)\*\*(.*?) did the same work/m.exec(advice(md))?.slice(1, 3).join('');

describe('a candidate that gave no answer', () => {
  it('one clean replay and nine time-outs: not recommended, however cheap, and the time-outs are named', () => {
    const md = report(kept('slow', DAY(1), { silent: 9, costRatio: 0.01 }));
    expect(recommended(md)).toBeUndefined();
    expect(advice(md)).toContain('No candidate has yet done the same work on every replayed run');
    expect(advice(md)).toContain(`- slow: of 10 runs it was asked for, it gave no answer in 9 (r2: ${NO_ANSWER}).`);
    expect(md).toContain('| slow | 1 (+9 no answer) |');
  });

  it.each([[1, 'a time-out', NO_ANSWER], [1, 'a model error', 'insufficient quota'], [10, 'every run', NO_ANSWER]])('%i silent run (%s) is enough', (silent, _what, error) => {
    const md = report(kept('small', DAY(1), { silent, error }));
    expect(recommended(md)).toBeUndefined();
    expect(advice(md)).toContain(`it gave no answer in ${silent} (r${11 - silent}: ${error})`);
  });

  it('it does not stand in the way of a dearer one that did all the work', () => {
    expect(recommended(report(kept('slow', DAY(2), { silent: 1, costRatio: 0.01 }), kept('steady', DAY(1), { costRatio: 0.4 })))).toBe('steady');
  });

  it('everything it fell short in is told, not the first thing alone', () => {
    expect(advice(report(kept('small', DAY(1), { silent: 2, diverged: 3, missed: 1 })))).toContain(`- small: of 10 runs it was asked for, it did different work in 3, skipped a call in 1, gave no answer in 2 (r9: ${NO_ANSWER}).`);
  });
});

describe('the newest replay of a candidate decides', () => {
  const clean = (at: number) => kept('small', at), silent = (at: number) => kept('small', at, { silent: 4 });

  it.each([['newest first', true], ['oldest first', false]])('it held up, then it did not: not recommended (%s)', (_order, newestFirst) => {
    const all = [silent(DAY(9)), clean(DAY(2))];
    const md = report(...(newestFirst ? all : all.reverse()));
    expect(recommended(md)).toBeUndefined();
    expect(advice(md)).toContain('it gave no answer in 4');
  });

  it('it did not, and now holds up: recommended on the runs it held up in, with the earlier replay named', () => {
    const md = report(clean(DAY(9)), silent(DAY(2)));
    expect(recommended(md)).toBe('small');
    expect(advice(md)).toContain('in every one of 10 replayed runs');
    expect(advice(md)).toContain(`Earlier replays of it did not hold up: 2026-12-02 it gave no answer in 4 (r7: ${NO_ANSWER}).`);
  });

  it('the same model with old output left out is another candidate', () => {
    const md = report(kept('small', DAY(9), { silent: 4, keepLast: 2 }), clean(DAY(2)));
    expect(recommended(md)).toBe('small');
    expect(advice(md)).not.toContain('did not hold up');
    expect(recommended(report(silent(DAY(9)), kept('small', DAY(2), { keepLast: 2 })))).toBe('small + old output left out after 2 steps');
  });
});

describe('from the runs themselves', () => {
  const agentRuns = async (n: number) => {
    const journal = new InMemoryJournal();
    for (let i = 1; i <= n; i++) await runDurable({ runId: `r${i}`, journal, agentName: 'support', prompt: `question ${i}`, model: createMockModel(async () => finalTextResult('ok')) } as never);
    return journal;
  };
  const tried = async (journal: InMemoryJournal, model: ReturnType<typeof createMockModel>) => {
    await saveExperiment(journal, { agent: 'support', model: 'small', limit: 10, result: await replayAgent({ journal, agent: 'support', model, limit: 10, concurrency: 1 } as never) });
    return renderReport({ agent: 'support', diagnosis: await diagnoseAgent({ journal, agent: 'support' }), experiments: await listExperiments({ journal, agent: 'support' }) });
  };

  it('a candidate whose provider broke off in one run of two is not recommended; one that answers both is', async () => {
    let n = 0;
    const md = await tried(await agentRuns(2), createMockModel(async () => { if (++n === 2) throw new Error('insufficient quota'); return finalTextResult('ok'); }));
    expect(recommended(md)).toBeUndefined();
    expect(advice(md)).toMatch(/- small: of 2 runs it was asked for, it gave no answer in 1 \(r[12]: insufficient quota\)\./);
    expect(recommended(await tried(await agentRuns(2), createMockModel(async () => finalTextResult('ok'))))).toBe('small');
  });

  it('a run with nothing recorded to replay does not count against the candidate, and is told apart', async () => {
    // The refusal's own words: all a kept record holds of it.
    const sentence = await replayCounterfactual({ journal: new InMemoryJournal(), runId: 'r9', model: createMockModel(async () => finalTextResult('ok')) } as never).then(() => { throw new Error('it was replayed'); }, (e: Error) => e.message);
    const md = report(kept('small', DAY(1), { silent: 2, error: sentence }));
    expect(recommended(md)).toBe('small');
    expect(md).toContain('| small | 8 (+2 not replayable) |');
  });
});
