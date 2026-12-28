// Governance endpoints: /approvals (approval inbox), /audit (audit log), /organizations (org counters + budget).
import { describe, it, expect, vi } from 'vitest';
import { InMemoryJournal, InMemoryStorage, toJournal, recordProcessorReport, BasicMemory, scoreRunMemoized, runOwnerOf, withOrg, readOwnBudget, writeBudget } from '@gnldev/durable';
import { seedModelStep } from '../../durable/test/store-seed.js';
import { scopeOf } from '../../durable/src/store-scope.js';
import { createStudioApi } from '../src/server.js';
import { call } from './call.js';

// ONE copy of durable: the journal this file makes, the helper that seeds it and the code under test that reads it
// must share one store link (a second copy refuses the first copy's journal by design), so `@gnldev/durable` is the
// source copy for the whole module graph of this file.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));


/**
 * Seeds a suspended run through the store: the model produced a tool-call and the call asked a person (the engine's gate
 * 'before-claim'), so the run is admitted, has its model step and one open approval question carrying the sentinel's
 * `args` and `reason`. The run list, /approvals and the purge read the store; the old `<run>:input/:model:0/:tool:` keys are not read.
 */
async function seedSuspended(journal: InMemoryJournal, runId = 'sus-1') {
  const epoch = await seedModelStep(journal, runId, {
    content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'chargeCard', input: '{"amount":99}' }],
    finishReason: 'tool-calls',
  }, { end: 'none' });
  const s = await scopeOf(journal, 'seedSuspended');
  const call = { callId: `c-${runId}-call-1`, toolCallId: 'call-1', toolName: 'chargeCard', callAddress: `${runId}:tool:call-1`, argsHash: '0000000000000007', sideEffect: false };
  await s.store.toolCalls.askPerson({
    ...s.at, runId, attemptEpoch: epoch, call, pass: 'before-claim', kind: 'confirm', needs: 'confirm', questionId: 'call-1',
    prompt: { title: 'high amount' },
    sentinel: { __gnl_suspend: { toolCallId: 'call-1', toolName: 'chargeCard', args: { amount: 99 }, reason: 'high amount', kind: 'confirm' } },
    denialReason: 'Confirmation denied.',
  } as never);
}

// A run these endpoints can SEE. They now refuse an id that is not present in Studio's reader
// (the `${id}:input` marker every run()/stream() writes) — the same check cancel and fork already
// had. Seeding it keeps these fixtures testing what they mean to test (forwarding + audit) with a
// run that could actually exist; the previous empty journal described a call on a run nobody made.
async function seeded(): Promise<InMemoryJournal> {
  const j = new InMemoryJournal();
  for (const id of ['r1', 'run-1', 'r', 'abc', 'x', 'sus-1', 'sus-2']) await seedModelStep(j, id, { content: [{ type: 'text', text: 'seed' }], finishReason: 'stop' });
  return j;
}

describe('governance: /approvals', () => {
  it('lists suspended runs\' pending approvals with args/reason', async () => {
    const journal = new InMemoryJournal();
    await seedSuspended(journal);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await (await call(app, '/approvals')).json();
    expect(res.items).toHaveLength(1);
    expect(res.items[0]).toMatchObject({
      runId: 'sus-1', toolCallId: 'call-1', toolName: 'chargeCard',
      args: { amount: 99 }, reason: 'high amount',
    });
  });

  it('capabilities reports the governance flags', async () => {
    const journal = new InMemoryJournal();
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, resume: async () => ({}), org: {} });
    const caps = await (await call(app, '/capabilities')).json();
    expect(caps.approvals).toBe(true);
    expect(caps.audit).toBe(true);
    expect(caps.organizations).toBe(true);
  });
});

