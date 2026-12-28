// A run canceled WHILE a call executes it answers `RunCanceledError` on that call, whatever door ran it and wherever the
// cancel landed, as its record says: the door and the record never disagree. A cancel in the last model call, or just
// before the ending is written, used to be answered with the text of a run whose row said `canceled`; one before a
// question with the question, and one before a provider's failure with that failure. Nothing starts after it: no model
// call, no tool. A delegating parent's model is told of it; a member's network ends failed and its router is not asked again.
//
// Once the ending IS written the run is completed: the call answers its result and the cancel says so.
//
// ORDER, NOT TIMING: the cancel is made from inside the work, or beside the store's write of the ending (canceled-at-a-point.ts).
import { describe, it, expect, vi } from 'vitest';
import { STORES } from './cancel-test-stores.js';
import { everything, runRow } from './flagged-run.js';
import { OWN_DOORS, caught, expectCanceled, readAll, rig, type Door, type Point } from './canceled-at-a-point.js';

/** Where the cancel lands, and what the run had started before it. */
const POINTS: ReadonlyArray<readonly [string, Point, readonly string[]]> = [
  ['before the first model call', 'input', []],
  ['during the first model call', 'm0', ['m0']],
  ['during the tool', 'tool', ['m0', 'tool']],
  ['between the steps', 'between', ['m0', 'tool']],
  ['during the last model call', 'm1', ['m0', 'tool', 'm1']],
  ['just before the ending is written', 'ending', ['m0', 'tool', 'm1']],
];
const DOORS: Door[] = [...OWN_DOORS, 'delegated', 'member'];
const FIRST: Partial<Record<Door, string[]>> = { delegated: ['parent0'], member: ['router0'] };
/** The holds a run's call keeps on the store (`run_holds`): one while a call executes the run, none once it gave it back. */
const holdsOf = async (journal: never): Promise<string[]> => (await everything(journal)).filter((l) => /^(gnl_)?run_holds\|/.test(l));
/**
 * A door answers before the call has given its hold back (the release is the last thing it does, after the answer left): wait for
 * that, by the hold itself, so what is read next is the run at rest and not a call on its way out.
 */
const untilHoldGiven = async (journal: never): Promise<void> => {
  await vi.waitFor(async () => { const held = await holdsOf(journal); if (held.length) throw new Error(`the call still holds the run: ${held.join(' / ')}`); }, { timeout: 10_000, interval: 25 });
  expect(await holdsOf(journal), 'the call gave its hold back').toEqual([]);
};
const CANCELED = { outcome: 'canceled', status: 'canceled', canceled_by: 'caller', cancel_reason: { json: 'live' }, ended_at: expect.any(Number) };

