// K-8 — every door starts closed: a gate with no provider refuses to be built in EVERY environment (not only under
// the string `production`); `allowOpenAccess: true` is the one named choice, and it says so once at startup.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { Hono } from 'hono';
import { makeGate, roleAuth, OpenAccessNotChosenError, type AuthProvider } from '../src/index.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('makeGate (starts closed)', () => {
  it.each(['production', 'Production', 'prod', 'staging', 'development', 'test', ''])('NODE_ENV=%j + no provider → OpenAccessNotChosenError at setup', (env) => {
    vi.stubEnv('NODE_ENV', env);
    expect(() => makeGate()).toThrowError(OpenAccessNotChosenError);
    expect(() => makeGate()).toThrowError(/allowOpenAccess: true/);
    expect(() => makeGate()).toThrowError(/`auth`/);
  });

  it('an unset NODE_ENV does not open it either', () => {
    delete process.env.NODE_ENV;
    expect(() => makeGate()).toThrowError(OpenAccessNotChosenError);
  });

  it('only the literal true is an opt-in', () => {
    for (const bad of [false, undefined, 'true', 1]) expect(() => makeGate(undefined, { allowOpenAccess: bad as never })).toThrowError(OpenAccessNotChosenError);
  });

  it.each(['production', 'staging', undefined])('NODE_ENV=%s + allowOpenAccess: true → gate is set up, endpoints are deliberately open', async (env) => {
    if (env === undefined) delete process.env.NODE_ENV; else vi.stubEnv('NODE_ENV', env);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { allow, deny } = makeGate(undefined, { allowOpenAccess: true });
    const app = new Hono();
    app.get('/read', async (c) => ((await allow(c.req.raw, 'read')) ? c.json({ ok: true }) : deny(c.req.raw, 'read')));
    expect((await app.request('/read')).status).toBe(200);
  });

  it('allowOpenAccess: true says so ONCE, when the gate is built — not on a request', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { allow, deny } = makeGate(undefined, { allowOpenAccess: true });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/open access/i);
    const app = new Hono();
    app.get('/read', async (c) => ((await allow(c.req.raw, 'read')) ? c.json({ ok: true }) : deny(c.req.raw, 'read')));
    await app.request('/read');
    await app.request('/read');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('a provider present: no warning, and the same answers in every NODE_ENV', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const env of ['production', 'staging', '']) {
      vi.stubEnv('NODE_ENV', env);
      const { allow, deny } = makeGate(roleAuth({ admin: { token: 'adm' } }));
      const app = new Hono();
      app.get('/read', async (c) => ((await allow(c.req.raw, 'read')) ? c.json({ ok: true }) : deny(c.req.raw, 'read')));
      expect((await app.request('/read')).status).toBe(401);
      expect((await app.request('/read', { headers: { authorization: 'Bearer adm' } })).status).toBe(200);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('a provider that names identities but let a request with no identity through: 401 unless the gate chose open access', async () => {
    const lenient: AuthProvider = { authenticate: () => null, authorize: () => ({ allow: true }) };
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const closed = makeGate(lenient);
    const open = makeGate(lenient, { allowOpenAccess: true });
    const refused = new Request('http://localhost/x');
    expect(await closed.allow(refused, 'read')).toBe(false);
    expect(closed.deny(refused, 'read').status).toBe(401);
    expect(await open.allow(new Request('http://localhost/x'), 'read')).toBe(true);
  });
});

// An RBAC-style provider that honours ctx.permission (like @gnldev/auth-ee): the exact permission is matched
// against a fixed grant set with wildcard support. capabilities().rbac = true (fine-grained mode).
function rbacFake(grants: string[]): AuthProvider {
  const match = (g: string, req: string): boolean => {
    if (g === '*' || g === req) return true;
    const [gr, ga] = g.split(':');
    const [rr, ra] = req.split(':');
    return (gr === '*' || gr === rr) && (ga === '*' || ga === ra);
  };
  return {
    authenticate: () => ({ kind: 'operator', id: 'rbac-fake', roles: ['x'], permissions: grants }),
    authorize: (_p, _c, ctx) => {
      const required = ctx.permission ?? `${ctx.resource ?? 'x'}:${ctx.action}`;
      return grants.some((g) => match(g, required)) ? { allow: true } : { allow: false, status: 403, reason: `denied: ${required}` };
    },
    capabilities: () => ({ rbac: true }),
  };
}

