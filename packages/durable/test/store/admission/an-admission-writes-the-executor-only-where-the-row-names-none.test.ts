// A detached start's EXECUTOR rides on the admission (`admit` with `executor`), and is written only where the run's row names
// none: no row (the insert), a row with none (a birth record another caller made: the admission's UPDATE, MySQL assigning
// left to right so every column of the record sees the status still unset), and never over a row that names one (running,
// parked or released: that is another process's record). Every store the harness has a server for.
import { expect } from 'vitest';
import { user } from '../../../src/contract/identity.js';
import { StoreValueError } from '../../../src/store/errors.js';
import { withFreshStore } from '../harness.js';
import { eachLeg, setRunState } from './fixture.js';

const O = 'org-a';
const ann = user('ann');
const agent = (runId: string, executor?: { processId: string; holdId: string; eventsFromSeq: number }) => ({ orgId: O, runId, caller: ann, kind: 'agent' as const, startedBy: 'direct' as const, entityName: 'helper', ...(executor ? { executor } : {}) });
const E1 = { processId: 'p-one', holdId: 'h-one', eventsFromSeq: 7 };
const E2 = { processId: 'p-two', holdId: 'h-two', eventsFromSeq: 3 };
const seen = async (s: Parameters<Parameters<typeof withFreshStore>[1]>[0], runId: string) => (await s.endings.readCompletion({ orgId: O, runId }))!;

eachLeg('admit a run with an executor', (leg, it) => {
  it('no row: the insert names the executor `running`, with its holder and the run\'s last event before it', () => withFreshStore(leg, async (s) => {
    await s.admission.admit(agent('r-new', E1));
    expect(await seen(s, 'r-new')).toMatchObject({ execStatus: 'running', holderProcessId: 'p-one', holderHoldId: 'h-one', eventsFromSeq: 7, attemptEpoch: 1 });
  }));

  it('no executor given: the row names none (an admission is not a start)', () => withFreshStore(leg, async (s) => {
    await s.admission.admit(agent('r-plain'));
    expect(await seen(s, 'r-plain')).toMatchObject({ execStatus: null, holderProcessId: null, holderHoldId: null });
  }));

  it('a row with none (another caller\'s birth record): the admission writes every column of the record and counts the attempt', () => withFreshStore(leg, async (s) => {
    await s.admission.birthIfMissing({ orgId: O, runId: 'r-born', caller: ann });
    expect(await seen(s, 'r-born')).toMatchObject({ execStatus: null, holderProcessId: null });
    await s.admission.admit(agent('r-born', E1));
    const row = await seen(s, 'r-born');
    expect(row).toMatchObject({ execStatus: 'running', holderProcessId: 'p-one', holderHoldId: 'h-one', eventsFromSeq: 7 });
    expect(row.attemptEpoch, 'the admission counted its attempt as it always does').toBe(1);
  }));

  for (const status of ['running', 'parked', 'released'] as const) {
    it(`a row that names an executor (${status}): the entry leaves its holder, its status and its place in the events as they were`, () => withFreshStore(leg, async (s) => {
      await s.admission.admit(agent('r-held', E1));
      if (status !== 'running') await setRunState(s, O, 'r-held', { execStatus: status });
      const before = await seen(s, 'r-held');
      await s.admission.admit(agent('r-held', E2));
      const after = await seen(s, 'r-held');
      expect(after.holderProcessId, 'still the first process').toBe(before.holderProcessId);
      expect(after.holderHoldId).toBe('h-one');
      expect(after.execStatus).toBe(status);
      expect(after.eventsFromSeq).toBe(7);
    }));
  }

  it('an executor whose place in the events is not a whole number is refused where it enters, and nothing is written', () => withFreshStore(leg, async (s) => {
    await expect(s.admission.admit(agent('r-bad', { ...E1, eventsFromSeq: -1 }))).rejects.toBeInstanceOf(StoreValueError);
    expect(await s.endings.readCompletion({ orgId: O, runId: 'r-bad' })).toBeUndefined();
  }));
});
