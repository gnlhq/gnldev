// THE STORE LAYER'S FAULT INJECTION (A1, PL65f): a test opens a store whose chosen operation fails at a chosen
// statement, or answers as a broken store would, on every store implementation; the failed operation's
// transaction leaves nothing written.
import { describe, expect } from 'vitest';
import { LEGS, legIt } from './harness.js';
import { InjectedFault, openWithFaults, type FaultyStore } from './faults.js';

const step = (name: string) => ({ step: name, outcome: 'done' as const });
/** A broken store's answer to a read: no rows (a SQL result, or a MongoDB cursor's array). */
const noRows = (r: unknown) => (Array.isArray(r) ? [] : { rows: [], rowCount: 0 });

for (const leg of LEGS) {
  describe(`the fault injection on ${leg.name}`, () => {
    const it = (name: string, fn: (f: FaultyStore) => Promise<void>) => legIt(leg, name, async () => {
      const f = await openWithFaults(await leg.fresh());
      try { await fn(f); } finally { await f.store.close(); }
    });

    it('every statement is known by the operation that sent it, counted from 1 per call', async (f) => {
      f.statements.length = 0;
      await f.store.schema.recordStepEnd(step('count-me'));
      const sent = f.of('schema.recordStepEnd');
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.map((x) => x.n)).toEqual(sent.map((_, i) => i + 1));
      expect(f.statements.every((x) => x.operation === 'schema.recordStepEnd')).toBe(true);
    });

    it('a chosen statement fails before it is sent: the operation throws the injected error and nothing is written', async (f) => {
      f.arm({ operation: 'schema.recordDebtNote', statement: 1, mode: { kind: 'throw' } });
      await expect(f.store.schema.recordDebtNote({ step: 'note-a', blockedBy: 'x' })).rejects.toBeInstanceOf(InjectedFault);
      expect((await f.store.schema.readSteps()).map((s) => s.step)).not.toContain('note-a');
      // The fault fired once: the next call goes through.
      await f.store.schema.recordDebtNote({ step: 'note-a', blockedBy: 'x' });
      expect((await f.store.schema.readSteps()).map((s) => s.step)).toContain('note-a');
    });

    it('the LAST statement of a transaction runs and then fails: the whole transaction leaves nothing written, and is not retried', async (f) => {
      f.statements.length = 0;
      await f.store.schema.recordStepEnd(step('learn'));
      const n = f.of('schema.recordStepEnd').length;
      f.statements.length = 0;
      f.arm({ operation: 'schema.recordStepEnd', statement: n, mode: { kind: 'throw-after' } });
      await expect(f.store.schema.recordStepEnd(step('lost'))).rejects.toBeInstanceOf(InjectedFault);
      const sent = f.of('schema.recordStepEnd');
      expect(sent.map((x) => x.n)).toEqual(Array.from({ length: n }, (_, i) => i + 1));
      expect(sent[n - 1]!.fault).toBe('throw-after');
      expect((await f.store.schema.readSteps()).map((s) => s.step)).toEqual(['learn']);
    });

    it('a statement answers as a broken store would (no rows), and the operation reads that answer', async (f) => {
      await f.store.schema.recordStepEnd(step('there'));
      f.arm({ operation: 'schema.readSteps', statement: 1, mode: { kind: 'answer', answer: noRows } });
      expect(await f.store.schema.readSteps()).toEqual([]);
      expect((await f.store.schema.readSteps()).map((s) => s.step)).toEqual(['there']);
    });

    it('the store\'s own ping fails at its statement', async (f) => {
      const down = new Error('connection reset');
      f.arm({ operation: 'store.ping', statement: 1, mode: { kind: 'throw', error: down } });
      await expect(f.store.ping()).rejects.toBe(down);
      await expect(f.store.ping()).resolves.toBeUndefined();
    });

    legIt(leg, 'a fault at open: the schema\'s creation fails at a chosen statement, and openStore rejects', async () => {
      const t = await leg.fresh();
      await expect(openWithFaults(t, [{ operation: 'schema.ensurePackages', statement: 2, mode: { kind: 'throw' } }])).rejects.toBeInstanceOf(InjectedFault);
      // The key ring's transaction at open is an operation of its own.
      const t2 = await leg.fresh();
      await expect(openWithFaults(t2, [{ operation: 'tx:keys', statement: 1, mode: { kind: 'throw' } }])).rejects.toBeInstanceOf(InjectedFault);
    });
  });
}
