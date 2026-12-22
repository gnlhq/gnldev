// K-1 round 4, R29 (1): the REST-level `approval_key_ambiguous` 409, for questions approvals DO answer.
//
// On main this was pinned by k3x-raw-approval.test.ts through a crash question; since K-1 a crash question is the
// outcome question and no approval answers it, so that file no longer reaches the case. It is pinned here with an
// ordinary APPROVAL question: a guard asks before the side-effecting `pay` runs. The provider names every call
// `call_0`. Two open approval questions of one run share that raw id: the first is the real suspended record, the
// second is a copy of it under the next step's GNL id (`mintCallId('call_0', runId, 1, 0)`) — the state a run that
// asked in two steps would leave (as main built it).
//   `approvals: { call_0: true }` over REST /run and /resume → 409 `approval_key_ambiguous`, nothing recorded
//     (no approval key written), nothing runs.
//   Control: the GNL id of one of them is accepted (200) and the work runs once.
//   Control: with ONE open question, the raw id is accepted as an alias (200, once).
// Unit-level twin: packages/durable/test/k3d-identity-rules.test.ts, S21 ('two open questions carry it →
// AmbiguousApprovalKeyError, nothing written, 409 approval_key_ambiguous'); code table in packages/durable/src/errors.ts.
// No process boundary is claimed (the question is an approval, not a crash): in-process server over a real
// store (SQLite, and Postgres when GNL_PG_URL is set).
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { mintCallId } from '@gnldev/durable';
import { createRestApi } from '../../server/dist/index.js';
import { chatSurface } from '../dist/index.js';
import { AgentMemory } from '../../memory/dist/index.js';
import { openStorage } from './k3x/lib.js';
import { scopeOf } from '../../durable/dist/store-scope.js';
import { admitIn } from '../../durable/dist/run-identity.js';
import { user } from '@gnldev/durable';

const ROOT = join(__dirname, '..', '..', '..');
const PG_URL = process.env.GNL_PG_URL;
const durableRequire = createRequire(join(ROOT, 'packages', 'durable', 'package.json'));
const BACKENDS = ['sqlite', ...(PG_URL ? ['pg'] : [])];
const cleanups: Array<() => Promise<void>> = [];
afterAll(async () => { await Promise.allSettled(cleanups.map((c) => Promise.race([c(), new Promise((r) => setTimeout(r, 20_000))]))); }, 60_000);
let seq = 0;
async function store(backend: string): Promise<{ backend: string; db: string }> {
  if (backend === 'sqlite') {
    const dir = mkdtempSync(join(tmpdir(), 'k3amb-'));
    cleanups.push(async () => { rmSync(dir, { recursive: true, force: true }); });
    return { backend, db: join(dir, 'j.db') };
  }
  const name = `k3amb_${process.pid}_${Date.now().toString(36)}_${seq++}`;
  const { Client } = durableRequire('pg');
  const admin = new Client({ connectionString: PG_URL }); await admin.connect(); await admin.query(`CREATE DATABASE ${name}`); await admin.end();
  cleanups.push(async () => { const a = new Client({ connectionString: PG_URL }); await a.connect(); await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await a.end(); });
  const u = new URL(PG_URL!); u.pathname = '/' + name; return { backend, db: u.toString() };
}

