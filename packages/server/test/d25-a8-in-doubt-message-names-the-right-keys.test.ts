// d25 A8 — the "it may already have happened" refusal over REST says what releases the call. Under K-1/R12 it is
// the OUTCOME question (409, code outcome_unknown): no approval releases it, so the message must NOT advise
// approval keys (following such advice used to re-run a call that may have landed). It names the real answers —
// declareInDoubtDone / declareInDoubtNotDone — and following THEM, however many rounds it takes, lets the call
// through exactly once per "it did not run".
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { InMemoryStorage, pendingWork, declareInDoubtNotDone } from '@gnldev/durable';
import { createRestApi } from '../src/index.js';
import { call } from './call.js';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const toolResults = (prompt: any[] | undefined) => (prompt ?? []).filter((m: any) => m.role === 'tool').length;
function model(ids: string[]): any {
  const callOf = (prompt: any[]) => { const id = ids[toolResults(prompt)]; return id ? { type: 'tool-call', toolCallId: id, toolName: 'refund', input: JSON.stringify({ amount: 12500 }) } : undefined; };
  return {
    specificationVersion: 'v2', provider: 'mock', modelId: 'm', supportedUrls: {},
    doGenerate: async ({ prompt }: any) => { const c = callOf(prompt); return c
      ? { content: [c], finishReason: 'tool-calls', usage, warnings: [] }
      : { content: [{ type: 'text', text: 'Done.' }], finishReason: 'stop', usage, warnings: [] }; },
  };
}
function mkApi(failFirst = 1, ids = ['c1', 'c2']) {
  let n = 0;
  const storage = new InMemoryStorage();
  const api = createRestApi({ storage, memory: false, agents: { support: { model: model(ids), tools: { refund: {
    description: 'refund', inputSchema: z.object({ amount: z.number() }), sideEffect: true, idempotency: 'args', maxRetries: 5,
    execute: async () => { n++; if (n <= failFirst) throw new Error('provider 502 after the request left'); return { ok: true }; },
  } } } } } as never, { allowOpenAccess: true, protectionsBanner: false } as never);
  return { api, storage, effects: () => n };
}
const post = (api: any, path: string, body: unknown) => call(api, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
/** The person's "it did not run" for the run's call in doubt, taken from what `gnl pending` lists. */
async function notDone(storage: InMemoryStorage, runId: string): Promise<boolean> {
  const call = (await pendingWork(storage.runs)).inDoubt.find((c) => c.runId === runId);
  expect(call, `the call of ${runId} is listed in doubt`).toBeDefined();
  return declareInDoubtNotDone(storage.runs, call!, { by: 'operator' });
}

describe('d25 A8 — the in-doubt refusal names what releases it: the outcome answers, never approval keys', () => {
  for (const door of ['run', 'resume'] as const) {
    it(`${door}: the refusal names the outcome answers; approvals sent anyway release nothing; "it did not run" does`, async () => {
      const { api, storage, effects } = mkApi();
      const runId = `a8-${door}`;
      const first = await post(api, '/agents/support/run', { runId, prompt: 'refund' });
      expect(effects(), 'precondition: one attempt, it failed').toBe(1);
      expect(first.status).toBe(409);
      const refused = await post(api, '/agents/support/run', { runId, prompt: 'refund' });
      const text = await refused.text();
      expect(refused.status).toBe(409);
      expect(text, 'precondition: refused as an unknown outcome').toContain('outcome_unknown');
      expect(text, 'the message names the answer "it happened"').toContain('declareInDoubtDone');
      expect(text, 'the message names the answer "it did not"').toContain('declareInDoubtNotDone');
      expect(text, 'the message advises approval keys, which answer nothing').not.toMatch(/approvals\[/);
      // The old remedy — every id the run could mean, sent as approvals — releases nothing.
      const approvals = { c1: true, c2: true };
      const body = door === 'resume' ? { runId, approvals } : { runId, prompt: 'refund', approvals };
      const r = await post(api, `/agents/support/${door}`, body);
      expect(r.status, 'an approval released the call').toBe(409);
      expect(effects(), 'an approval re-ran a call whose outcome is unknown').toBe(1);
      // The deliberate re-run: a person says it did not run; then the next call runs it once.
      expect(await notDone(storage, runId)).toBe(true);
      const ok = await post(api, `/agents/support/${door}`, door === 'resume' ? { runId } : { runId, prompt: 'refund' });
      const t = await ok.text();
      expect(ok.status, t.slice(0, 400)).toBe(200);
      expect(t).not.toContain('outcome_unknown');
      expect(effects(), 'the answered retry ran once').toBe(2);
    });
  }

  // Sibling: the retry that "it did not run" released failed again (a second attempt in doubt). The new question
  // must be answerable the same way — however many rounds it takes.
  it('run: a second failed attempt, a second outcome question — answering it each time still gets through', async () => {
    const { api, storage, effects } = mkApi(2, ['c1', 'c2', 'c3']);
    const runId = 'a8-twice';
    let r: Response | undefined; let t = '';
    for (let round = 0; round < 4; round++) {
      r = await post(api, '/agents/support/run', { runId, prompt: 'refund' });
      t = await r.text();
      if (!t.includes('outcome_unknown')) break;
      expect(r.status, `round ${round}: ${t.slice(0, 400)}`).toBe(409);
      expect(t, `round ${round}: the message advises approval keys`).not.toMatch(/approvals\[/);
      expect(await notDone(storage, runId), `round ${round}: "it did not run" is recorded`).toBe(true);
    }
    expect(r!.status, t.slice(0, 400)).toBe(200);
    expect(t).not.toContain('outcome_unknown');
    expect(effects()).toBe(3);
  });
});