describe('governance: /audit', () => {
  it('a resume decision lands in the audit log (approve + actor header)', async () => {
    const journal = new InMemoryJournal();
    await seedSuspended(journal);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, resume: async () => ({ text: 'continue' }) });

    const res = await call(app, '/runs/sus-1/resume', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-gnl-actor': 'ayse@acme.co' },
      body: JSON.stringify({ approvals: { 'call-1': true } }),
    });
    expect(res.status).toBe(200);

    const audit = await (await call(app, '/audit')).json();
    expect(audit.items).toHaveLength(1);
    expect(audit.items[0]).toMatchObject({ actor: 'ayse@acme.co', action: 'approve', target: 'sus-1' });

    // action filter: a deny search returns empty
    const denies = await (await call(app, '/audit?action=deny')).json();
    expect(denies.items).toHaveLength(0);
  });

  it('a rejection is recorded as "deny"', async () => {
    const journal = new InMemoryJournal();
    await seedSuspended(journal, 'sus-2');
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, resume: async () => ({}) });
    await call(app, '/runs/sus-2/resume', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ approvals: { 'call-1': false } }),
    });
    const audit = await (await call(app, '/audit?action=deny')).json();
    expect(audit.items).toHaveLength(1);
    expect(audit.items[0].actor).toBe('anon');
  });
});

describe('governance: DELETE /runs/:id (GDPR purge)', () => {
  it('deletes all traces of the run, lands in audit; a neighboring run is left alone', async () => {
    const journal = new InMemoryJournal();
    await seedSuspended(journal, 'del-1');
    await seedSuspended(journal, 'del-10'); // a prefix neighbor — must NOT be touched
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });

    const res = await call(app, '/runs/del-1?allowUnfinished=true', { method: 'DELETE', headers: { 'x-gnl-actor': 'dpo@acme.co' } });
    expect(res.status).toBe(200);
    expect((await res.json()).deleted).toBe(1); // the purge reports the number of RUNS it deleted
    expect(await journal.readRun('del-1')).toEqual([]); // the run and its records no longer read back
    expect((await journal.readRun('del-10')).length).toBeGreaterThan(0);

    const runs = await (await call(app, '/runs')).json();
    const ids = runs.map((r: any) => r.runId);
    expect(ids).not.toContain('del-1');
    expect(ids).toContain('del-10');

    const audit = await (await call(app, '/audit?action=run.purge')).json();
    expect(audit.items[0]).toMatchObject({ actor: 'dpo@acme.co', target: 'del-1' });
  });
});

