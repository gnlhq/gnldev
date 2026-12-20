// K-7a, ruling T2 at the REST door: `POST /agents/:name/resume` on a run id retention swept answers 409
// `run_swept` — not 404 "no recorded input" — and runs nothing.
//
// PROPOSED SURFACE: none new (409 `run_swept` is the existing rendering of `RunSweptError`).
import { describe, it, expect } from 'vitest';
import { InMemoryJournal, sweepRuns } from '@gnldev/durable';
import { createRestApi } from '../src/index.js';
import { call } from './call.js';

const HOUR = 3_600_000;
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const mkStream = (arr: any[]) => new ReadableStream({ start(c) { for (const p of arr) c.enqueue(p); c.close(); } });
/** A model that calls `charge` once, then answers. Works for both generate and stream. */
function mkModel(): any {
  const call1 = [{ type: 'tool-call', toolCallId: 'c1', toolName: 'charge', input: '{}' }];
  const text = [{ type: 'text', text: 'ok' }];
  return {
    specificationVersion: 'v2', provider: 'mock', modelId: 'm', supportedUrls: {},
    doGenerate: async ({ prompt }: any) => {
      const done = (prompt ?? []).some((m: any) => m.role === 'tool');
      return { content: done ? text : call1, finishReason: done ? 'stop' : 'tool-calls', usage, warnings: [] };
    },
    doStream: async ({ prompt }: any) => {
      const done = (prompt ?? []).some((m: any) => m.role === 'tool');
      return {
        stream: mkStream(done
          ? [{ type: 'stream-start', warnings: [] }, { type: 'text-start', id: '1' }, { type: 'text-delta', id: '1', delta: 'ok' }, { type: 'text-end', id: '1' }, { type: 'finish', finishReason: 'stop', usage }]
          : [{ type: 'stream-start', warnings: [] }, { type: 'tool-call', toolCallId: 'c1', toolName: 'charge', input: '{}' }, { type: 'finish', finishReason: 'tool-calls', usage }]),
      };
    },
  };
}

const post = (api: any, path: string, body: unknown) =>
  call(api, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('POST /agents/:name/resume on a swept run', () => {
  const setup = async () => {
    const journal = new InMemoryJournal();
    const state = { effects: 0 };
    const tools = { charge: { description: 'charge', sideEffect: true, recover: async () => ({ done: false }), execute: async () => ({ ok: ++state.effects }) } };
    const api = createRestApi({ journal, agents: { a: { model: mkModel(), tools: tools as never, maxSteps: 4 } } }, { allowOpenAccess: true });
    const first = await post(api, '/agents/a/run', { runId: 'raw-1', resourceId: 'u-ayse', prompt: 'pay' });
    expect(first.status, await first.clone().text()).toBe(200);
    await first.text();
    expect(state.effects).toBe(1);
    return { journal, state, api };
  };

  it('answers 409 run_swept and the effect count stays 1', async () => {
    const { journal, state, api } = await setup();
    expect((await sweepRuns(journal as never, { olderThanMs: HOUR, now: Date.now() + 24 * HOUR } as never)).purged.length).toBeGreaterThan(0);
    const res = await post(api, '/agents/a/resume', { runId: 'raw-1', resourceId: 'u-ayse' });
    const text = await res.text();
    expect(state.effects).toBe(1);
    expect(res.status, `status of the resume (body: ${text.slice(0, 120)})`).toBe(409);
    expect(JSON.parse(text).code).toBe('run_swept');
  });

  it('SIBLING: a run id that never existed still answers 404 run_not_found (a swept id is not every unknown id)', async () => {
    const { api } = await setup();
    const res = await post(api, '/agents/a/resume', { runId: 'never-was', resourceId: 'u-ayse' });
    await res.text();
    expect(res.status).toBe(404);
  });
});
