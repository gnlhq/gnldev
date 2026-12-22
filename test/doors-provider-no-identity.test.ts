// REST and Studio with a provider, and a request that arrives with NO identity: rejected on every route.
//
// The earlier acceptance file (doors-start-closed.test.ts) used a provider whose own `authorize` refuses a request with no
// identity, so the GATE's own rule — "the provider named nobody, so the request is answered 401 unless the door chose
// open access" — never had to fire: removing it left those tests green. This file uses a provider that, like a real one
// serving signed-out visitors, ALLOWS the anonymous request in `authorize` and names nobody in `authenticate`. Only the
// gate's rule can then refuse it. (A strict provider, `roleAuth`, is run beside it as the sibling.)
//
// Routes are not hand-listed: every route a handler reports in `routeTable` (REST, REST with the chat and AG-UI
// surfaces, `createStudioApp`, `createStudioApi`) is requested, and the set of routes that answer something other than
// 401/403 must be exactly the routes that are public by design (health, the static Studio shell, capabilities, the
// OpenAPI/Swagger pages). A new public route is a deliberate edit of that list.
//
// "Served" with the opt-in is read on a route an anonymous caller may use (a workflow catalogue on REST, `/api/agents` and
// `/agents` on Studio): the REST routes that run or list runs still refuse a caller who names nobody (403), as before.
//
// PROPOSED SURFACE: none beyond the decision — `allowOpenAccess: true` next to `auth` serves a request that carries no
// identity, still under the host rule and the cross-site check.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { InMemoryJournal, createGnl } from '../packages/durable/dist/index.js';
import { roleAuth } from '../packages/auth/src/index.js';
import { createRestApi } from '../packages/server/src/index.js';
import { createStudioApp, createStudioApi, createStudioRunner } from '../packages/studio/src/index.js';
import { chatSurface } from '../packages/chat-adapter/src/index.js';
import { aguiSurface } from '../packages/agui/src/index.js';

