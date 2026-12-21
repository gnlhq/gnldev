// THE TWO TEST INSTRUMENTS, tested on every store: THE STATEMENT RECORDER (recorder.ts) and THE INTERLEAVING STEPPER
// (stepper.ts). Each must FAIL to see what it claims to see if it did not see it: the recorder names each statement's
// transaction attempt and tables; the stepper holds a call before statement N, and a second connection runs inside.
import { describe, expect } from 'vitest';
import { LEGS, legIt, deadlockError } from './harness.js';
import { openRecorded } from './recorder.js';
import { holdBefore, settlesWithin, stepAt } from './stepper.js';

for (const leg of LEGS) {
  describe(`the instruments on ${leg.name}`, () => {
    legIt(leg, 'the recorder: per transaction attempt, each statement with its text, parameters and tables', async () => {
      const r = await openRecorded(await leg.fresh());
      const s = r.store;
      const m = r.mark();
      await s.owners.registerOrganization({ orgId: 'acme', label: 'A' });
      const txs = r.transactions('owners.registerOrganization', m);
      expect(txs).toHaveLength(1);
      expect(txs[0]!.label).toBe('registerOrganization');
      expect(txs[0]!.attempt).toBe(1);
      const st = txs[0]!.statements;
      expect(st.length).toBeGreaterThanOrEqual(3);
      // THE MARK INTENT is read first, then the organizations row; every statement names its table.
      expect(st[0]!.tables).toEqual(['mark_intents']);
      expect(st.slice(1).every((x) => x.tables.length === 1 && x.tables[0] === 'organizations')).toBe(true);
      // SQL: the flat parameter list; MongoDB: the command's documents, one of which has a field valued 'acme'.
      if (s.kind === 'mongodb') expect(st[0]!.params.some((p) => p !== null && typeof p === 'object' && Object.values(p as object).includes('acme'))).toBe(true);
      else expect(st[0]!.params).toContain('acme');
      if (s.kind === 'mongodb') expect(st[0]!.text).toBe('mark_intents.findOne');
      else expect(st[0]!.text).toMatch(/gnl_mark_intents/);
      // A read outside a transaction has none.
      const m2 = r.mark();
      await s.owners.readOrganization({ orgId: 'acme' });
      const lone = r.since('owners.readOrganization', m2);
      expect(lone).toHaveLength(1);
      expect(lone[0]!.tx).toBeUndefined();
      expect(r.transactions('owners.readOrganization', m2)).toEqual([]);
      await s.close();
    });

    legIt(leg, 'the recorder: a transaction run again shows both attempts, each with its own statements', async () => {
      const r = await openRecorded(await leg.fresh());
      const s = r.store;
      r.arm({ operation: 'owners.registerOrganization', statement: 2, mode: { kind: 'throw', error: deadlockError(s.kind) } });
      const m = r.mark();
      expect((await s.owners.registerOrganization({ orgId: 'acme' })).kind).toBe('registered');
      const txs = r.transactions('owners.registerOrganization', m);
      expect(txs.map((t) => t.attempt)).toEqual([1, 2]);
      expect(txs[0]!.statements.at(-1)!.fault).toBe('throw');
      expect(txs[1]!.statements[0]!.tables).toEqual(['mark_intents']);
      await s.close();
    });

    legIt(leg, 'the stepper: a call held before statement N stays held, and a second connection runs inside its window', async () => {
      const r = await openRecorded(await leg.fresh());
      const s = r.store;
      // Hold the registration after its insert, before its read-back: the new row is uncommitted.
      const h = holdBefore(r, 'owners.registerOrganization', 3);
      const first = s.owners.registerOrganization({ orgId: 'acme', label: 'A' });
      await h.reached;
      const read = s.owners.readOrganization({ orgId: 'acme' });
      const inWindow = await settlesWithin(read, 200);
      if (s.kind === 'sqlite') {
        // One writer: the second statement waits for the first's commit.
        expect(inWindow).toBe(false);
      } else {
        // Another connection reads inside the window, and sees nothing uncommitted.
        expect(inWindow).toBe(true);
        expect(await read).toBeUndefined();
      }
      expect(await settlesWithin(first, 100)).toBe(false); // still held
      h.release();
      expect((await first).kind).toBe('registered');
      if (s.kind === 'sqlite') expect((await read)?.label).toBe('A');
      expect((await s.owners.readOrganization({ orgId: 'acme' }))?.label).toBe('A');
      // stepAt: a statement the call never reaches releases at once.
      const out = await stepAt(r, 'owners.readOrganization', 99, () => s.owners.readOrganization({ orgId: 'acme' }), async () => 'second');
      expect(out.reachedHold).toBe(false);
      expect(out.second).toEqual({ status: 'fulfilled', value: 'second' });
      await s.close();
    });
  });
}
