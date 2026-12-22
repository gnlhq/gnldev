// K-7a, ruling X4 through REST: a request that would give birth to a run on a store whose run-tombstones step is due is
// answered with the typed refusal's code in the body and its pinned status (503), not a plain-text 400/500.
//
// PROPOSED SURFACE: code `upgrade_required`, HTTP 503 (see k7a-the-due-refusal-is-typed.test.ts in @gnldev/durable for the
// reasoning and for what the `run-status` refusal answers today).
import { describe, it, expect, afterEach, vi } from 'vitest';
import { toJournal } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { createRestApi } from '../src/index.js';
import { call } from './call.js';
import { newDueStore, seedRuns, type DueStore } from '../../durable/test/k7a/due-store.js';

vi.spyOn(console, 'warn').mockImplementation(() => {});
let store: DueStore | undefined;
afterEach(async () => { await store?.drop(); store = undefined; });

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const mkStream = (arr: any[]) => new ReadableStream({ start(c) { for (const p of arr) c.enqueue(p); c.close(); } });
const model: any = {
  specificationVersion: 'v2', provider: 'mock', modelId: 'm', supportedUrls: {},
  doGenerate: async () => ({ content: [{ type: 'text', text: 'ok' }], finishReason: 'stop', usage, warnings: [] }),
  doStream: async () => ({ stream: mkStream([{ type: 'stream-start', warnings: [] }, { type: 'text-start', id: '1' }, { type: 'text-delta', id: '1', delta: 'ok' }, { type: 'text-end', id: '1' }, { type: 'finish', finishReason: 'stop', usage }]) }),
};

describe('REST on a store whose run-tombstones step is due', () => {
  for (const path of ['/agents/a/run', '/agents/a/stream']) {
    it(`POST ${path} answers 503 with code upgrade_required`, async () => {
      store = await newDueStore('sqlite');
      // The 0.18 world as 0.18 left it, NOT upgraded (the store's marker row is gone; a store of an earlier format is refused as a whole).
      await seedRuns(store, { live: ['rest-live'], swept: ['rest-swept'] }, { upgrade: false });
      const storage: any = new SqliteStorage(store.url);
      try {
        const api = createRestApi({ journal: toJournal(storage.runs), agents: { a: { model } } } as never, { allowOpenAccess: true });
        const res = await call(api, path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId: 'rest-fresh', prompt: 'x' }) });
        const text = await res.text();
        expect(res.status, `status (body: ${text.slice(0, 140)})`).toBe(503);
        expect(JSON.parse(text).code).toBe('upgrade_required');
        expect(JSON.parse(text).error ?? '').toMatch(/gnl upgrade/);
      } finally { await storage.close(); }
    });
  }
});
