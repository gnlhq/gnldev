// K1 — auto-REST's blocked errors (OutcomeUnknownError/RunBusyError/RetryLimitExceededError)
// verify that when thrown from runDurable, /run and /resume now return a machine-readable
// {code,resumable} body (consistent with BLOCKED_CODES on the SSE path (sse.ts) — see review finding A).
// Previously these errors fell through to a generic 400 (no code/detail/resumable).
import { describe, it, expect, vi } from 'vitest';
import { InMemoryJournal, mintCallId } from '@gnldev/durable';
import { modelRecord, seedModelStep, seedRunningCall } from '../../durable/test/store-seed.js';
import { freezeInput } from '../../durable/test/store/admission/fixture.js';
import { scopeOf } from '../../durable/src/store-scope.js';
import { UNKNOWN as NOBODY } from '../../durable/src/run-identity.js';
import { createRestApi } from '../src/index.js';
import { call } from './call.js';

// ONE copy of durable: what this file seeds and the code under test share one store link.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

/** Produces a chargeCard tool-call with toolCallId 'call-1' on every call (same pattern as durable/test/blocked-sentinel.test.ts). */
function stubbornModel(): any {
  return {
    specificationVersion: 'v2',
    provider: 'mock',
    modelId: 'm',
    supportedUrls: {},
    doGenerate: async () => ({
      content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'chargeCard', input: JSON.stringify({ amount: 20 }) }],
      finishReason: 'tool-calls',
      usage,
      warnings: [],
    }),
  };
}

/** The run's model step 0 (answered through the store: it asked for the call `call-1`), so a run is at its tool call. */
async function steppedRun(journal: InMemoryJournal, runId: string): Promise<number> {
  const content = [{ type: 'tool-call', toolCallId: mintCallId('call-1', runId, 0, 0), toolName: 'chargeCard', input: JSON.stringify({ amount: 20 }) }];
  return seedModelStep(journal, runId, modelRecord(2, { content, finishReason: 'tool-calls' }), { end: 'open', caller: NOBODY, details: { limits: { limitsSource: 'birth' } } });
}

describe('@gnldev/server — K1 blocked errors (outcome_unknown/run_busy)', () => {
  it('/run: a failed side-effect record (outcome unknown, K-1/R12) → 409 + code=outcome_unknown + resumable:true', async () => {
    const journal = new InMemoryJournal();
    // chargeCard has a side effect (declares nothing = the safe default): a prior 'failed' record means its outcome
    // is unknown — it is NOT re-run (an approval would not answer it either); the run waits for a person.
    {
      const s = await scopeOf(journal, 'blocked-errors');
      const epoch = await steppedRun(journal, 'r1');
      const toolCallId = mintCallId('call-1', 'r1', 0, 0);
      const call = { callId: `c-r1-${toolCallId}`, toolCallId, toolName: 'chargeCard', callAddress: `r1:tool:${toolCallId}`, argsHash: '0000000000000007', sideEffect: true };
      const taken = await s.store.toolCalls.takeClaim({ ...s.at, runId: 'r1', attemptEpoch: epoch, call, claimTtlMs: 30_000, holdId: `h-${call.callId}` } as never);
      if (taken.outcome !== 'taken') throw new Error(`the claim was not taken: ${JSON.stringify(taken)}`);
      await s.store.toolCalls.endCall({ ...s.at, runId: 'r1', holder: taken.holder, ending: { state: 'failed', error: 'timeout' } } as never);
    }
    let charges = 0;
    const api = createRestApi({
      journal,
      agents: {
        pay: {
          model: stubbornModel(),
          tools: { chargeCard: { execute: async () => { charges++; return { charged: 20 }; } } as any },
        },
      },
    }, { allowOpenAccess: true });

    const res = await call(api, '/agents/pay/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId: 'r1', prompt: 'process a refund' }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe('outcome_unknown');
    expect(body.resumable).toBe(true);
    expect(charges).toBe(0); // NO double charge — tool never executed
  });

  it('/resume: concurrent execution (fresh running record) → 409 + code=run_busy + resumable:true', async () => {
    const journal = new InMemoryJournal();
    // /resume reads the run's input from the store → the run must exist (born, its model step answered) first.
    // Fresh 'running' claim (within the claim TTL, renewed just now) → treated as another executor still running.
    const epoch = await steppedRun(journal, 'r2');
    const sc = await scopeOf(journal, 'blocked-errors');
    await freezeInput(sc.store, sc.at.orgId ?? '', 'r2', { prompt: 'process a refund' });
    await seedRunningCall(journal, 'r2', epoch, mintCallId('call-1', 'r2', 0, 0), { toolName: 'chargeCard', claimTtlMs: 30_000 });
    const api = createRestApi({
      journal,
      agents: {
        pay: {
          model: stubbornModel(),
          tools: { chargeCard: { execute: async () => ({ charged: 20 }) } as any },
        },
      },
    }, { allowOpenAccess: true });

    const res = await call(api, '/agents/pay/resume', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId: 'r2', approvals: {} }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe('run_busy');
    expect(body.resumable).toBe(true);
  });
});

/**
 * A `runId` re-used for a DIFFERENT thread is a caller mistake, and the wire has to say so.
 *
 * `RunThreadMismatchError` carries a `name` and a `detail` so an HTTP layer can map it instead of
 * matching the message string — and nothing mapped it: it matched neither `limitErrorResponse` nor
 * `blockedErrorCode`, so it fell through to the generic 400, which serialises `message` alone.
 * Measured on both routes: no `code`, and the `detail` naming the two threads was built and dropped.
 *
 * 409 rather than 400 (well-formed request, collides with an existing conversation) and no `resumable`
 * — the three blocked errors above want a client to retry the same runId, and this one never will
 * succeed for this thread.
 */
describe('@gnldev/server — a runId re-used on another thread', () => {
  const mkModel = (): any => ({
    specificationVersion: 'v2', provider: 'mock', modelId: 'm', supportedUrls: {},
    doGenerate: async () => ({ content: [{ type: 'text', text: 'ok' }], finishReason: 'stop', usage, warnings: [] }),
  });

  for (const route of ['/agents/a/run', '/agents/a/stream']) {
    it(`${route} → 409 + code=run_thread_mismatch + the detail naming both threads`, async () => {
      const app = createRestApi(
        {
          journal: new InMemoryJournal(),
          memory: { loadContext: async () => ({ messages: [] }), append: async () => {}, getMessages: async () => [] },
          agents: { a: { model: mkModel() } },
        } as never,
        { allowOpenAccess: true },
      );
      const post = (body: unknown) => call(app, route, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });

      // PRECONDITION: the runId is established for thread A. Without it the second call is a first
      // call and the assertion below would pass against nothing.
      expect((await post({ runId: 'rx', threadId: 'A', prompt: 'first' })).status).toBe(200);

      const res = await post({ runId: 'rx', threadId: 'B', prompt: 'ikinci' });
      expect(res.status, 'the mismatch fell through to the generic error path').toBe(409);
      const body = await res.json();
      expect(body.code, 'a consumer still has to match on the message string').toBe('run_thread_mismatch');
      expect(body.detail, 'the refusal does not say which threads collided')
        .toEqual({ runId: 'rx', startedForThread: 'A', requestedThread: 'B' });
      expect(body.resumable, 'a runId that can never succeed was advertised as retryable').toBeUndefined();
    });
  }
});
