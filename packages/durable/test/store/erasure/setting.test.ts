// THE DEVELOPER'S SETTING `EraseOptions.deleteCrossRunCalls` and THE COPIES' STEP (plan A13; design §7 THE WINDOW'S
// ROW AT A REMOVAL row 1.6, W34, §7d THE COPY OF A SHARED CALL'S OUTPUT, PL114f): new behaviour today's code does not
// have. Off (the default): no cross-run ROW is deleted, her owner columns stay, no copy is blanked (today). On: her
// ROWS deleted with their late reports, a `running` ROW kept and counted, the copies of the deleted ROWS blanked.
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import { ANN, O, admitRun, hash, took, wcall, xrun } from '../tool-calls/window-fixture.js';
import { user } from '../../../src/contract/identity.js';
import { countRows, dumpHits, eachLeg, openErasure } from './fixture.js';

/** Bob's run executes two of Ann's cross-run ROWS (owner Ann): one ends `succeeded`, one stays `running`; Carol's run consumes the first. */
async function seed(s: Store): Promise<void> {
  const eb = await admitRun(s, O, 'rb', { caller: user('bob') });
  const k1 = xrun(hash(1));
  const c1 = wcall('rb', eb, 't1');
  await s.toolCalls.pointWindow({ orgId: O, call: c1, key: k1 });
  const st = await took(s, c1, k1);
  await s.toolCalls.endWindow({ orgId: O, call: c1, key: k1, owner: ANN, stamp: st, ending: { state: 'succeeded', result: { secret: 'ann-output' }, argsHash: k1.digest } });
  const k2 = xrun(hash(2));
  const c2 = wcall('rb', eb, 't2');
  await s.toolCalls.pointWindow({ orgId: O, call: c2, key: k2 });
  await took(s, c2, k2);
  const ec = await admitRun(s, O, 'rc', { caller: user('carol') });
  expect(await s.toolCalls.consumeWindow({ orgId: O, call: wcall('rc', ec, 'tc'), key: k1 })).toMatchObject({ outcome: 'consumed' });
}

eachLeg('erasure: the developer\'s setting deleteCrossRunCalls and the copies\' step', (leg, it) => {
  it('off (default): her cross-run ROWS and their owner columns stay, the copy is not blanked, nothing is counted (row 1.6, today)', async () => {
    const { store: s } = await openErasure(await leg.fresh());
    await seed(s);
    const r = await s.erasure.eraseSubject({ orgId: O, subjectId: 'ann' });
    expect(r.keptCrossRunCalls).toBeUndefined();
    expect(await countRows(s, 'call_claims', { org_id: O, kind: 'idem', scope_kind: 'org', subject_id: 'ann' })).toBe(2);
    expect(await countRows(s, 'tool_calls', { org_id: O, run_id: 'rc', source_subject_id: 'ann' })).toBe(1);
    await s.close();
  }, 60_000);

  it('on: the `succeeded` ROW deleted with its late reports, the `running` ROW kept and counted (W34); the deleted ROW\'s copy blanked, its run otherwise unchanged', async () => {
    const { store: s } = await openErasure(await leg.fresh());
    await seed(s);
    const r = await s.erasure.eraseSubject({ orgId: O, subjectId: 'ann', deleteCrossRunCalls: true });
    expect(r.keptCrossRunCalls).toBe(1);
    expect(await s.toolCalls.readWindow({ orgId: O, key: xrun(hash(1)) })).toBeUndefined();
    expect(await s.toolCalls.readWindow({ orgId: O, key: xrun(hash(2)) })).toMatchObject({ state: 'running' });
    // The copy: no output, no person, its erasure stamped; the receiving run is still there.
    expect(await countRows(s, 'tool_calls', { org_id: O, run_id: 'rc', source_subject_id: 'ann' })).toBe(0);
    expect(await countRows(s, 'tool_calls', { org_id: O, run_id: 'rc' })).toBe(1);
    expect(await countRows(s, 'runs', { org_id: O, run_id: 'rc' })).toBe(1);
    const hits = await dumpHits(s, 'ann-output');
    expect(hits.tool_calls).toBeUndefined();
    await s.close();
  }, 60_000);
});
