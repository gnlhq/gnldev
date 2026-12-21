// `createGnl({ limits })` is the engine's own option: the default limits of every run the instance begins.
// Through this door a request may only TIGHTEN a limit, and the engine's config-level limits count as the
// server's bound — otherwise a request's looser value would win over them field by field (the embedded rule).
import { describe, it, expect } from 'vitest';
import { InMemoryJournal } from '@gnldev/durable';
import { createRestApi } from '../src/index.js';
import { call } from './call.js';

const model = (): any => ({
  specificationVersion: 'v2', provider: 'mock', modelId: 'm', supportedUrls: {},
  doGenerate: async () => ({ content: [{ type: 'text', text: 'ok' }], finishReason: 'stop', usage: { inputTokens: 8, outputTokens: 7, totalTokens: 15 }, warnings: [] }),
});
const run = (api: any, runId: string, limits?: object) =>
  call(api, '/agents/a/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId, prompt: 'hi', ...(limits ? { limits } : {}) }) });

describe('the engine config\'s limits through REST', () => {
  it('apply to a request that names none', async () => {
    const api = createRestApi({ journal: new InMemoryJournal(), agents: { a: { model: model() } }, limits: { maxTokens: 10 } } as any, { allowOpenAccess: true } as any);
    const res = await run(api, 'none');
    expect(res.status).toBe(422);
    expect((await res.json()).detail).toMatchObject({ kind: 'maxTokens', limit: 10 });
  });

  it('a request cannot loosen them', async () => {
    const api = createRestApi({ journal: new InMemoryJournal(), agents: { a: { model: model() } }, limits: { maxTokens: 10 } } as any, { allowOpenAccess: true } as any);
    const res = await run(api, 'loosen', { maxTokens: 1_000_000 });
    expect(res.status).toBe(422);
    expect((await res.json()).detail).toMatchObject({ kind: 'maxTokens', limit: 10 });
  });

  it('the door\'s own limits win over them field by field; a request still only tightens', async () => {
    const api = createRestApi({ journal: new InMemoryJournal(), agents: { a: { model: model() } }, limits: { maxTokens: 10 } } as any, { allowOpenAccess: true, limits: { maxTokens: 100 } } as any);
    expect((await run(api, 'door')).status).toBe(200);
    const tightened = await run(api, 'tight', { maxTokens: 5 });
    expect(tightened.status).toBe(422);
    expect((await tightened.json()).detail).toMatchObject({ kind: 'maxTokens', limit: 5 });
  });
});