describe('gate.allowP (fine-grained enforcement)', () => {
  const H = (t: string) => ({ authorization: `Bearer ${t}` });

  it('auth OFF (no provider) → allowP always true', async () => {
    const { allowP, deny } = makeGate(undefined, { allowOpenAccess: true });
    const app = new Hono();
    app.post('/x', async (c) => ((await allowP(c.req.raw, 'users:write')) ? c.json({ ok: true }) : deny(c.req.raw, 'write')));
    expect((await app.request('/x', { method: 'POST' })).status).toBe(200);
  });

  it('EE/RBAC mode: the EXACT permission is matched against the principal grants (member-like)', async () => {
    // member-like grants: can run agents + read, cannot manage.
    const { allowP, deny } = makeGate(rbacFake(['*:read', 'agents:run']));
    const app = new Hono();
    app.post('/run', async (c) => ((await allowP(c.req.raw, 'agents:run')) ? c.json({ ok: true }) : deny(c.req.raw, 'write')));
    app.post('/users', async (c) => ((await allowP(c.req.raw, 'users:write')) ? c.json({ ok: true }) : deny(c.req.raw, 'write')));
    app.get('/read', async (c) => ((await allowP(c.req.raw, '*:read')) ? c.json({ ok: true }) : deny(c.req.raw, 'read')));

    expect((await app.request('/run', { method: 'POST' })).status).toBe(200); // agents:run granted
    expect((await app.request('/users', { method: 'POST' })).status).toBe(403); // users:write NOT granted
    expect((await app.request('/read')).status).toBe(200); // *:read granted
  });

  it('EE/RBAC mode: full grant (*) allows everything', async () => {
    const { allowP, deny } = makeGate(rbacFake(['*']));
    const app = new Hono();
    app.post('/users', async (c) => ((await allowP(c.req.raw, 'users:write')) ? c.json({ ok: true }) : deny(c.req.raw, 'write')));
    expect((await app.request('/users', { method: 'POST' })).status).toBe(200);
  });

  it('FREE mode: allowP reduces to read/write (agents:run → write → admin only, viewer denied)', async () => {
    const provider = roleAuth({ admin: { token: 'adm' }, viewer: { token: 'viw' } })!;
    const { allowP, deny } = makeGate(provider);
    const app = new Hono();
    app.post('/run', async (c) => ((await allowP(c.req.raw, 'agents:run')) ? c.json({ ok: true }) : deny(c.req.raw, 'write')));
    app.get('/read', async (c) => ((await allowP(c.req.raw, '*:read')) ? c.json({ ok: true }) : deny(c.req.raw, 'read')));

    // agents:run reduces to 'write' → admin 200, viewer 403
    expect((await app.request('/run', { method: 'POST', headers: H('adm') })).status).toBe(200);
    expect((await app.request('/run', { method: 'POST', headers: H('viw') })).status).toBe(403);
    // *:read reduces to 'read' → viewer 200
    expect((await app.request('/read', { headers: H('viw') })).status).toBe(200);
  });

  it('FREE mode regression: allowP(X:write) ≡ allow(write) and allowP(*:read) ≡ allow(read)', async () => {
    const provider = roleAuth({ admin: { token: 'adm' }, viewer: { token: 'viw' } })!;
    const { allow, allowP, deny } = makeGate(provider);
    const app = new Hono();
    app.post('/coarse', async (c) => ((await allow(c.req.raw, 'write')) ? c.json({ ok: true }) : deny(c.req.raw, 'write')));
    app.post('/fine', async (c) => ((await allowP(c.req.raw, 'budget:write')) ? c.json({ ok: true }) : deny(c.req.raw, 'write')));
    for (const t of ['adm', 'viw']) {
      const coarse = (await app.request('/coarse', { method: 'POST', headers: H(t) })).status;
      const fine = (await app.request('/fine', { method: 'POST', headers: H(t) })).status;
      expect(fine).toBe(coarse); // identical decision in the free tier → no regression
    }
  });
});
