// The preamble every standalone door runs, at its one owner: `doorGate`.
//
// Invariant (D1): "does this request carry an identity, so skip the open-surface checks" has ONE answer,
// `carriesIdentity`, which `makeGate` asks with the principal its provider resolved and a door asks with the principal its
// `identify` resolved for THIS request. An `identify` that answers nothing is no identity: the host rule
// and the cross-site check run. `allowCrossSite: true` lifts the cross-site check only.
//
// Inventory probe k1-identity-skip.ts, before: the door rule was `opts.identify ? skip : openDoorGuard`
// — `identify: () => undefined` refused nothing (rebound refused=false, cross-site refused=false) while
// the REST gate with a `{read,write}` pair (no identity either) refused both.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { doorGate, carriesIdentity, makeGate, normalizeAuth, roleAuth, AUTH_ERROR_STATUS, OpenAccessNotChosenError, type Principal } from '../src/index.js';

const rebound = () => new Request('http://evil.example:4747/agents/a/chat', { method: 'POST', headers: { host: 'evil.example:4747', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }, body: '{}' });
const crossSite = (origin = 'https://evil.example') => new Request('http://localhost:4747/agents/a/chat', { method: 'POST', headers: { host: 'localhost:4747', origin, 'sec-fetch-site': 'cross-site', 'content-type': 'text/plain' }, body: 'x' });
const user: Principal = { kind: 'subject', id: 'u1', roles: [] };
const refusedCode = (a: Awaited<ReturnType<ReturnType<typeof doorGate>>>) => ('refused' in a ? a.refused.body.code : undefined);

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { delete process.env.GNL_ALLOWED_HOSTS; vi.restoreAllMocks(); });

describe('one owner for "this request carries an identity"', () => {
  it('k1-identity-skip, ported: identify: () => undefined refuses what the REST gate with a {read,write} pair refuses', async () => {
    const pair = normalizeAuth({ read: () => true, write: () => true })!;
    const g = makeGate(pair);
    const door = doorGate({ door: 'createChatRoute', allowOpenAccess: true, identify: () => undefined });
    expect(await g.allow(rebound(), 'write')).toBe(false);
    expect(await g.allow(crossSite(), 'write')).toBe(false);
    expect(refusedCode(await door(rebound()))).toBe('host_not_allowed');
    expect(refusedCode(await door(crossSite()))).toBe('cross_site_refused');
  });

  it('carriesIdentity: a resolved principal the engine names — nothing else (the provider is not asked)', () => {
    expect(carriesIdentity({})).toBe(false);
    expect(carriesIdentity({ principal: undefined })).toBe(false);
    expect(carriesIdentity({ principal: null })).toBe(false);
    expect(carriesIdentity({ principal: user })).toBe(true);
    // A configuration is no identity: the provider argument is gone, so it cannot answer for a request.
    expect(carriesIdentity({ provider: roleAuth({ admin: { token: 't'.repeat(32) } })! } as never)).toBe(false);
  });

  it('a request that resolved to a principal skips both checks; the same door refuses the anonymous one', async () => {
    const door = doorGate({ door: 'createAguiRoute', allowOpenAccess: true, identify: (req) => (req.headers.get('authorization') === 'Bearer ok' ? user : undefined) });
    const withToken = (r: Request) => { const h = new Headers(r.headers); h.set('authorization', 'Bearer ok'); return new Request(r.url, { method: 'POST', headers: h, body: 'x' }); };
    expect('refused' in (await door(withToken(rebound())))).toBe(false);
    expect('refused' in (await door(withToken(crossSite())))).toBe(false);
    expect(refusedCode(await door(rebound()))).toBe('host_not_allowed');
    expect(refusedCode(await door(crossSite()))).toBe('cross_site_refused');
  });

  it('the refusal status comes from AUTH_ERROR_STATUS, and the cross-site way through names allowCrossSite and the door', async () => {
    const door = doorGate({ door: 'createMcpServer', allowOpenAccess: true });
    const a = await door(crossSite());
    if (!('refused' in a)) throw new Error('expected a refusal');
    expect(a.refused.status).toBe(AUTH_ERROR_STATUS.cross_site_refused);
    expect(a.refused.body.error).toContain('allowCrossSite: true in the createMcpServer options');
    expect(a.refused.body.error).not.toContain('() => undefined');
  });
});

