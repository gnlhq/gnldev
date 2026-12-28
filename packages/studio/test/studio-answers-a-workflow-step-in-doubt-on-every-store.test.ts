// Studio's two doors for a workflow step in doubt: `GET /steps-in-doubt` lists it whatever its run reads (failed, canceled,
// suspended), not a completed run's; `POST /steps-in-doubt/answer` refuses "it happened" without an output and "it did not happen"
// without `confirmed: true` (each writes nothing), takes a verdict once, and says 404 to a step that is not in doubt (now). The page of
// a run (`GET /workflows/run/:id`) says what the run left open (`leftOpen`, `inDoubt`) and the cancel of a failed run that left
// something open lands, while the cancel of one that left nothing says it changes nothing. Written against a3cdd1e4, reasoned on the
// old code (24-10).
import { describe, it, expect } from 'vitest';
import { toJournal, type Storage } from '@gnldev/durable';
import { workflow, step } from '@gnldev/workflow';
import { createStudioApi } from '../src/server.js';
import { STORES, everythingButTheAudit } from '../../durable/test/cancel-test-stores-dist.js';
import { call } from './call.js';

const SENTENCE = 'If this work did happen, it will be done a second time';
const doubtful = () => workflow().then(step('charge', async () => { throw new Error('gateway 504'); }, { sideEffect: true }));
const doubtfulAndFailing = () => workflow().parallel([step('charge', async () => { throw new Error('gateway 504'); }, { sideEffect: true }), step('boom', async () => { throw new Error('plain'); })], 'p');
const plainlyFailed = () => workflow().then(step('x', async () => { throw new Error('plain'); }));

async function rig(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as never;
  for (const [id, flow] of [['waits', doubtful()], ['wf-failed', doubtfulAndFailing()], ['wf-canceled', doubtful()], ['plain', plainlyFailed()]] as const) await flow.runResumable({}, { runId: id, journal } as never).catch(() => undefined);
  const app = createStudioApi({ reader: journal, allowOpenAccess: true } as never);
  const ask = async (method: string, path: string, body?: unknown) => {
    const r = await call(app as never, path, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) });
    return { status: r.status, body: await r.json() as any };
  };
  return { storage, journal, ask };
}
const KEY = { stepKey: 'wf:charge' };

describe.each(STORES)('Studio and a workflow step in doubt — %s', (name, make) => {
  it('GET /steps-in-doubt lists the step of every run that is not completed, each with what its run reads', async () => {
    const r = await rig(make);
    expect((await r.ask('POST', '/workflows/runs/wf-canceled/cancel', {})).body).toMatchObject({ ok: true, cancelled: true });
    const got = await r.ask('GET', '/steps-in-doubt');
    expect(got.status).toBe(200);
    expect(got.body.items.map((x: any) => [x.runId, x.runStatus, x.step]).sort()).toEqual([['wf-canceled', 'canceled', 'charge'], ['wf-failed', 'failed', 'p/charge'], ['waits', 'suspended', 'charge']].sort());
  });

  it('the page of a run says what it left open', async () => {
    const r = await rig(make);
    expect((await r.ask('GET', '/workflows/run/waits')).body).toMatchObject({ inDoubt: [expect.objectContaining({ stepKey: 'wf:charge' })] });
    expect((await r.ask('GET', '/workflows/run/plain')).body).toMatchObject({ status: 'failed', error: 'plain' });
    expect((await r.ask('GET', '/workflows/run/plain')).body.leftOpen).toBeFalsy();
  });

  it('POST /steps-in-doubt/answer: refused without an output and without the confirmation, writing nothing; then taken once', async () => {
    const r = await rig(make);
    await r.ask('POST', '/workflows/runs/wf-canceled/cancel', {});
    const before = await everythingButTheAudit(r.storage);
    const noOutput = await r.ask('POST', '/steps-in-doubt/answer', { runId: 'wf-canceled', ...KEY, happened: true });
    expect([noOutput.status, String(noOutput.body.error)]).toEqual([400, expect.stringContaining('needs `output`')]);
    const noConfirm = await r.ask('POST', '/steps-in-doubt/answer', { runId: 'wf-canceled', ...KEY, happened: false });
    expect([noConfirm.status, String(noConfirm.body.error)]).toEqual([400, expect.stringContaining(SENTENCE)]);
    expect(await everythingButTheAudit(r.storage), 'a refusal writes nothing').toEqual(before);
    expect(await r.ask('POST', '/steps-in-doubt/answer', { runId: 'wf-canceled', ...KEY, happened: true, output: { id: 'ch_1' } })).toMatchObject({ status: 200, body: { ok: true, runStatus: 'canceled' } });
    expect((await r.ask('POST', '/steps-in-doubt/answer', { runId: 'wf-canceled', ...KEY, happened: true, output: null })).status, 'taken once').toBe(404);
    expect(await r.ask('POST', '/steps-in-doubt/answer', { runId: 'wf-failed', stepKey: 'wf:p/charge', happened: false, confirmed: true })).toMatchObject({ status: 200, body: { ok: true } });
    expect((await r.ask('POST', '/steps-in-doubt/answer', { runId: 'nope', ...KEY, happened: true, output: 1 })).status).toBe(404);
    expect((await r.ask('GET', '/steps-in-doubt')).body.items.map((x: any) => x.runId)).toEqual(['waits']);
  });

  it('the cancel of a failed run that left a step in doubt lands; of one that left nothing changes nothing', async () => {
    const r = await rig(make);
    expect(await r.ask('POST', '/workflows/runs/plain/cancel', {})).toMatchObject({ status: 200, body: { ok: true, cancelled: false } });
    expect(await r.ask('POST', '/workflows/runs/wf-failed/cancel', {})).toMatchObject({ status: 200, body: { ok: true, cancelled: true } });
    expect((await r.ask('GET', '/runs')).body.find((x: any) => x.runId === 'wf-failed').status).toBe('canceled');
    expect((await r.ask('GET', '/runs')).body.find((x: any) => x.runId === 'plain').status).toBe('failed');
    void name;
  });
});
