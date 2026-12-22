// "record a schema step, a debt note" (§8, P9-9, P9-21): a debt note is a `blocked` row written first-wins; a
// step's end writes its row, one row per step, moved by transition (`blocked -> done`, `blocked -> failed`,
// `failed -> done`, a failed step run again stays one row), each adding 1 to `attempts`; `last_error` is kept
// after a later success; a `done` step is not moved again; nothing deletes a row.
import { describe, expect } from 'vitest';
import { LEGS, legIt } from '../harness.js';
import { displayMillis } from '../../../src/store/time.js';

for (const leg of LEGS) {
  describe(`schema_migrations on ${leg.name}`, () => {
    legIt(leg, 'a debt note is first-wins; the step\'s end moves it to done, once', async () => {
      const s = await (await leg.fresh()).open();
      const note = { step: 'jobs-v2', blockedBy: '@gnldev/queue', register: 'queue', packageVersion: '0.19.0', detail: 'jobs written by 0.18' };
      expect(await s.schema.recordDebtNote(note)).toBe('inserted');
      expect(await s.schema.recordDebtNote({ ...note, blockedBy: '@gnldev/scheduler' })).toBe('existed');
      let [row] = await s.schema.readSteps();
      expect(row).toMatchObject({ step: 'jobs-v2', state: 'blocked', attempts: 0, blockedBy: '@gnldev/queue', register: 'queue', packageVersion: '0.19.0', detail: 'jobs written by 0.18', lastError: null, finishedAt: null });
      expect(Math.abs(displayMillis(row!.startedAt) - Date.now())).toBeLessThan(60_000);

      expect(await s.schema.recordStepEnd({ step: 'jobs-v2', outcome: 'done' })).toEqual({ kind: 'moved', from: 'blocked', to: 'done' });
      [row] = await s.schema.readSteps();
      expect(row).toMatchObject({ state: 'done', attempts: 1, blockedBy: '@gnldev/queue' });
      expect(row!.finishedAt).not.toBeNull();
      // A done step is not moved again.
      expect(await s.schema.recordStepEnd({ step: 'jobs-v2', outcome: 'failed', error: 'late' })).toEqual({ kind: 'unchanged', state: 'done' });
      expect((await s.schema.readSteps())[0]).toMatchObject({ state: 'done', attempts: 1, lastError: null });
      await s.close();
    });

    legIt(leg, 'a failed step run again keeps one row: attempts count, the last error stays after the success', async () => {
      const s = await (await leg.fresh()).open();
      expect(await s.schema.recordStepEnd({ step: 'run-status', outcome: 'failed', error: 'first', detail: 'step 1 of 3' })).toEqual({ kind: 'inserted', to: 'failed' });
      expect(await s.schema.recordStepEnd({ step: 'run-status', outcome: 'failed', error: 'second' })).toEqual({ kind: 'moved', from: 'failed', to: 'failed' });
      expect((await s.schema.readSteps())[0]).toMatchObject({ state: 'failed', attempts: 2, lastError: 'second' });
      expect(await s.schema.recordStepEnd({ step: 'run-status', outcome: 'done' })).toEqual({ kind: 'moved', from: 'failed', to: 'done' });
      const steps = await s.schema.readSteps();
      expect(steps).toHaveLength(1);
      expect(steps[0]).toMatchObject({ step: 'run-status', state: 'done', attempts: 3, lastError: 'second', detail: null });

      // A blocked step that fails: blocked -> failed.
      await s.schema.recordDebtNote({ step: 'triggers-v2', blockedBy: '@gnldev/scheduler' });
      expect(await s.schema.recordStepEnd({ step: 'triggers-v2', outcome: 'failed', error: 'no' })).toEqual({ kind: 'moved', from: 'blocked', to: 'failed' });
      expect((await s.schema.readSteps()).map((x) => [x.step, x.state, x.attempts])).toEqual([['run-status', 'done', 3], ['triggers-v2', 'failed', 1]]);
      await s.close();
    });

    legIt(leg, 'a step id is gated like every id (191 characters)', async () => {
      const s = await (await leg.fresh()).open();
      await expect(s.schema.recordDebtNote({ step: 'x'.repeat(192), blockedBy: '@gnldev/queue' })).rejects.toThrow(/192 characters/);
      expect(await s.schema.readSteps()).toEqual([]);
      await s.close();
    });
  });
}
