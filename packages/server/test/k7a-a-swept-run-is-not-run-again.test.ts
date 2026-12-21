// K-7a at the REST door: `POST /agents/:name/run` and `/stream` with a run id (or a work key) that retention
// already swept are answered 409 `run_swept` and the side effect does not run again. Within retention the same
// request replays the recorded answer (200, `X-Gnl-Idempotency-Status: replay`).
//
// PROPOSED SURFACE: the 409 `run_swept` answer is the existing rendering of `RunSweptError`
// (durable errors.ts `run_swept: 409`); `sweepRuns` with no tombstone option leaves the tombstone.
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

function mkApi() {
  const journal = new InMemoryJournal();
  const state = { effects: 0 };
  const tools = { charge: { description: 'charge', sideEffect: true, recover: async () => ({ done: false }), execute: async () => ({ ok: ++state.effects }) } };
  return { journal, state, api: createRestApi({ journal, agents: { a: { model: mkModel(), tools: tools as never, maxSteps: 4 } } }, { allowOpenAccess: true }) };
}
const post = (api: any, path: string, body: unknown) =>
  call(api, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const sweepAll = (journal: InMemoryJournal) => sweepRuns(journal as never, { olderThanMs: HOUR, now: Date.now() + 24 * HOUR } as never);

describe.each([['/agents/a/run'], ['/agents/a/stream']])('POST %s after retention swept the run', (path) => {
  const drain = async (res: Response) => { await res.text(); };
  const identities: Array<[string, Record<string, unknown>]> = [
    ['a raw runId', { runId: 'raw-1', resourceId: 'u-ayse', prompt: 'pay' }],
    ['a workKey', { workKey: 'invoice-4471', resourceId: 'u-ayse', prompt: 'pay' }],
  ];
  for (const [label, body] of identities) {
    it(`${label}: the repeat is answered 409 run_swept and the effect count stays 1`, async () => {
      const { journal, state, api } = mkApi();
      const first = await post(api, path, body);
      expect(first.status).toBe(200);
      await drain(first);
      expect(state.effects).toBe(1);
      expect((await sweepAll(journal)).purged.length, 'the run was swept').toBeGreaterThan(0);
      const again = await post(api, path, body);
      const text = await again.text();
      expect(state.effects, 'the swept work ran again: effects after the repeat').toBe(1);
      expect(again.status, `status of the repeat (body: ${text.slice(0, 120)})`).toBe(409);
      expect(JSON.parse(text).code).toBe('run_swept');
    });

    it(`SIBLING ${label}: within retention the repeat replays the recorded answer and the effect count stays 1`, async () => {
      const { journal, state, api } = mkApi();
      await drain(await post(api, path, body));
      const swept = await sweepRuns(journal as never, { olderThanMs: 24 * HOUR } as never);
      expect(swept.purged).toEqual([]);
      const again = await post(api, path, body);
      expect(again.status).toBe(200);
      expect(again.headers.get('X-Gnl-Idempotency-Status')).toBe('replay');
      await drain(again);
      expect(state.effects).toBe(1);
    });
  }
});
