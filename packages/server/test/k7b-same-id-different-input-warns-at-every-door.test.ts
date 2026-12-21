// K-7b at the doors a client uses: REST /run and /stream, chatSurface, aguiSurface, the standalone AG-UI route
// and the A2A server. The same caller-chosen run id with a different input: the recorded answer comes back
// (unchanged — no 409 by default) and ONE explanatory warning names the run. Same input: no warning.
// `strictInput: true` in the REST body still answers 409 run_input_mismatch.
//
// The caller is staff (an admin token): on these doors an end user's id becomes a work key (engine-derived,
// already refused today), so the raw-id case the decision is about is the staff / server-side caller's.
// A2A: a message's `messageId` is the raw id `a2a:<messageId>` for a caller who is not an end user.
//
// Measured on the base (2cf7b992): every door returns the old answer with 200 and says nothing.
// The warning is looked for on every console method, process.emitWarning and stderr/stdout (k7b/warnings.ts);
// B1: console.warn, no header or response field — checked through `w.warned`.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';
import { InMemoryStorage, InMemoryJournal } from '@gnldev/durable';
import { roleAuth } from '@gnldev/auth';
import { createRestApi } from '../src/index.js';
import { chatSurface } from '../../chat-adapter/src/index.js';
import { createAguiRoute, aguiSurface } from '../../agui/src/index.js';
import { createA2AServer } from '../../a2a/src/server.js';
import { createMockModel, finalTextResult, countToolResults, toolCallResult } from '../../durable/test/mock.js';
import { captureWarnings, expectExplanatoryWarning, type Captured } from '../../durable/test/k7b/warnings.js';
import { expectWarningFor } from '../../durable/test/k7b2/warnings.js';
/** B44/B50: the A2A client changes its `messageId`, so the text and its example name that, not a runId. */
const A2A_PLACE = { identity: /messageId|message\s?id/i, field: /messageId/, content: /input/i };

let w: Captured;
beforeEach(() => { w = captureWarnings(); });
afterEach(() => { w.restore(); });

const STAFF = 'Bearer STAFF';
const auth = () => roleAuth({ admin: { token: 'STAFF', orgId: 'acme' } })!;
const PROMPT_A = 'K7B-DOOR-PROMPT-A-3310 book a table';
const PROMPT_B = 'K7B-DOOR-PROMPT-B-3310 cancel everything';
type Handler = (r: Request) => Promise<Response>;
const post = async (h: Handler, path: string, body: unknown) => {
  const res = await h(new Request(`http://localhost${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: STAFF }, body: JSON.stringify(body) }));
  return { status: res.status, text: await res.text() };
};

function agents(state: { calls: number; booked: number }, confirm = false) {
  const model = createMockModel(async ({ prompt }: any) => {
    state.calls++;
    if (confirm && countToolResults(prompt) === 0) return toolCallResult('book', 'c-1', { slot: 9 });
    return finalTextResult(`ANSWER#${state.calls}`);
  });
  return { a: { model, tools: confirm ? { book: { description: 'book', inputSchema: z.object({ slot: z.number() }), confirm: true, execute: async () => { state.booked++; return { ok: true }; } } } : {} } };
}

interface Door { name: string; runIdOf(id: string): string; make(state: { calls: number; booked: number }): (id: string, prompt: string, extra?: Record<string, unknown>) => Promise<{ status: number; text: string }> }
const rest = (path: '/run' | '/stream' | '/chat' | '/agui', surfaces: unknown[] = []): Door['make'] => (state) => {
  const api = createRestApi({ storage: new InMemoryStorage(), memory: false, agents: agents(state) } as never, { auth: auth(), org: {}, protectionsBanner: false, surfaces } as never) as unknown as Handler;
  return (id, prompt, extra = {}) => post(api, `/agents/a${path}`, path === '/chat'
    ? { id: `conv-${id}`, runId: id, messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: prompt }] }], ...extra }
    : { runId: id, prompt, ...extra });
};
const DOORS: Door[] = [
  { name: 'REST POST /agents/:name/run', runIdOf: (id) => id, make: rest('/run') },
  { name: 'REST POST /agents/:name/stream', runIdOf: (id) => id, make: rest('/stream') },
  { name: 'chatSurface POST /agents/:name/chat (body runId)', runIdOf: (id) => id, make: rest('/chat', [chatSurface()]) },
  { name: 'aguiSurface POST /agents/:name/agui', runIdOf: (id) => id, make: rest('/agui', [aguiSurface()]) },
  {
    name: 'standalone AG-UI route (createAguiRoute)', runIdOf: (id) => id,
    make: (state) => {
      const a = auth();
      const route = createAguiRoute({ journal: new InMemoryJournal(), memory: false, agents: agents(state) } as never, {
        identify: (req: Request) => a.authenticate(req) ?? undefined, authorize: (p: any, req: any, ctx: any) => a.authorize(p, req, ctx), protectionsBanner: false,
      } as never) as unknown as Handler;
      return (id, prompt) => post(route, '/agents/a/run', { runId: id, prompt });
    },
  },
  {
    name: 'A2A server message/send (staff: raw id a2a:<messageId>)', runIdOf: (id) => `a2a:${id}`,
    make: (state) => {
      const a = auth();
      const serve = createA2AServer({ journal: new InMemoryJournal(), memory: false, agents: agents(state) } as never, {
        identify: (req: Request) => a.authenticate(req) ?? undefined, authorize: (p: any, req: any, ctx: any) => a.authorize(p, req, ctx), protectionsBanner: false,
      } as never) as unknown as Handler;
      return (id, prompt) => post(serve, '/agents/a', { jsonrpc: '2.0', id: 1, method: 'message/send', params: { message: { kind: 'message', role: 'user', messageId: id, parts: [{ kind: 'text', text: prompt }] } } });
    },
  },
];

