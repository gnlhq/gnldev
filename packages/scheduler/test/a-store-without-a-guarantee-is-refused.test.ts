// The scheduler's triggers are run records like any other (two writes in one atomic batch, transitions
// by compare-and-set, fires dated by the store's clock). A journal without one of the store's
// guarantees used to get a plain-put fallback for each; now every entry refuses it. A store the store layer did not
// make (a wrapper or Proxy of one) keeps no guarantee at all (CHANGELOG: "missingGuarantees ... every guarantee for an
// object the store did not make"; "refuse a hand-made ... journal (or a wrapper or copy of a store's) at once with
// StorePortMissingError"), so the refusal names the way out and `missingGuarantees` names what it lacks.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal, JOURNAL_GUARANTEES, missingGuarantees, type Journal } from '@gnldev/durable';
import { scheduleWorkflow, pollScheduler, listTriggers, unscheduleWorkflow, pauseTrigger, resumeTrigger, createWorkflowWaker } from '../src/index.js';

function without(missing: string): Journal {
  const inner = new InMemoryJournal();
  return new Proxy(inner, {
    get(t, k) { if (k === missing) return undefined; const v = Reflect.get(t, k, t); return typeof v === 'function' ? v.bind(t) : v; },
    has(t, k) { return k === missing ? false : Reflect.has(t, k); },
  }) as never;
}
const runner = { runWorkflow: async () => ({ runId: 'x' }) };
const ENTRIES: Array<[string, (j: Journal) => unknown]> = [
  ['scheduleWorkflow', (j) => scheduleWorkflow(j, { id: 'n', name: 'w', every: 60_000 })],
  ['pollScheduler', (j) => pollScheduler(j, runner as never)],
  ['listTriggers', (j) => listTriggers(j)],
  ['unscheduleWorkflow', (j) => unscheduleWorkflow(j, { id: 'n' })],
  ['pauseTrigger', (j) => pauseTrigger(j, { id: 'n' })],
  ['resumeTrigger', (j) => resumeTrigger(j, { id: 'n' })],
  ['createWorkflowWaker', (j) => createWorkflowWaker({ journal: j as never, resume: async () => undefined as never })],
];
const refusal = async (enter: () => unknown) => { try { await enter(); return undefined; } catch (e) { return e as Error; } };

describe('the scheduler refuses a store without a guarantee', () => {
  for (const [entry, enter] of ENTRIES) {
    for (const missing of JOURNAL_GUARANTEES) {
      it(`${entry} without \`${missing}\`: refused, and the store port reports it missing`, async () => {
        const store = without(missing);
        expect(missingGuarantees(store)).toContain(missing);
        const err = await refusal(() => enter(store));
        expect(err).toMatchObject({ name: 'StorePortMissingError' });
        expect(err!.message).toContain('the store did not make');
      });
    }
  }
  it('a store the store layer made keeps every guarantee', () => {
    expect(missingGuarantees(new InMemoryJournal())).toEqual([]);
  });
});
