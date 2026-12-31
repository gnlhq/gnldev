// The general cancel (`cancelAgentRun`, `gnl.cancel`) of a run that has ENDED writes nothing and says how it ended; of a
// canceled run it writes nothing and says it is canceled; of a run in flight it lands. For an agent run and a workflow
// run. "Writes nothing" is every column of every row of the store. Two operations racing on one failed run (the cancel
// against its re-entry) leave one truthful end, whichever holds the row first.
//
// ORDER, NOT TIMING: a run is held in flight by a latch in its model or step, a race by a transaction held before its
// commit (flagged-run.ts). The HTTP doors: packages/server/test and packages/studio/test, a-cancel-of-an-ended-run-*.
import { describe, it, expect } from 'vitest';
import { workflow, step } from '@gnldev/workflow';
import { createGnl, toJournal, withOrg, cancelAgentRun, agentRunCanceled, type Storage } from '../src/index.js';
import { RunNotFoundError } from '../src/errors.js';
import { createMockModel, finalTextResult } from './mock.js';
import { STORES } from './cancel-test-stores.js';
import { ENTRY, everything, executorClosed, holdBeforeCommit, runRow } from './flagged-run.js';

const latch = () => { let enter!: () => void; let open!: () => void; const entered = new Promise<void>((r) => { enter = r; }); const opened = new Promise<void>((r) => { open = r; }); return { entered, enter, opened, open }; };
type Kind = 'agent' | 'workflow';
type Ending = 'completed' | 'failed' | 'canceled';

async function rig(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as never;
  const st = { fail: false, gate: undefined as ReturnType<typeof latch> | undefined, worked: 0 };
  const work = async () => {
    st.worked++;
    if (st.gate) { st.gate.enter(); await st.gate.opened; }
    if (st.fail) throw new Error('declined');
  };
  const model = createMockModel(async () => { await work(); return finalTextResult('out'); });
  const w = workflow().then(step('s', async () => { await work(); return 'out'; })).then(step('t', async () => 'out'));
  const gnl = createGnl({ storage, agents: { a: { model } }, workflows: { w } } as never) as any;
  const go = (kind: Kind, runId = 'x'): Promise<any> => (kind === 'agent' ? gnl.run('a', { runId, prompt: 'p' }) : gnl.runWorkflow('w', {}, { runId }));
  /** Run `x` of `kind`, ended as asked. */
  const end = async (kind: Kind, ending: Ending) => {
    await ended(kind, ending);
    // The caller of a failed or canceled run gets its answer before the executor gives its record back: wait for that write.
    await executorClosed(journal, 'x');
  };
  const ended = async (kind: Kind, ending: Ending) => {
    if (ending === 'completed') { await go(kind); return; }
    if (ending === 'failed') { st.fail = true; await expect(go(kind)).rejects.toThrow('declined'); st.fail = false; return; }
    st.gate = latch();
    const p = go(kind).catch((e: unknown) => e);
    await st.gate.entered;
    expect(await cancelAgentRun(journal, 'x', { reason: 'first' })).toEqual({ canceled: true });
    st.gate.open();
    await p;
    st.gate = undefined;
  };
  return { storage, journal, st, gnl, go, end };
}
const DOORS = [
  ['cancelAgentRun', (r: Awaited<ReturnType<typeof rig>>) => cancelAgentRun(r.journal, 'x', { reason: 'late' }), (e: Ending) => (e === 'canceled' ? { canceled: true } : { canceled: false, ended: e })],
  ['gnl.cancel', (r: Awaited<ReturnType<typeof rig>>) => r.gnl.cancel('x', { reason: 'late' }), (e: Ending) => (e === 'canceled' ? 'recorded' : { ended: e })],
] as const;
const KINDS: Kind[] = ['agent', 'workflow'];

