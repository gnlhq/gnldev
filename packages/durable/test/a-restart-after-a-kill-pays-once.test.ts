// MONEY across a real kill: two processes on one SQLite file. The process that held a run is killed (SIGKILL) inside a paying
// step; the next call, in another process, does not pay again by itself: the run waits for a person, who answers. Only
// "it never fired" pays again, and that is the person's word.
import { describe, it, expect } from 'vitest';
import { resolveWorkflowStep } from '@gnldev/workflow';
import { toJournal } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { flows } from './karar-a/flows.js';
import { child, place } from './karar-a/spawn.js';

describe('a restart after a kill pays once', () => {
  it.each([['landed', 1], ['never-fired', 2]] as const)('killed inside the paying step, then started again: the run waits; the person says %s: paid %i time(s)', async (said, paid) => {
    const f = place();
    const first = child(f, 'pay-crash', 'x');
    expect(await first.ready).toBe('pay');
    await first.kill();
    expect(f.count('pay')).toBe(1);

    const storage = new SqliteStorage(f.file);
    try {
      const journal = toJournal(storage.runs) as never;
      const wf = flows['pay-crash']!(f.io);
      // the claim's process is gone and nobody can say whether it paid: the run waits, nothing is paid again
      for (let i = 0; i < 2; i++) {
        expect(await wf.runResumable(1, { runId: 'x', journal })).toMatchObject({ status: 'suspended', waitId: 'outcome:wf:pay', reason: { kind: 'outcome', stepId: 'pay' } });
      }
      expect(f.count('pay')).toBe(1);
      expect(f.count('end')).toBe(0);
      const verdict = said === 'landed' ? { kind: 'landed' as const, output: 'receipt' } : { kind: 'never-fired' as const };
      expect(await resolveWorkflowStep(journal, { runId: 'x', stepKey: 'wf:pay' }, verdict)).toBe(true);
      expect(await wf.runResumable(1, { runId: 'x', journal })).toMatchObject({ status: 'completed', output: 'done' });
      expect(f.count('pay')).toBe(paid);
      expect(f.count('end')).toBe(1);
    } finally { await storage.close(); }
  }, 60_000);

  it('killed inside the paying step, the second process is let into the run at once and starts it: one payment, one answer', async () => {
    const f = place();
    const first = child(f, 'pay-crash', 'x');
    expect(await first.ready).toBe('pay');
    await first.kill();
    const second = child(f, 'pay-crash', 'x');
    // its body would hang if it paid again: so it must END, answering that the run waits
    expect(await second.ended).toBe('suspended');
    expect(f.count('pay')).toBe(1);
  }, 60_000);
});
