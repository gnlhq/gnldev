// Eval gate: promote can't happen without clearing the dataset suite — an "the prompt changed,
// prod broke" safety net. The gate decision (passed/failed + aggregate) always lands in audit;
// a blocked promote returns 412, active stays unchanged.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal } from '@gnldev/durable';
import { createStudioApi } from '../src/server.js';
import { call } from './call.js';

const post = (app: any, path: string, body: unknown) =>
  call(app, path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-gnl-actor': 'ops@acme.co' }, body: JSON.stringify(body) });

function makeApp(suite: { aggregate: Record<string, number> }) {
  return createStudioApi({
    allowOpenAccess: true,
    reader: new InMemoryJournal(),
    datasets: {
      list: () => [{ id: 'basic', cases: 3 }],
      run: () => ({ datasetId: 'basic', cases: [], aggregate: suite.aggregate }),
    },
    evalGate: { datasetId: 'basic', minAvg: 0.8 },
  });
}

describe('eval gate (promote gate)', () => {
  it('suite below threshold → promote returns 412 + active is UNCHANGED; promote succeeds once the suite passes; every decision is in audit', async () => {
    const suite = { aggregate: { accuracy: 0.6, style: 0.9 } }; // accuracy is below the 0.8 threshold
    const app = makeApp(suite);
    await post(app, '/managed-agents', { name: 'writer', model: 'm/1' });

    const blocked = await post(app, '/managed-agents/writer/promote', { version: 1 });
    expect(blocked.status).toBe(412);
    const bBody = await blocked.json();
    expect(bBody.error).toContain('accuracy=0.60<0.8');
    // active is unchanged
    const list1 = await (await call(app, '/managed-agents')).json();
    expect(list1.agents[0].active).toBeNull();

    // suite improved → promote passes
    suite.aggregate = { accuracy: 0.85, style: 0.9 };
    expect(await (await post(app, '/managed-agents/writer/promote', { version: 1 })).json()).toMatchObject({ ok: true, active: 1 });

    // audit: two gate decisions (failed + passed) — newest first
    const gate = await (await call(app, '/audit?action=agent.gate')).json();
    expect(gate.items).toHaveLength(2);
    expect(gate.items[0].detail).toMatchObject({ passed: true, datasetId: 'basic' });
    expect(gate.items[1].detail).toMatchObject({ passed: false, minAvg: 0.8 });
  });

  it('evalGate is set but datasets is missing → 501; behavior is unchanged for a gateless setup; capabilities flag', async () => {
    const broken = createStudioApi({ allowOpenAccess: true, reader: new InMemoryJournal(), evalGate: { datasetId: 'x' } });
    await post(broken, '/managed-agents', { name: 'a', model: 'm/1' });
    expect((await post(broken, '/managed-agents/a/promote', { version: 1 })).status).toBe(501);

    const plain = createStudioApi({ allowOpenAccess: true, reader: new InMemoryJournal() });
    await post(plain, '/managed-agents', { name: 'a', model: 'm/1' });
    expect((await post(plain, '/managed-agents/a/promote', { version: 1 })).status).toBe(200); // no gate → old behavior

    const caps = await (await call(makeApp({ aggregate: {} }), '/capabilities')).json();
    expect(caps.evalGate).toBe(true);
  });
});

/**
 * A gate that measured nothing has not passed.
 *
 * The decision was `Object.entries(aggregate).filter(([, v]) => v < minAvg)` and `passed` meant "the
 * filter found nothing". Two degenerate answers therefore promoted: an EMPTY aggregate, which a
 * dataset run with no scorers attached produces (`evalDataset` builds `{}`), and a NON-FINITE average,
 * because `NaN < minAvg` is false. Neither is reachable from a shipped caller today — but that is a
 * property of today's callers, and the gate is the thing standing between a bad version and
 * production.
 */
describe('the gate refuses to decide on a degenerate measurement', () => {
  it('an EMPTY aggregate blocks the promote instead of allowing it', async () => {
    const app = makeApp({ aggregate: {} });
    await post(app, '/managed-agents', { name: 'writer', model: 'm/1' });

    const res = await post(app, '/managed-agents/writer/promote', { version: 1 });
    expect(res.status, 'a suite that scored nothing was read as a pass').toBe(412);
    expect((await res.json()).error).toContain('no scores');

    // The version really did not go live — the status code alone would not prove that.
    const list = await (await call(app, '/managed-agents')).json();
    expect(list.agents[0].active, 'the promote went through anyway').toBeNull();
  });

  it('a NaN average blocks the promote — `NaN < minAvg` is false, which is not the same as passing', async () => {
    const app = makeApp({ aggregate: { accuracy: NaN, style: 0.9 } });
    await post(app, '/managed-agents', { name: 'writer', model: 'm/1' });

    const res = await post(app, '/managed-agents/writer/promote', { version: 1 });
    expect(res.status, 'an unmeasurable scorer was read as a pass').toBe(412);
    expect((await res.json()).error).toContain('accuracy');

    const list = await (await call(app, '/managed-agents')).json();
    expect(list.agents[0].active).toBeNull();
  });

  it('a healthy suite still promotes — the guard did not close the door on everyone', async () => {
    const app = makeApp({ aggregate: { accuracy: 0.9, style: 0.95 } });
    await post(app, '/managed-agents', { name: 'writer', model: 'm/1' });
    expect(await (await post(app, '/managed-agents/writer/promote', { version: 1 })).json())
      .toMatchObject({ ok: true, active: 1 });
  });
});

/**
 * A suite passes when every case finished. Averages alone hid it: a case that crashed counts as 0 in them, and a
 * lenient threshold clears the rest.
 */
describe('the gate and the cases that did not finish', () => {
  type Case = { caseId: string; output: string; scores: Record<string, { score: number }>; error?: string };
  const ok = (caseId: string, score = 1): Case => ({ caseId, output: 'ok', scores: { accuracy: { score } } });
  const crashed = (caseId: string, error: string): Case => ({ caseId, output: '', scores: {}, error });
  const TIMED_OUT = 'eval case timed out after 1000ms';

  /** Promotes version 1 of `writer` over a suite with these cases; what the gate answered, what is live, what the audit holds. */
  async function promote(cases: Array<Case | undefined>, gate: { minAvg?: number } = { minAvg: 0.5 }, aggregate?: Record<string, number>) {
    const mean = cases.reduce((a, c) => a + (c?.scores.accuracy?.score ?? 0), 0) / cases.length; // as `evalDataset` averages
    const app = createStudioApi({
      allowOpenAccess: true, reader: new InMemoryJournal(), evalGate: { datasetId: 'basic', ...gate },
      datasets: { list: () => [{ id: 'basic', cases: cases.length }], run: () => ({ datasetId: 'basic', cases: cases as Case[], aggregate: aggregate ?? { accuracy: mean } }) },
    });
    await post(app, '/managed-agents', { name: 'writer', model: 'm/1' });
    const res = await post(app, '/managed-agents/writer/promote', { version: 1 });
    const body = await res.json() as any;
    const active = ((await (await call(app, '/managed-agents')).json()) as any).agents[0].active;
    const audit = ((await (await call(app, '/audit?action=agent.gate')).json()) as any).items.map((i: any) => i.detail);
    return { status: res.status, body, active, audit };
  }

  it('one of five crashed and the average clears the threshold: 412, the case is named with its reason, nothing goes live', async () => {
    const r = await promote([ok('c1'), ok('c2'), ok('c3'), ok('c4'), crashed('c5', TIMED_OUT)]);
    expect(r.status).toBe(412);
    expect(r.body).toMatchObject({ aggregate: { accuracy: 0.8 }, minAvg: 0.5, unfinished: [{ caseId: 'c5', reason: TIMED_OUT }] });
    expect(r.body.error).toContain(`case c5: did not finish — ${TIMED_OUT}`);
    expect(r.active).toBeNull();
    expect(r.audit).toEqual([expect.objectContaining({ passed: false, unfinished: ['c5'] })]);
  });

  it('a low average and a crashed case are both told', async () => {
    const r = await promote([ok('c1', 0.4), crashed('c2', 'boom'), crashed('c3', '')]);
    expect(r.status).toBe(412);
    expect(r.body.error).toContain('accuracy=0.13<0.5');
    expect(r.body.unfinished).toEqual([{ caseId: 'c2', reason: 'boom' }, { caseId: 'c3', reason: '' }]); // an empty error is an error
    expect(r.active).toBeNull();
  });

  it('a suite stopped before every case ran: 412, each case that did not run is named', async () => {
    const cases: Array<Case | undefined> = new Array(3); // as a suite stopped by its signal leaves them
    cases[0] = ok('c1');
    const r = await promote(cases, { minAvg: 0 });
    expect(r.status).toBe(412);
    expect(r.body.unfinished.map((u: any) => u.caseId)).toEqual(['#2', '#3']);
    expect(r.active).toBeNull();
  });

  it('every case finished and clears it: promoted, and the audit names no unfinished case', async () => {
    const r = await promote([ok('c1'), ok('c2', 0.5)], { minAvg: 0.75 });
    expect(r.status).toBe(200);
    expect(r.active).toBe(1);
    expect(r.audit).toEqual([expect.objectContaining({ passed: true, aggregate: { accuracy: 0.75 } })]);
    expect(r.audit[0]).not.toHaveProperty('unfinished');
  });

  it.each([80, 1.01, -0.1, Number.NaN])('a threshold of %s is no threshold of a score from 0 to 1: refused, nothing goes live', async (minAvg) => {
    const r = await promote([ok('c1')], { minAvg });
    expect(r.status).toBe(500);
    expect(r.body.error).toMatch(/number from 0 to 1/);
    expect(r.active).toBeNull();
  });

  it.each([0, 1])('the ends of the range are thresholds: %s', async (minAvg) => {
    expect((await promote([ok('c1')], { minAvg })).status).toBe(200);
  });
});