describe.each(STORES)('the general cancel — %s', (_name, make) => {
  describe.each(KINDS)('of an ended %s run', (kind) => {
    it.each((['completed', 'failed', 'canceled'] as Ending[]).flatMap((e) => DOORS.map(([d, cancel, says]) => [e, d, cancel, says] as const)))('%s, by %s: the exact answer, nothing written', async (ending, _door, cancel, says) => {
      const r = await rig(make);
      await r.end(kind, ending);
      expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: ending, status: ending, ...(ending === 'canceled' ? { canceled_by: 'caller', cancel_reason: { json: 'first' } } : { canceled_at: null, canceled_by: null, cancel_reason: null }) });
      const before = await everything(r.journal);
      expect(await cancel(r)).toEqual(says(ending));
      expect(await everything(r.journal)).toEqual(before);
    });

    it('failed, canceled too late, then run again: the new attempt runs and completes', async () => {
      const r = await rig(make);
      await r.end(kind, 'failed');
      const epoch = (await runRow(r.journal, 'x'))!.attempt_epoch as number;
      await cancelAgentRun(r.journal, 'x', { reason: 'late' });
      await r.go(kind);
      expect(r.st.worked).toBe(2);
      const row = (await runRow(r.journal, 'x'))!;
      expect(row).toMatchObject({ outcome: 'completed', status: 'completed', canceled_at: null });
      expect(row.attempt_epoch as number).toBeGreaterThan(epoch);
    });
  });

  it.each(KINDS.flatMap((k) => DOORS.map(([d, cancel]) => [k, d, cancel] as const)))('in flight, a cancel of an %s run by %s lands: canceled, with its reason', async (kind, door, cancel) => {
    const r = await rig(make);
    r.st.gate = latch();
    const p = r.go(kind).then((v) => v, (e: unknown) => e);
    await r.st.gate.entered;
    expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'running', status: 'running', canceled_at: null });
    expect(await cancel(r)).toEqual(door === 'cancelAgentRun' ? { canceled: true }
      : kind === 'agent' ? 'delivered' // the agent executes on this process's executor, stopped now
        : 'recorded'); // a workflow has no executor: it stops at its next step boundary
    r.st.gate.open();
    await p;
    expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'canceled', status: 'canceled', canceled_by: 'caller', cancel_reason: { json: 'late' } });
    expect(r.st.worked).toBe(1);
  });

  it('another organization\'s ended run is a run that does not exist: the same refusal as a missing one, nothing written', async () => {
    const r = await rig(make);
    await r.end('agent', 'completed');
    const other = withOrg(r.journal, 'other') as never;
    const before = await everything(r.journal);
    const of = (id: string) => cancelAgentRun(other, id).then(() => undefined, (e: Error) => ({ type: e instanceof RunNotFoundError, message: e.message.replace(`'${id}'`, '<id>') }));
    const got = await of('x');
    expect(got?.type).toBe(true);
    expect(got).toEqual(await of('y'));
    expect(await everything(r.journal)).toEqual(before);
  });

  describe.each(KINDS)('a cancel racing the re-entry of a failed %s run', (kind) => {
    it('the re-entry holds the row first: the cancel lands on the new attempt, and it ends canceled', async () => {
      const r = await rig(make);
      await r.end(kind, 'failed');
      r.st.gate = latch(); // the new attempt's work waits until the cancel has answered
      const race = await holdBeforeCommit(r.journal, 'admitRun', 'cancel.cancelRun');
      const again = r.go(kind).then((v) => v, (e: unknown) => e);
      await race.held;
      const canceled = cancelAgentRun(r.journal, 'x', { reason: 'raced' });
      await race.asked;
      race.release();
      expect(await canceled).toEqual({ canceled: true });
      r.st.gate.open();
      await again;
      expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'canceled', status: 'canceled', cancel_reason: { json: 'raced' } });
      expect(await agentRunCanceled(r.journal, 'x')).toMatchObject({ reason: 'raced' });
    });

    it('the cancel holds the row first: it answers failed and writes nothing, and the re-entry completes', async () => {
      const r = await rig(make);
      await r.end(kind, 'failed');
      const race = await holdBeforeCommit(r.journal, 'cancel.cancelRun', ENTRY);
      const canceled = cancelAgentRun(r.journal, 'x', { reason: 'raced' });
      await race.held;
      const again = r.go(kind);
      await race.asked;
      race.release();
      expect(await canceled).toEqual({ canceled: false, ended: 'failed' });
      await again;
      expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'completed', status: 'completed', canceled_at: null, canceled_by: null, cancel_reason: null });
      expect(await agentRunCanceled(r.journal, 'x')).toBeUndefined();
    });
  });
});