describe.each(STORES)('a run canceled while a call executes it — %s', (_store, make) => {
  describe.each(DOORS)('through %s', (door) => {
    const first = FIRST[door] ?? [];

    it.each(POINTS)('%s: the call answers canceled, the row says canceled, nothing starts after it', async (_what, at, before) => {
      const r = await rig(make, door, at);
      const got = await caught(r.go());
      const id = await r.runId();
      expect(r.log).toEqual([...first, ...before, 'CANCEL', ...(door === 'delegated' ? ['parent1'] : [])]);
      expect(await runRow(r.journal, id)).toMatchObject(CANCELED);
      if (door === 'delegated') {
        // The parent goes on: its model is told the delegated run was canceled, and why, and never that it answered.
        expect(got).toMatchObject({ answered: { text: 'PARENT' } });
        expect(r.told).toEqual([expect.stringMatching(/"type":"error-text".*RunCanceledError.*was canceled \(live\)/)]);
        expect(r.told[0]).not.toContain('ANSWER');
        expect(await runRow(r.journal, 'p')).toMatchObject({ outcome: 'completed', canceled_at: null });
        return;
      }
      expectCanceled(got, id, door === 'member' ? 'live' : 'not asked');
      if (door === 'member') {
        expect(await runRow(r.journal, 'p')).toMatchObject({ outcome: 'failed', status: 'failed', canceled_at: null });
        return;
      }
      // Asked again: the same refusal, nothing runs and not one row changes (from the run at rest: the first call gave its hold back).
      await untilHoldGiven(r.journal);
      const rows = await everything(r.journal);
      r.log.length = 0;
      const again = await caught(r.go());
      expectCanceled(again, id, 'not asked');
      expect(r.log).toEqual([]);
      await untilHoldGiven(r.journal);
      expect(await everything(r.journal)).toEqual(rows);
      expect([got.reason, again.reason], 'the reason the cancel gave').toEqual(['live', 'live']);
    });

    it('just after the ending is written: the call answers its result, and the cancel says the run is already completed', async () => {
      const r = await rig(make, door, 'written');
      const got = await r.go();
      const last = { delegated: 'parent1', member: 'router1' } as Partial<Record<Door, string>>;
      expect(got.text).toBe({ delegated: 'PARENT', member: 'NET' }[door as string] ?? 'ANSWER');
      expect(r.log).toEqual([...first, 'm0', 'tool', 'm1', 'already completed', ...(last[door] ? [last[door]] : [])]);
      expect(await runRow(r.journal, await r.runId())).toMatchObject({ outcome: 'completed', status: 'completed', canceled_at: null, cancel_reason: null });
      if (door === 'delegated') expect(r.told).toEqual([expect.stringContaining('ANSWER')]);
      if (first.length) expect(await runRow(r.journal, 'p')).toMatchObject({ outcome: 'completed', canceled_at: null });
    });
  });

  // A run that waits writes no ending that could tell the cancel, and a failure used to be thrown over it.
  describe.each(DOORS)('through %s, and the run does not come to an answer', (door) => {
    const answersCanceled = async (r: Awaited<ReturnType<typeof rig>>) => {
      const got = await caught(r.go());
      const id = await r.runId();
      expect(await runRow(r.journal, id)).toMatchObject(CANCELED);
      if (door === 'delegated') {
        expect(got).toMatchObject({ answered: { text: 'PARENT' } });
        expect(r.told).toEqual([expect.stringMatching(/RunCanceledError.*was canceled \(live\)/)]);
      } else expectCanceled(got, id);
      if (door === 'member') expect(await runRow(r.journal, 'p')).toMatchObject({ outcome: 'failed', canceled_at: null });
      expect(r.log.slice(r.log.indexOf('CANCEL') + 1)).toEqual(door === 'delegated' ? ['parent1'] : []);
    };

    it('canceled before its question for a person is asked: canceled, and no question', async () => {
      await answersCanceled(await rig(make, door, 'm0', { asks: true }));
    });

    it('canceled once its question for a person is asked: canceled, not waiting', async () => {
      await answersCanceled(await rig(make, door, 'between', { asks: true }));
    });

    it('canceled, and then the provider fails: canceled, not the provider\'s failure', async () => {
      await answersCanceled(await rig(make, door, 'm1', { providerFails: true }));
    });
  });

  it.each(OWN_DOORS)('%s: canceled while it waits for a person, who then answers: canceled, with the cancel\'s reason, and the approved tool does not run', async (door) => {
    // Not canceled, the very same answer runs the tool: what stops it below is the cancel.
    const open = await rig(make, door, 'never', { asks: true });
    await open.go();
    expect((await open.go({ approvals: { call_0: true } })).text).toBe('ANSWER');
    expect(open.log).toEqual(['m0', 'tool', 'm1']);

    const r = await rig(make, door, 'never', { asks: true });
    await r.go();
    expect(r.log).toEqual(['m0']);
    expect(await runRow(r.journal, 'x')).toMatchObject({ status: 'suspended', canceled_at: null });
    await r.cancel();
    const got = await caught(r.go({ approvals: { call_0: true } }));
    expectCanceled(got, 'x', 'not asked');
    expect(r.log).toEqual(['m0', 'CANCEL']);
    expect(await runRow(r.journal, 'x')).toMatchObject(CANCELED);
    expect(got.reason, 'the reason the cancel gave').toBe('live');
  });

  it.each(OWN_DOORS)('%s: a provider that fails with no cancel is still the provider\'s failure', async (door) => {
    const r = await rig(make, door, 'never', { providerFails: true });
    const failure = door.endsWith('run') || door === 'runDurable' ? await caught(r.go()) : (await readAll((await r.stream()).fullStream)).parts.find((p) => p.type === 'error')?.error;
    expect(failure).toMatchObject({ message: 'declined', name: 'DeclinedError' });
    expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'failed', canceled_at: null });
  });
});