describe('governance: DELETE /runs/:id refuses a row that no run wrote', () => {
  it('409, and the threads it would have taken are still there', async () => {
    // The index can hold a row for something that never ran: `parseJournalKey` claims any key with
    // a `:model:`/`:tool:` SEGMENT, so a thread named `model` gives `mem:model:working`, read as a
    // run called `mem`. It appears in GET /runs as an ordinary completed run — one click from a
    // purge that deletes by PREFIX, which here is every thread in the journal.
    //
    // 409 rather than 404 on purpose: the row really is there and the operator can see it listed.
    // Answering "not found" about something on their screen is its own kind of lie.
    const journal = new InMemoryJournal();
    // Threads on the store (the memory the engine keeps): two people's conversations, and a thread named `model`.
    const memory = new BasicMemory(journal as never);
    await memory.append('alice', [{ role: 'user', content: 'ALICE' }]);
    await memory.append('bob', [{ role: 'user', content: 'BOB' }]);
    // A thread named `model` (the old poison) is refused at write now ("would collide with the journal's key schema"), so it
    // cannot make a ghost run row; a thread whose id IS the purged id stands in for it.
    await memory.append('mem', [{ role: 'user', content: 'MEM' }]);
    expect((await memory.getMessages('alice')).length, 'the threads are on the store before the purge').toBe(1);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });

    // The store admitted no run under `mem`: a memory-only id is not a run, so it is not listed either.
    const listed = await (await call(app, '/runs')).json();
    expect(listed.map((r: any) => r.runId)).not.toContain('mem');

    const res = await call(app, '/runs/mem', { method: 'DELETE', headers: { 'x-gnl-actor': 'dpo@acme.co' } });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('run_not_a_run');

    expect((await memory.getMessages('alice')).map((m: any) => m.content)).toEqual(['ALICE']);
    expect((await memory.getMessages('bob')).map((m: any) => m.content)).toEqual(['BOB']);
    expect((await memory.getMessages('mem')).map((m: any) => m.content)).toEqual(['MEM']);
  });

  it('a run that has not ended is refused (409 run_not_ended) naming it, nothing deleted; with ?allowUnfinished=true it goes, and the audit line says so', async () => {
    const journal = new InMemoryJournal();
    await seedSuspended(journal, 'asks-1');
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const del = (query = '') => call(app, `/runs/asks-1${query}`, { method: 'DELETE', headers: { 'x-gnl-actor': 'dpo@acme.co' } });
    for (const query of ['', '?allowUnfinished=1']) { // only the word `true` is the operator's yes
      const res = await del(query);
      expect(res.status, query).toBe(409);
      const body = await res.json();
      expect(body).toMatchObject({ code: 'run_not_ended', runs: [{ runId: 'asks-1', state: 'suspended', unknownEffects: 0 }] });
      expect(typeof body.runs[0].lastActivity).toBe('number');
      expect(body.error).toContain('deleted nothing');
    }
    expect((await journal.readRun('asks-1')).length).toBeGreaterThan(0);
    expect((await (await call(app, '/audit?action=run.purge')).json()).items).toEqual([]);
    expect((await del('?allowUnfinished=true')).status).toBe(200);
    expect(await journal.readRun('asks-1')).toEqual([]);
    expect((await (await call(app, '/audit?action=run.purge')).json()).items[0]).toMatchObject({ target: 'asks-1', detail: { allowUnfinished: true } });
  });

  it('CONTROL: a real run still purges — the guard must not lock the operator out', async () => {
    const journal = new InMemoryJournal();
    await seedModelStep(journal, 'real-1', { content: [{ type: 'text', text: 'ok' }], finishReason: 'stop' }); // ended: one that waits is refused (run_not_ended)
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await call(app, '/runs/real-1', { method: 'DELETE', headers: { 'x-gnl-actor': 'dpo@acme.co' } });
    expect(res.status).toBe(200);
  });
});

describe('governance: /runs/:id/scores', () => {
  it('returns the memoized runtime scores (registry/scoreRun key scheme)', async () => {
    const journal = new InMemoryJournal();
    await seedModelStep(journal, 'sc-run', { content: [{ type: 'text', text: 'ok' }], finishReason: 'stop' });
    // The scores `scoreRun` memoizes on the store, one per scorer name.
    await scoreRunMemoized(journal as never, 'sc-run', { name: 'len', score: () => ({ score: 11 }) }, { output: 'ok' } as never);
    await scoreRunMemoized(journal as never, 'sc-run', { name: 'judge', score: () => ({ score: 0.9, reason: 'good' }) }, { output: 'ok' } as never);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await (await call(app, '/runs/sc-run/scores')).json();
    expect(res.scores.len).toEqual({ score: 11 });
    expect(res.scores.judge).toEqual({ score: 0.9, reason: 'good' });
  });
});

describe('governance: /runs/:id/processors (compliance reports)', () => {
  it('returns findings written via recordProcessorReport (the processor reports of a run, on the store)', async () => {
    const journal = new InMemoryJournal();
    await seedModelStep(journal, 'proc-run', { content: [{ type: 'text', text: 'ok' }], finishReason: 'stop' });
    const ctx = { journal, runId: 'proc-run' } as never;
    await recordProcessorReport(ctx, 'pii-redactor', 'input', { redactedCount: 2, types: ['email'] });
    await recordProcessorReport(ctx, 'prompt-injection', 'input', { matched: ['ignore previous'] });
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await (await call(app, '/runs/proc-run/processors')).json();
    expect(res.reports).toHaveLength(2);
    expect(res.reports.map((r: any) => r.name).sort()).toEqual(['pii-redactor', 'prompt-injection']);
  });

  it('an empty list if there is no record (not 500)', async () => {
    const app = createStudioApi({ allowOpenAccess: true, reader: await seeded() });
    const res = await (await call(app, '/runs/no-such-run/processors')).json();
    expect(res.reports).toEqual([]);
  });

  it('returns an empty list if the journal is not writable/listKeys (same pattern as scores/scheduler)', async () => {
    const bareReader = { listRuns: async () => [], readRun: async () => undefined };
    const app = createStudioApi({ allowOpenAccess: true, reader: bareReader as any });
    const res = await (await call(app, '/runs/x/processors')).json();
    expect(res.reports).toEqual([]);
  });

  it('capabilities.processors is on for a writable+listKeys journal', async () => {
    const app = createStudioApi({ allowOpenAccess: true, reader: await seeded() });
    const caps = await (await call(app, '/capabilities')).json();
    expect(caps.processors).toBe(true);
  });
});

