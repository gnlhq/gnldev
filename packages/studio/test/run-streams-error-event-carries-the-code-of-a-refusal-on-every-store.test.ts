// Studio's POST /workflows/:name/run-stream says WHY a run did not go through: its `error` event is the body every other
// door answers with, the code and detail beside the sentence. It carried the sentence alone, so a screen could not tell a
// canceled run from a busy one. A run that belongs to someone else reads as one that does not exist, naming nobody. An
// error of a step with no code of its own is the run's failure: `run_failed`, beside its sentence. A run canceled while the
// request runs it ends its stream with `canceled`, not with an error and not with `done`.
import { describe, it, expect } from 'vitest';
import { cancelAgentRun, createGnl, readRunOutcome, toJournal, RunBusyError, RunLimitExceededError, RunOwnerMismatchError, SideEffectRetryBlockedError, type Storage } from '@gnldev/durable';
import { workflow, step, waitForResume } from '@gnldev/workflow';
import { createStudioApi } from '../src/server.js';
import { createStudioRunner } from '../src/runner.js';
import { STORES, everythingButTheAudit } from '../../durable/test/cancel-test-stores-dist.js';
import { call } from './call.js';

const auth = {
  authenticate: () => ({ kind: 'operator', roles: ['admin'], id: 'u' }),
  authorize: () => ({ allow: true }),
  capabilities: () => ({ sso: false, rbac: false, audit: false, multiOrganization: false, users: false }),
};

async function rig(make: () => Promise<Storage>, body: (journal: never) => Promise<unknown>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as never;
  const ran: string[] = [];
  const w = workflow().then(step('s', async () => { ran.push('s'); return body(journal); })).then(waitForResume('ok'));
  const cfg = { storage, workflows: { w } } as never;
  const app = createStudioApi({ reader: journal, auth, gnl: createStudioRunner(createGnl(cfg), cfg, { toJsonSchema: () => ({}) } as never) } as never);
  const stream = async () => {
    const r = await call(app as never, '/workflows/w/run-stream', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId: 'x', input: {} }) });
    expect(r.status).toBe(200);
    const text = await r.text();
    const events = text.trim().split('\n\n').map((e) => ({ event: /^event: (.*)$/m.exec(e)?.[1], data: JSON.parse(/^data: (.*)$/m.exec(e)?.[1] ?? 'null') }));
    return { text, events, last: events.at(-1)! };
  };
  return { storage, journal, ran, stream };
}

describe.each(STORES)('Studio run-stream\'s error event — %s', (_name, make) => {
  it('a run that is already canceled: `run_canceled`; no step runs and nothing is written', async () => {
    const r = await rig(make, async () => 1);
    expect((await r.stream()).last.event).toBe('suspended');
    await cancelAgentRun(r.journal, 'x', { reason: 'operator' });
    r.ran.length = 0;
    const before = await everythingButTheAudit(r.storage);
    const { last, events } = await r.stream();
    expect(last).toEqual({ event: 'error', data: expect.objectContaining({ code: 'run_canceled', error: expect.stringContaining('was canceled (operator)') }) });
    expect(events.filter((e) => e.event === 'error')).toHaveLength(1);
    expect(r.ran).toEqual([]);
    expect(await everythingButTheAudit(r.storage)).toEqual(before);
  });

  it.each([
    ['run_limit_exceeded', new RunLimitExceededError('over the limit', { kind: 'maxCostUsd', value: 2, limit: 1 }), { kind: 'maxCostUsd', value: 2, limit: 1 }],
    ['side_effect_retry_blocked', new SideEffectRetryBlockedError('cannot tell whether it ran', { key: 'k', attempts: 1 }), { key: 'k', attempts: 1 }],
    ['run_busy', new RunBusyError('held elsewhere'), undefined],
  ])('%s: its code is on the event, beside its sentence', async (code, error, detail) => {
    const r = await rig(make, async () => { throw error; });
    const { last } = await r.stream();
    expect(last.event).toBe('error');
    expect(last.data).toMatchObject({ code, error: error.message, resumable: true });
    if (detail !== undefined) expect(last.data.detail).toEqual(detail);
  });

  it('a run that belongs to someone else reads as missing, and names nobody', async () => {
    const r = await rig(make, async () => { throw new RunOwnerMismatchError("run 'x' belongs to bob", { runId: 'x', owner: 'bob', requested: 'u' }); });
    const { last, text } = await r.stream();
    expect(last).toEqual({ event: 'error', data: { error: 'run not found', code: 'run_not_found' } });
    expect(text).not.toContain('bob');
  });

  it('an error with no code of its own: its sentence, as the failure of the run', async () => {
    const r = await rig(make, async () => { throw new Error('step broke'); });
    expect((await r.stream()).last).toEqual({ event: 'error', data: { error: 'step broke', code: 'run_failed', resumable: true } });
    expect((await readRunOutcome(r.journal, 'x'))?.status).toBe('failed');
  });

  it('canceled while the request runs it: `canceled`, with the reason; not an error, and no `done`', async () => {
    const r = await rig(make, async (journal) => { expect(await cancelAgentRun(journal, 'x', { reason: 'live' })).toMatchObject({ canceled: true }); return 1; });
    const { last, events } = await r.stream();
    expect(events.map((e) => e.event)).not.toContain('done');
    expect(last).toMatchObject({ event: 'canceled', data: { runId: 'x', canceled: true, suspended: false, reason: 'live' } });
  });
});