describe('allowCrossSite: true', () => {
  it('lifts the cross-site check and nothing else', async () => {
    const door = doorGate({ door: 'createChatRoute', allowOpenAccess: true, allowCrossSite: true });
    expect('refused' in (await door(crossSite()))).toBe(false);
    expect(refusedCode(await door(rebound()))).toBe('host_not_allowed');
  });
  it('with allowedHosts the widget answers its real name too', async () => {
    const door = doorGate({ door: 'createChatRoute', allowOpenAccess: true, allowCrossSite: true, allowedHosts: ['evil.example'] });
    expect('refused' in (await door(rebound()))).toBe(false);
  });
});

describe('a door with nothing that says who the caller is refuses to start, in every environment', () => {
  const envs: (string | undefined)[] = [undefined, '', 'production', 'Production', 'prod', 'staging', 'development'];
  const build = (env: string | undefined, opts: Record<string, unknown>) => {
    if (env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = env;
    return () => doorGate({ door: 'createChatRoute', ...opts } as never);
  };
  const saved = process.env.NODE_ENV;
  afterEach(() => { if (saved === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved; });

  it('names both exits and the REST mount, never identify: () => undefined; the message does not depend on NODE_ENV', () => {
    const messages = new Set<string>();
    for (const env of envs) {
      let error: unknown;
      try { build(env, { restMount: 'createRestApi(config, { auth, surfaces: [chatSurface()] })' })(); } catch (e) { error = e; }
      expect(error, `NODE_ENV=${env}`).toBeInstanceOf(OpenAccessNotChosenError);
      messages.add((error as Error).message);
    }
    expect(messages.size).toBe(1);
    const message = [...messages][0]!;
    expect(message).toContain('createRestApi(config, { auth, surfaces: [chatSurface()] })');
    expect(message).toContain('allowOpenAccess: true');
    expect(message).toContain('`identify`');
    expect(message).not.toContain('() => undefined');
  });

  it('an identify that may answer nothing starts (the request is then refused, not the door)', () => {
    for (const env of envs) expect(build(env, { identify: () => undefined })).not.toThrow();
  });

  it('allowOpenAccess: true starts it and warns once at startup; only the literal true counts', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(build('staging', { allowOpenAccess: true })).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    for (const bad of [false, 'true', 1]) expect(build('staging', { allowOpenAccess: bad })).toThrow(OpenAccessNotChosenError);
  });

  it('processBoundary (MCP): builds with nothing; refuses only a message that arrived in an HTTP request', async () => {
    const door = doorGate({ door: 'createMcpServer', processBoundary: true });
    const req = new Request('http://localhost:4747/mcp', { method: 'POST', headers: { host: 'localhost:4747' } });
    expect('refused' in (await door(req))).toBe(false);
    await expect(door(req, { http: true })).rejects.toBeInstanceOf(OpenAccessNotChosenError);
  });
});

describe('a provider is present but the request carries no identity', () => {
  const anonymous = () => new Request('http://localhost:4747/agents/a/chat', { method: 'POST', headers: { host: 'localhost:4747' } });
  it('is refused 401 unless the door chose open access', async () => {
    const closed = doorGate({ door: 'createChatRoute', protectionsBanner: false, identify: () => undefined });
    const a = await closed(anonymous());
    if (!('refused' in a)) throw new Error('expected a refusal');
    expect(a.refused.status).toBe(401);
    expect(a.refused.body.error).toContain('allowOpenAccess');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const open = doorGate({ door: 'createChatRoute', protectionsBanner: false, allowOpenAccess: true, identify: () => undefined });
    expect('refused' in (await open(anonymous()))).toBe(false);
  });
});
