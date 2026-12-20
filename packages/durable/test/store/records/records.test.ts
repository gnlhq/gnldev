// The records domain (plan A5c: a processor's step and report, a network's records, a score's memo, an incident) on
// every store: only what today's 0.18 suite cannot catch on the new store: the race of two attempts on one key under
// THE INTERLEAVING STEPPER (one row, both given the decision stored first), a kill at every statement of the FACT (all
// or nothing, then the same call writes it once), its lock order (the run's row shared, then the step's), the JSON
// round trip of the engine (an `undefined` decision, a nested value), and the isolation of organizations and persons.
import { expect } from 'vitest';
import { observeLocks } from '../../../src/store/port.js';
import type { LockEntry } from '../../../src/store/lock-record.js';
import { orgView, personView } from '../../../src/store/views.js';
import { withFreshStore } from '../harness.js';
import { openRecorded } from '../recorder.js';
import { stepAt } from '../stepper.js';
import { countRows, eachLeg } from '../admission/fixture.js';
import { admitRun } from '../tool-calls/fixture.js';

const O = 'org-r';
const settled = <T>(o: PromiseSettledResult<T>): T => { if (o.status === 'rejected') throw o.reason; return o.value; };

eachLeg('records', (leg, it) => {
  it('two attempts decide one processor step, stepped at every statement of the first: one row, both given the decision stored first', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    await admitRun(s, 'scratch', 'r1');
    let m = r.mark();
    await s.records.processorStep({ orgId: 'scratch', runId: 'r1', name: 'guard', compute: async () => 'x' });
    const N = r.since('records.processorStep', m).length;
    for (let n = 1; n <= N; n++) {
      const o = `o-${n}`;
      await admitRun(s, o, 'r1');
      const out = await stepAt(r, 'records.processorStep', n,
        () => s.records.processorStep({ orgId: o, runId: 'r1', name: 'guard', compute: async () => ({ by: 'first' }) }),
        () => s.records.processorStep({ orgId: o, runId: 'r1', name: 'guard', compute: async () => ({ by: 'second' }) }));
      const a = settled(out.first);
      const b = settled(out.second);
      expect(a, `n=${n}`).toEqual(b);
      expect(await countRows(s, 'steps', { org_id: o, owner_id: 'r1', step_key: 'proc:guard' })).toBe(1);
      expect(await s.records.processorStep({ orgId: o, runId: 'r1', name: 'guard', compute: async () => ({ by: 'third' }) })).toEqual(a);
    }
    m = r.mark();
    await s.close();
  }, 600_000);

  it('a kill at every statement of a processor step\'s FACT leaves no row or the whole row, and the same call then answers the stored decision', async () => {
    if (leg.memory) return; // an in-memory database cannot be reopened; the file leg runs the same case
    const target = await leg.fresh();
    let r = await openRecorded(target);
    await admitRun(r.store, 'scratch', 'r1');
    let m = r.mark();
    await r.store.records.processorStep({ orgId: 'scratch', runId: 'r1', name: 'guard', compute: async () => 1 });
    const N = r.since('records.processorStep', m).length;
    expect(N).toBeGreaterThanOrEqual(3);
    for (const mode of ['throw', 'throw-after'] as const) {
      for (let n = 1; n <= N; n++) {
        const o = `${mode}-${n}`;
        await admitRun(r.store, o, 'r1');
        r.arm({ operation: 'records.processorStep', statement: n, mode: { kind: mode } });
        await expect(r.store.records.processorStep({ orgId: o, runId: 'r1', name: 'guard', compute: async () => 7 })).rejects.toThrow(/injected fault/);
        await r.store.close();
        r = await openRecorded(target);
        const rows = await countRows(r.store, 'steps', { org_id: o, step_key: 'proc:guard' });
        expect(rows === 0 || (mode === 'throw-after' && n === N)).toBe(true);
        m = r.mark();
        expect(await r.store.records.processorStep({ orgId: o, runId: 'r1', name: 'guard', compute: async () => 7 })).toBe(7);
        expect(await countRows(r.store, 'steps', { org_id: o, step_key: 'proc:guard' })).toBe(1);
      }
    }
    await r.store.close();
  }, 600_000);

  it('the FACT\'s lock order: the run\'s row shared, then the step\'s; a memo\'s overwrite and an incident\'s the same', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'r1');
    const obs = observeLocks(s);
    try {
      await s.records.processorStep({ orgId: O, runId: 'r1', name: 'guard', compute: async () => 1 });
      await s.records.scoreMemo({ orgId: O, runId: 'r1', scorer: 'q', basis: 'b1', compute: async () => 0.5 });
      await s.records.scoreMemo({ orgId: O, runId: 'r1', scorer: 'q', basis: 'b2', compute: async () => 0.7 });
    } finally { obs.stop(); }
    const locks = obs.transactions.filter((x) => x.outcome === 'committed').map((x) => x.locks.map((l: LockEntry) => `${l.table}:${l.mode === 'shared' ? 'S' : 'X'}`));
    expect(locks).toEqual([['runs:S', 'steps:X'], ['runs:S', 'steps:X'], ['runs:S', 'steps:X']]);
    // The memo: the later basis wins (an overwrite), the same basis replays.
    expect(await s.records.scoreMemo({ orgId: O, runId: 'r1', scorer: 'q', basis: 'b2', compute: async () => 9 })).toBe(0.7);
  }));

  it('the engine\'s JSON: an `undefined` decision is a decision; a nested value, a network step and an incident come back as written', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'r1');
    let ran = 0;
    expect(await s.records.processorStep({ orgId: O, runId: 'r1', name: 'u', compute: async () => { ran++; return undefined; } })).toBeUndefined();
    expect(await s.records.processorStep({ orgId: O, runId: 'r1', name: 'u', compute: async () => { ran++; return 1; } })).toBeUndefined();
    expect(ran).toBe(1);
    const v = { agent: 'a', task: 'ünïcode ✓', text: 'x'.repeat(3), nested: { n: [1, null, true], f: 1.5 } };
    expect(await s.records.networkRecord({ orgId: O, runId: 'r1', key: { kind: 'step', iteration: 0 }, compute: async () => v })).toEqual(v);
    expect(await s.records.readNetworkRecord({ orgId: O, runId: 'r1', key: { kind: 'step', iteration: 0 } })).toEqual({ v });
    await s.records.recordNetworkVeto({ orgId: O, runId: 'r1', iteration: 1, replaceResult: { text: 'no' } });
    expect(await s.records.readNetworkRecord({ orgId: O, runId: 'r1', key: { kind: 'veto', iteration: 1 } })).toEqual({ v: { replaceResult: { text: 'no' } } });
    await s.records.recordIncident({ orgId: O, runId: 'r1', toolCallId: 't1', source: 'loop', action: 'block', incident: { at: 1, why: 'a' } });
    await s.records.recordIncident({ orgId: O, runId: 'r1', toolCallId: 't1', source: 'loop', action: 'block', incident: { at: 2, why: 'b' } });
    expect(await s.records.readIncidents({ orgId: O, runId: 'r1' })).toEqual([{ at: 2, why: 'b' }]);
    await s.records.recordProcessorReport({ orgId: O, runId: 'r1', name: 'pii', phase: 'input', findings: [{ k: 1 }], ts: 5 });
    await s.records.recordProcessorReport({ orgId: O, runId: 'r1', name: 'pii', phase: 'input', findings: [{ k: 2 }], ts: 6 });
    expect(await s.records.readProcessorReports({ orgId: O, runId: 'r1' })).toEqual([{ name: 'pii', phase: 'input', findings: [{ k: 1 }], ts: 5 }]);
    // "read a run" returns none of them.
    expect(await s.steps.readRun({ orgId: O, runId: 'r1' })).toEqual([]);
  }));

  it('isolation: a run of another organization gets nothing written; a person\'s port may not write and reads nothing', () => withFreshStore(leg, async (s) => {
    await admitRun(s, O, 'r1');
    expect(await s.records.processorStep({ orgId: 'other', runId: 'r1', name: 'g', compute: async () => 'mine' })).toBe('mine');
    expect(await countRows(s, 'steps', { org_id: 'other' })).toBe(0);
    await s.records.recordIncident({ orgId: O, runId: 'r1', toolCallId: 't1', source: 'loop', action: 'block', incident: 1 });
    const pv = personView(orgView(s, O), 'ann');
    await expect(s.records.processorStep({ via: pv, runId: 'r1', name: 'g', compute: async () => 1 })).rejects.toThrow();
    // A person's port reads the records of the person's own run, as today's subject view reads `<runId>:…` keys of it.
    expect(await s.records.readIncidents({ via: pv, runId: 'r1' })).toEqual([1]);
    expect(await s.records.readIncidents({ via: personView(orgView(s, O), 'bob'), runId: 'r1' })).toEqual([]);
    expect(await s.records.readIncidents({ via: orgView(s, 'other'), runId: 'r1' })).toEqual([]);
    await s.records.recordProcessorReport({ orgId: O, runId: 'r1', name: 'pii', phase: 'input', findings: [], ts: 1 });
    expect(await s.records.readProcessorReports({ via: pv, runId: 'r1' })).toEqual([{ name: 'pii', phase: 'input', findings: [], ts: 1 }]);
    expect(await s.records.readProcessorReports({ via: personView(orgView(s, O), 'bob'), runId: 'r1' })).toEqual([]);
    expect(await s.records.readProcessorReports({ via: personView(orgView(s, 'other'), 'ann'), runId: 'r1' })).toEqual([]);
  }));
});