describe('governance: /organizations (counters + budget)', () => {
  async function seedOrgRun(journal: InMemoryJournal, org: string, runId: string) {
    await seedModelStep(withOrg(journal, org), runId, {
      content: [{ type: 'text', text: 'ok' }],
      finishReason: 'stop',
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
    }, { spend: { inputTokens: 100, outputTokens: 50 } });
  }

  it('lists organizations with usage counters; computes budget overrun + webhook fires ONCE', async () => {
    const journal = new InMemoryJournal();
    await seedOrgRun(journal, 'acme', 'r1');
    await seedOrgRun(journal, 'acme', 'r2');
    await seedOrgRun(journal, 'globex', 'r1');
    const hooks: any[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: any, init: any) => { hooks.push(JSON.parse(init.body)); return { ok: true }; }) as any;
    try {
      const app = createStudioApi({
        allowOpenAccess: true,
        reader: journal,
        budgets: { default: { tokenLimit: 200 } }, // acme: 300 tokens → exceeds; globex: 150 → doesn't
        alerts: { webhook: 'http://alarm.local/hook' },
      });
      const res = await (await call(app, '/organizations')).json();
      const acme = res.organizations.find((o: any) => o.id === 'acme');
      const globex = res.organizations.find((o: any) => o.id === 'globex');
      expect(acme).toMatchObject({ runs: 2, tokens: 300 });
      expect(acme.budget.exceeded).toBe(true);
      expect(globex.budget.exceeded).toBe(false);
      expect(hooks).toHaveLength(1); // only acme, once
      expect(hooks[0]).toMatchObject({ type: 'budget-exceeded', org: 'acme' });

      await call(app, '/organizations'); // second call → the marker means the webhook is NOT fired again
      expect(hooks).toHaveLength(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('a label saved via POST /organizations is returned in the GET /organizations response (bug: it used to never be read)', async () => {
    const journal = new InMemoryJournal();
    await seedOrgRun(journal, 'acme', 'r1');
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {} }); // POST /organizations requires multi-org
    const create = await call(app, '/organizations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'acme', label: 'Acme Inc.' }),
    });
    expect(create.status).toBe(200);

    const res = await (await call(app, '/organizations')).json();
    const acme = res.organizations.find((o: any) => o.id === 'acme');
    expect(acme.label).toBe('Acme Inc.');

    // An unlabeled (only discovered, never POSTed) organization has no label field.
    await seedOrgRun(journal, 'globex', 'r1');
    const res2 = await (await call(app, '/organizations')).json();
    const globex = res2.organizations.find((o: any) => o.id === 'globex');
    expect(globex.label).toBeUndefined();
  });

  it('budget.inherited: true if the organization has no own budget settings (inherited from default); false if it has its own', async () => {
    const journal = new InMemoryJournal();
    await seedOrgRun(journal, 'acme', 'r1');
    await seedOrgRun(journal, 'globex', 'r1');
    await writeBudget(journal, 'default', { tokenLimit: 1000 });
    await writeBudget(journal, 'acme', { tokenLimit: 500 }); // acme manages its own budget
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });

    const res = await (await call(app, '/organizations')).json();
    const acme = res.organizations.find((o: any) => o.id === 'acme');
    const globex = res.organizations.find((o: any) => o.id === 'globex');
    expect(acme.budget).toMatchObject({ tokenLimit: 500, inherited: false });
    expect(globex.budget).toMatchObject({ tokenLimit: 1000, inherited: true }); // no own doc → default
  });
});