const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

describe('K-7b at the doors: same run id, different input', () => {
  for (const door of DOORS) {
    it(`${door.name}: the recorded answer (200, no new model call) and ONE explanatory warning`, async () => {
      const state = { calls: 0, booked: 0 }; const go = door.make(state); const id = `k7b-door-${unique()}`;
      const first = await go(id, PROMPT_A);
      expect(first.status, first.text.slice(0, 300)).toBe(200);
      expect(first.text).toContain('ANSWER#1');
      const again = await go(id, PROMPT_B);
      expect(again.status, `UNCHANGED DEFAULT: no refusal (${again.text.slice(0, 200)})`).toBe(200);
      expect(again.text, 'UNCHANGED DEFAULT: the recorded answer').toContain('ANSWER#1');
      expect(state.calls, 'UNCHANGED DEFAULT: the new input is not run').toBe(1);
      const said = w.about(door.runIdOf(id));
      expect(said.length, `the mismatch was not warned about at ${door.name} (seen: ${JSON.stringify(w.all.slice(-5)).slice(0, 400)})`).toBe(1);
      if (door.name.startsWith('A2A')) {
        expectWarningFor(A2A_PLACE, said[0]!, door.runIdOf(id), [PROMPT_A, PROMPT_B], w.warned);
        expect(said[0], 'B44/B50: an A2A client never sent a runId').not.toMatch(/runId\s*[:=]\s*['"`]/);
      } else {
        expectExplanatoryWarning(said[0]!, door.runIdOf(id), [PROMPT_A, PROMPT_B], w.warned);
      }
    });

    it(`${door.name} SIBLING: the same input again — the recorded answer, no warning`, async () => {
      const state = { calls: 0, booked: 0 }; const go = door.make(state); const id = `k7b-door-same-${unique()}`;
      await go(id, PROMPT_A);
      const again = await go(id, PROMPT_A);
      expect(again.status).toBe(200);
      expect(again.text).toContain('ANSWER#1');
      expect(state.calls).toBe(1);
      expect(w.k7b()).toEqual([]);
    });
  }

  for (const path of ['/run', '/stream'] as const) {
    it(`UNCHANGED: REST ${path} with strictInput: true in the body still answers 409 run_input_mismatch`, async () => {
      const state = { calls: 0, booked: 0 }; const go = rest(path)(state); const id = `k7b-door-strict-${unique()}`;
      await go(id, PROMPT_A, { strictInput: true });
      const again = await go(id, PROMPT_B, { strictInput: true });
      expect(again.status, again.text.slice(0, 200)).toBe(409);
      expect(again.text).toMatch(/run_input_mismatch/);
      expect(state.calls).toBe(1);
    });
  }

  it('ESCAPE at chatSurface: the approval round (the conversation grew, the answer names the recorded call) — no warning', async () => {
    const state = { calls: 0, booked: 0 };
    const api = createRestApi({ storage: new InMemoryStorage(), memory: false, agents: agents(state, true) } as never, { auth: auth(), org: {}, protectionsBanner: false, surfaces: [chatSurface()] } as never) as unknown as Handler;
    const id = `k7b-chat-approve-${unique()}`;
    const m1 = { id: 'm1', role: 'user', parts: [{ type: 'text', text: PROMPT_A }] };
    const first = await post(api, '/agents/a/chat', { id: `conv-${id}`, runId: id, messages: [m1] });
    const asked = /"toolCallId":\s*"([^"]+)"/.exec(first.text)?.[1];
    expect(asked, `precondition: the question is asked (${first.text.slice(0, 300)})`).toBeTruthy();
    const grown = [m1, { id: 'm2', role: 'assistant', parts: [{ type: 'text', text: 'May I book slot 9?' }] }];
    const second = await post(api, '/agents/a/chat', { id: `conv-${id}`, runId: id, messages: grown, approvals: { [asked!]: true } });
    expect(second.status, second.text.slice(0, 300)).toBe(200);
    expect(state.booked).toBe(1);
    expect(w.k7b(), 'an approval round strictInput accepts is not warned about').toEqual([]);
  });
});