const RUN = 'r-amb';
function buildApi(storage: any, effects: string[]) {
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  const model: any = {
    specificationVersion: 'v2', provider: 'mock', modelId: 'm', supportedUrls: {},
    doGenerate: async () => { throw new Error('stream only'); },
    doStream: async ({ prompt }: any) => {
      const lastUser = prompt.map((m: any) => m.role).lastIndexOf('user');
      const answered = prompt.slice(lastUser).some((m: any) => m.role === 'tool');
      const parts: any[] = answered
        ? [{ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'paid' }, { type: 'text-end', id: 't' }, { type: 'finish', finishReason: 'stop', usage }]
        : [{ type: 'tool-call', toolCallId: 'call_0', toolName: 'pay', input: JSON.stringify({ amount: 5 }) }, { type: 'finish', finishReason: 'tool-calls', usage }];
      return { stream: new ReadableStream({ start(c) { c.enqueue({ type: 'stream-start', warnings: [] }); for (const p of parts) c.enqueue(p); c.close(); } }) };
    },
  };
  const config: any = {
    storage, preset: 'assistant', memoryFactory: (st: any) => new AgentMemory({ storage: st }),
    agents: { pharm: {
      model, system: 'you are a pharmacy assistant',
      guard: () => ({ action: 'require-approval', reason: 'a human decides' }),
      tools: { pay: { description: 'pay', inputSchema: z.object({ amount: z.number() }), sideEffect: true, execute: async (a: any) => { effects.push(`amount=${a.amount}`); return { ok: true, amount: a.amount }; } } },
    } },
  };
  return createRestApi(config, { allowOpenAccess: true, surfaces: [chatSurface()], protectionsBanner: false } as any);
}
const req = (path: 'run' | 'resume', body: Record<string, unknown>) =>
  new Request(`http://x/agents/pharm/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const turn = (approvals?: Record<string, boolean>) => ({ runId: RUN, resourceId: 'ayse', threadId: 'TH', messages: [{ role: 'user', content: 'pay 5' }], ...(approvals ? { approvals } : {}) });
const json = async (res: Response) => { const text = await res.text(); try { return { status: res.status, body: JSON.parse(text), text }; } catch { return { status: res.status, body: {} as any, text }; } };

/** The first turn: the guard asks. `twoQuestions` copies the suspended record under the next step's GNL id. */
async function setup(backend: string, twoQuestions: boolean) {
  const st = await store(backend);
  const storage = await openStorage(st.backend, st.db);
  const effects: string[] = [];
  const api = buildApi(storage, effects);
  const asked = await json(await api(req('run', turn())));
  const journal = storage.runs ?? storage;
  // The run's open approval question is the store's (`listRunCalls`): one call, suspended on its question.
  const sc = await scopeOf(journal, 'test');
  const calls = (await sc.store.toolCalls.listRunCalls({ ...sc.at, runId: RUN })).filter((r) => r.state === 'suspended');
  expect(calls.length, `precondition: one open approval question (${asked.status} ${asked.text.slice(0, 200)})`).toBe(1);
  const A = calls[0]!.toolCallId;
  const B = mintCallId('call_0', RUN, 1, 0);
  if (twoQuestions) {
    // The state a run that asked in two steps leaves: the same question asked again under the next step's GNL id, through the store.
    const epoch = (await admitIn(journal, { runId: RUN, caller: user('ayse'), kind: 'agent', newRun: false } as never)).attemptEpoch;
    const call = { callId: `c-${RUN}-${B}`, toolCallId: B, toolName: 'pay', callAddress: `${RUN}:tool:${B}`, argsHash: calls[0]!.argsHash ?? '0000000000000007', sideEffect: true };
    const out = await sc.store.toolCalls.askPerson({
      ...sc.at, runId: RUN, attemptEpoch: epoch, call, pass: 'before-claim', kind: 'approve', needs: 'approve', questionId: B,
      prompt: { title: 'ok?' }, sentinel: { __gnl_suspend: { toolCallId: B, toolName: 'pay', args: { amount: 5 }, reason: 'a human decides', kind: 'approve', needs: 'approve' } }, denialReason: 'Confirmation denied.',
    } as never);
    expect(out.outcome, 'precondition: the second question is asked').toBe('asked');
  }
  const approvalKeys = async () => (await sc.store.toolCalls.readAnswers({ ...sc.at, runId: RUN })).map((a) => a.id);
  expect(await approvalKeys(), 'precondition: nothing answered yet').toEqual([]);
  expect(effects, 'precondition: nothing ran').toEqual([]);
  return { api, effects, A, B, approvalKeys, close: async () => { try { await storage.close?.(); } catch { /* */ } } };
}

describe.each(BACKENDS)('REST: a raw provider id shared by two open approval questions [%s]', (backend) => {
  it('/run and /resume: approvals { call_0: true } → 409 approval_key_ambiguous, nothing recorded, nothing runs', async () => {
    const s = await setup(backend, true);
    expect(s.A, 'the two questions share the provider id').toMatch(/^call_0\.gnl-/);
    const a = await json(await s.api(req('run', turn({ call_0: true }))));
    expect(a.status, a.text.slice(0, 300)).toBe(409);
    expect(JSON.stringify(a.body)).toContain('approval_key_ambiguous');
    const b = await json(await s.api(req('resume', { runId: RUN, resourceId: 'ayse', approvals: { call_0: true } })));
    expect(b.status, b.text.slice(0, 300)).toBe(409);
    expect(JSON.stringify(b.body)).toContain('approval_key_ambiguous');
    expect(await s.approvalKeys(), 'no approval was recorded').toEqual([]);
    expect(s.effects, 'nothing ran').toEqual([]);
    await s.close();
  }, 60_000);

  it('control: the GNL id of one of the two questions is accepted, and the work runs once', async () => {
    const s = await setup(backend, true);
    const done = await json(await s.api(req('run', turn({ [s.A]: true }))));
    expect(done.status, done.text.slice(0, 300)).toBe(200);
    expect(s.effects).toEqual(['amount=5']);
    await s.close();
  }, 60_000);

  it('control: with ONE open question the raw id is an alias — /run accepts it and the work runs once', async () => {
    const s = await setup(backend, false);
    const done = await json(await s.api(req('run', turn({ call_0: true }))));
    expect(done.status, done.text.slice(0, 300)).toBe(200);
    expect(s.effects).toEqual(['amount=5']);
    await s.close();
  }, 60_000);

  it('control: with ONE open question the raw id is an alias — /resume accepts it and the work runs once', async () => {
    const s = await setup(backend, false);
    const done = await json(await s.api(req('resume', { runId: RUN, resourceId: 'ayse', approvals: { call_0: true } })));
    expect(done.status, done.text.slice(0, 300)).toBe(200);
    expect(s.effects).toEqual(['amount=5']);
    await s.close();
  }, 60_000);
});