describe('governance: /organizations (CRUD + audit)', () => {
  async function seedOrgRun(journal: InMemoryJournal, org: string, runId: string) {
    await seedModelStep(withOrg(journal, org), runId, {
      content: [{ type: 'text', text: 'ok' }],
      finishReason: 'stop',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    });
  }

  it('POST /organizations registers it; GET /organizations sees the same record', async () => {
    const journal = new InMemoryJournal();
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {} });
    const H = { 'content-type': 'application/json' };

    const created = await (await call(app, '/organizations', { method: 'POST', headers: H, body: JSON.stringify({ id: 'acme' }) })).json();
    expect(created).toMatchObject({ ok: true, organization: { id: 'acme' } });
    const viaGet = await (await call(app, '/organizations')).json();
    expect(viaGet.organizations.map((o: any) => o.id)).toContain('acme');
  });

  it('DELETE /organizations/:id and PUT /organizations/:id/budget write/delete; org.* actions land in audit', async () => {
    const storage = new InMemoryStorage();
    const journal = toJournal(storage.runs);
    await seedOrgRun(journal, 'acme', 'r1');
    // DELETE requires multi-org, and the storage it erases the organization from (`userErasure`).
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {}, userErasure: { storage } });

    const put = await call(app, '/organizations/acme/budget', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tokenLimit: 50 }),
    });
    expect(put.status).toBe(200);
    expect(await readOwnBudget(journal, 'acme')).toMatchObject({ tokenLimit: 50 });

    expect((await runOwnerOf(withOrg(journal, 'acme') as never, 'r1')).state, 'the organization\'s run is on the store before the delete').toBe('owned');
    const del = await call(app, '/organizations/acme', { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect((await runOwnerOf(withOrg(journal, 'acme') as never, 'r1')).state, 'the organization\'s run is gone').toBe('missing');
    expect(await readOwnBudget(journal, 'acme')).toBeUndefined();

    // org.* action names land in audit.
    const audit = await (await call(app, '/audit')).json();
    const actions = audit.items.map((i: any) => i.action);
    expect(actions).toContain('org.budget');
    expect(actions).toContain('org.delete');
  });

  it('an operator org-management audit record fills the "org" field from the target (the column doesn\'t stay empty)', async () => {
    // Regression: an operator actor has no orgId → the audit "org" column always looked empty.
    // For org.create/org.delete/org.budget, the relevant org IS the target → org=target should hold.
    const storage = new InMemoryStorage();
    const journal = toJournal(storage.runs);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {}, userErasure: { storage } });

    await call(app, '/organizations', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'blk1' }),
    });
    await call(app, '/organizations/blk1/budget', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tokenLimit: 50 }),
    });
    await call(app, '/organizations/blk1', { method: 'DELETE' });

    const audit = await (await call(app, '/audit')).json();
    const byAction = Object.fromEntries(audit.items.map((i: any) => [i.action, i]));
    expect(byAction['org.create'].org).toBe('blk1');
    expect(byAction['org.budget'].org).toBe('blk1');
    expect(byAction['org.delete'].org).toBe('blk1');
  });

  it('a deleted organization (no runs, only registered) does NOT remain in the GET /organizations list (tombstone filter)', async () => {
    // Regression: "0 records deleted but it stays on screen". The delete clears the organization's registration on the store,
    // but a listing that did not filter on it still listed the org → it came back.
    const storage = new InMemoryStorage();
    const journal = toJournal(storage.runs);
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {}, userErasure: { storage } });

    const create = await call(app, '/organizations', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'blk1' }),
    });
    expect(create.status).toBe(200);
    const before = await (await call(app, '/organizations')).json();
    expect(before.organizations.map((o: any) => o.id)).toContain('blk1');

    const del = await call(app, '/organizations/blk1', { method: 'DELETE' });
    expect(del.status).toBe(200);

    const after = await (await call(app, '/organizations')).json();
    expect(after.organizations.map((o: any) => o.id)).not.toContain('blk1');
  });

  it('capabilities: organizations/orgManage flag names (old tenants/tenantManage REMOVED)', async () => {
    const journal = new InMemoryJournal();
    const app = createStudioApi({ allowOpenAccess: true, reader: journal, org: {} });
    const caps = await (await call(app, '/capabilities')).json();
    expect(caps.organizations).toBe(true);
    expect(caps.orgManage).toBe(true);
    expect(caps.tenants).toBeUndefined();
    expect(caps.tenantManage).toBeUndefined();
  });
});