const NODE_ENVS: (string | undefined)[] = [undefined, 'production', 'Production', 'prod', 'staging', 'development'];
const label = (v: string | undefined) => (v === undefined ? '(unset)' : v);
const setEnv = (v: string | undefined) => { if (v === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = v; };
const savedEnv = process.env.NODE_ENV;
afterEach(() => { setEnv(savedEnv); vi.restoreAllMocks(); });

const TOKEN = 'adm-secret';
const strict = (): any => roleAuth({ admin: { token: TOKEN } })!;
/** A provider that names nobody for a request with no credential and still says "allowed" — only the gate can refuse it. */
const permissive = (): any => {
  const base = strict();
  return { authenticate: (r: Request) => base.authenticate(r), authorize: () => ({ allow: true }) };
};
const PROVIDERS: Record<string, () => any> = { 'strict provider (roleAuth)': strict, 'provider that allows anonymous in authorize': permissive };

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
function mk() {
  const calls = { n: 0 };
  const model: any = {
    specificationVersion: 'v2', provider: 'mock', modelId: 'm', supportedUrls: {},
    doGenerate: async () => { calls.n++; return { content: [{ type: 'text', text: 'ok' }], finishReason: 'stop', usage, warnings: [] }; },
    doStream: async () => { calls.n++; return { stream: new ReadableStream({ start(c) { c.enqueue({ type: 'stream-start', warnings: [] }); c.enqueue({ type: 'finish', finishReason: 'stop', usage }); c.close(); } }) }; },
  };
  const config = (): any => ({ journal: new InMemoryJournal(), agents: { echo: { model } } });
  return { calls, config };
}

interface Door { name: string; open: string; write: string; build: (opts: Record<string, unknown>, m: ReturnType<typeof mk>) => any; key: string[]; publicRoutes: string[] }
const quietBuild = (fn: () => any) => { for (const m of ['warn', 'error', 'log'] as const) vi.spyOn(console, m).mockImplementation(() => {}); try { return fn(); } finally { vi.restoreAllMocks(); } };
const DOORS: Door[] = [
  { name: 'createRestApi', open: 'GET /workflows', write: 'POST /agents/:name/run', build: (o, m) => createRestApi(m.config(), o as never), key: ['GET /agents', 'GET /runs', 'GET /usage', 'POST /agents/:name/run'], publicRoutes: ['GET /health', 'GET /ready'] },
  { name: 'createRestApi + chat and AG-UI surfaces', open: 'GET /workflows', write: 'POST /agents/:name/run', build: (o, m) => createRestApi(m.config(), { ...o, surfaces: [chatSurface(), aguiSurface()] } as never), key: ['GET /agents', 'GET /runs', 'POST /agents/:name/run'], publicRoutes: ['GET /health', 'GET /ready'] },
  { name: 'createStudioApp', open: 'GET /api/agents', write: 'POST /api/retention/sweep', build: (o, m) => { const c = m.config(); return createStudioApp({ reader: c.journal, gnl: createStudioRunner(createGnl(c), c), ...o } as never); }, key: ['GET /api/runs', 'GET /api/agents'], publicRoutes: ['GET /', 'GET /api/capabilities', 'GET /assets/*', 'GET /openapi.json', 'GET /swagger', 'GET /THIRD-PARTY-NOTICES.txt'] },
  { name: 'createStudioApi', open: 'GET /agents', write: 'POST /retention/sweep', build: (o) => createStudioApi({ reader: new InMemoryJournal(), ...o } as never), key: ['GET /runs', 'GET /agents'], publicRoutes: ['GET /capabilities'] },
];

const concrete = (path: string) => path.replace(/:\w+/g, 'x').replace(/\*/g, 'x');
const send = async (h: any, route: { method: string; path: string }, headers: Record<string, string> = {}, host = 'localhost') => {
  const body = route.method === 'GET' || route.method === 'HEAD' ? undefined : '{}';
  // A route that answers with a stream the caller never asked for must not hang the suite: no answer within 2s is status 599.
  const timeout = new Promise<Response>((r) => setTimeout(() => r(new Response('no answer', { status: 599 })), 2000));
  const res = await Promise.race([timeout, h(new Request(`http://${host}${concrete(route.path)}`, { method: route.method, headers: { 'content-type': 'application/json', host, ...headers }, body }))]);
  if (res.status !== 599) await Promise.race([res.text().catch(() => {}), new Promise((r) => setTimeout(r, 500))]);
  return res.status;
};
const routesOf = (h: any): { method: string; path: string }[] => (h.routeTable as { method: string; path: string }[]).filter((r) => r.method !== 'ALL');
const id = (r: { method: string; path: string }) => `${r.method} ${r.path}`;

const CREDENTIALS: [string, Record<string, string>][] = [['no credentials at all', {}], ['a credential the provider does not recognise', { authorization: 'Bearer not-the-token' }]];

describe.each(DOORS)('$name: a provider is configured and a request carries no identity', (door) => {
  const rows = Object.keys(PROVIDERS).flatMap((p) => CREDENTIALS.flatMap(([c, h]) => NODE_ENVS.map((e) => [p, c, h, label(e), e] as const)));

  it.each(rows)('%s · %s · NODE_ENV=%s · every route but the public ones answers 401/403', async (p, _c, headers, _l, env) => {
    setEnv(env);
    const m = mk();
    const h = quietBuild(() => door.build({ auth: PROVIDERS[p]!() }, m));
    const answered: string[] = [];
    for (const r of routesOf(h)) {
      const status = await send(h, r, headers);
      if (![401, 403].includes(status)) answered.push(`${id(r)} -> ${status}`);
    }
    expect(answered.sort(), 'routes that served a request with no identity (anything listed here that is not public by design is a hole)').toEqual(door.publicRoutes.map((x) => `${x} -> ${x === 'GET /assets/*' ? 404 : 200}`).sort());
    expect(m.calls.n, 'a model call was made for a request with no identity').toBe(0);
  });

  it.each(NODE_ENVS.map((e) => [label(e), e] as const))('NODE_ENV=%s · the named routes (run an agent, read and list runs, usage, Studio /api) are each refused', async (_l, env) => {
    setEnv(env);
    const m = mk();
    const h = quietBuild(() => door.build({ auth: permissive() }, m));
    const table = routesOf(h);
    for (const k of door.key) {
      const route = table.find((r) => id(r) === k);
      expect(route, `${door.name} has no route ${k}`).toBeDefined();
      expect([401, 403], `${k} served a request with no identity`).toContain(await send(h, route!));
    }
  });

  it.each(NODE_ENVS.map((e) => [label(e), e] as const))('NODE_ENV=%s · a request carrying the token is served (sibling, green today)', async (_l, env) => {
    setEnv(env);
    const m = mk();
    const h = quietBuild(() => door.build({ auth: permissive() }, m));
    const route = routesOf(h).find((r) => id(r) === door.key.find((k) => k.startsWith('GET'))!)!;
    expect(await send(h, route, { authorization: `Bearer ${TOKEN}` })).toBe(200);
  });

  describe('allowOpenAccess: true beside the provider', () => {
    it.each(NODE_ENVS.map((e) => [label(e), e] as const))('NODE_ENV=%s · a request with no identity is served from localhost, refused for a rebound name and for a cross-site write', async (_l, env) => {
      setEnv(env);
      const m = mk();
      const h = quietBuild(() => door.build({ auth: permissive(), allowOpenAccess: true }, m));
      const route = routesOf(h).find((r) => id(r) === door.open)!;
      expect(route, `${door.name} has no route ${door.open}`).toBeDefined();
      expect(await send(h, route), 'localhost, no identity').toBe(200);
      expect(await send(h, route, {}, 'evil.example'), 'a rebound name is still refused by the host rule').toBe(403);
      const write = routesOf(h).find((r) => id(r) === door.write)!;
      expect(write, `${door.name} has no route ${door.write}`).toBeDefined();
      expect(await send(h, write, { 'sec-fetch-site': 'cross-site' }), 'a cross-site state change is still refused').toBe(403);
      expect(await send(h, write, { 'sec-fetch-site': 'same-origin' }), 'a same-origin write is not refused by the cross-site check').not.toBe(403);
    });
  });
});
