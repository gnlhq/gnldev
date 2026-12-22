// Opt-in auth: createRestApi(config, { auth }) → GET=read, POST=write. roleAuth (viewer/admin).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { InMemoryJournal } from '@gnldev/durable';
import { roleAuth, OpenAccessNotChosenError } from '@gnldev/auth';
import { createRestApi } from '../src/index.js';
import { call } from './call.js';

function mkModel(): any {
  return {
    specificationVersion: 'v2',
    provider: 'mock',
    modelId: 'm',
    supportedUrls: {},
    doGenerate: async () => ({ content: [{ type: 'text', text: 'ok' }], finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, warnings: [] }),
  };
}

const cfg = () => ({ journal: new InMemoryJournal(), agents: { pay: { model: mkModel() } } });

describe('@gnldev/server opt-in auth', () => {
  it('if auth is not given, all endpoints are open (regression)', async () => {
    const api = createRestApi(cfg(), { allowOpenAccess: true });
    expect((await call(api, '/agents')).status).toBe(200);
    expect((await call(api, '/openapi.json')).status).toBe(200);
  });

  it('roleAuth: viewer reads, admin writes', async () => {
    const api = createRestApi(cfg(), { auth: roleAuth({ admin: { token: 'adm' }, viewer: { token: 'viw' } }) });

    // read (GET)
    expect((await call(api, '/agents')).status).toBe(401); // no header
    expect((await call(api, '/agents', { headers: { authorization: 'Bearer viw' } })).status).toBe(200);
    expect((await call(api, '/agents', { headers: { authorization: 'Bearer adm' } })).status).toBe(200);
    expect((await call(api, '/openapi.json')).status).toBe(401);

    // write (POST)
    const post = (auth?: string) => call(api, '/agents/pay/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
      body: JSON.stringify({ runId: 'r1', prompt: 'hi' }),
    });
    expect((await post()).status).toBe(401); // no header, write → 401 (unauthenticated)
    expect((await post('Bearer viw')).status).toBe(403); // viewer can't write
    // admin → auth PASSES (result may be 200/400 but NOT 401/403)
    expect([401, 403]).not.toContain((await post('Bearer adm')).status);
  });

  // K-8: no provider and no `allowOpenAccess: true` refuses to start in EVERY environment, not only under `production`.
  describe('doors start closed', () => {
    afterEach(() => vi.unstubAllEnvs());

    it.each(['production', 'Production', 'staging', 'development', ''])('NODE_ENV=%j + no auth → setup error naming both ways out', (env) => {
      vi.stubEnv('NODE_ENV', env);
      expect(() => createRestApi(cfg())).toThrowError(OpenAccessNotChosenError);
      expect(() => createRestApi(cfg())).toThrowError(/allowOpenAccess: true/);
      expect(() => createRestApi(cfg())).toThrowError(/`auth`/);
    });

    it('production + allowOpenAccess: true → deliberate open access works', async () => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const api = createRestApi(cfg(), { allowOpenAccess: true });
      expect((await call(api, '/agents')).status).toBe(200);
    });
  });
});