// API-02: GET /organizations used to sequentially run listRuns()+getRunCost (full readRun per run) for
// EVERY run of EVERY organization on EVERY call (the endpoint is polled every 10s from Organizations.tsx/
// Users.tsx) — an N+1 that reads the whole journal repeatedly. It now prefers the SAME materialized-counter
// shortcut GET /metrics already uses (readMetricsSummary → O(1) getCounters point-read per org), falling
// back to the legacy per-run scan only when no materialized data exists yet (mirrors metrics-endpoint.test.ts).
describe('governance: /organizations (perf — materialized fast path, API-02)', () => {
  it('materialized counters: tokens/costUsd come from readMetricsSummary and readRun is NEVER called', async () => {
    const journal = new InMemoryJournal();
    const view = withOrg(journal, 'acme');
    // Seed a model step (so readRun/getRunCost WOULD see it if the scan path ran) then record it into
    // the materialized per-org counters — the same way registry.ts's post-run hook does in production.
    await seedModelStep(view, 'r1', { usage: { inputTokens: 60, outputTokens: 40, totalTokens: 100 } }, { spend: { inputTokens: 60, outputTokens: 40 } });

    const readRunSpy = vi.spyOn(journal, 'readRun');
    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await (await call(app, '/organizations')).json();

    const acme = res.organizations.find((o: any) => o.id === 'acme');
    expect(acme).toMatchObject({ id: 'acme', runs: 1, tokens: 100, source: 'materialized' });
    expect(acme.costUsd).toBe(0); // 'unknown' modelId has no pricing entry — still exercises the derive-cost path
    expect(readRunSpy).not.toHaveBeenCalled();
  });

  it('no materialized counters (runs still open, nothing settled into the daily stats): legacy scan path gives the SAME result as before', async () => {
    const journal = new InMemoryJournal();
    await seedModelStep(withOrg(journal, 'acme'), 'r1', {
      content: [{ type: 'text', text: 'ok' }],
      finishReason: 'stop',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    }, { end: 'open' });
    await seedModelStep(withOrg(journal, 'acme'), 'r2', {
      content: [{ type: 'text', text: 'ok' }],
      finishReason: 'stop',
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    }, { end: 'open' });

    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await (await call(app, '/organizations')).json();
    const acme = res.organizations.find((o: any) => o.id === 'acme');
    expect(acme).toMatchObject({ id: 'acme', runs: 2, tokens: 45, source: 'scan' });
  });

  it('org-scoped view counts its own runs by status (CHANGELOG: "`withOrg(journal, o)` … now answer `countRunsByStatus`, counted by the store in the organization only") — GET /organizations does not crash', async () => {
    const journal = new InMemoryJournal();
    const view = withOrg(journal, 'acme');
    await seedModelStep(view, 'r1', { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }, { spend: { inputTokens: 1, outputTokens: 1 } });
    // The organization's view answers the count, in the organization only (it used to omit it, the trap this test guards against).
    expect(typeof (view as any).countRunsByStatus).toBe('function');
    expect(Object.values(await (view as any).countRunsByStatus() as Record<string, number>).reduce((a, b) => a + b, 0), 'the view counts the one run it holds').toBe(1);

    const app = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await call(app, '/organizations');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.organizations.find((o: any) => o.id === 'acme')).toMatchObject({ runs: 1, source: 'materialized' });
  });
});
