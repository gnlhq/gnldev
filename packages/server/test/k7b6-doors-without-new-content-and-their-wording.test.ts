// K-7b round 6 at the doors.
//
// B36 — a request that brings no new content never warns and, under `strictInput` (preset 'critical'), is never
// refused: REST `POST /agents/:name/resume { runId }` with no approvals (finished and waiting runs), and an
// approval given with the PROVIDER's raw call id (the documented alias) through REST `/resume` and the A2A reply.
// Base (2cf7b992, MEASURED `.impl/t-k7b6-base-server-*.log` in impl-018/t-k7b): default silent; 'critical'
// answers 409 run_input_mismatch on `/resume` without approvals and refuses the alias approvals — those cells are
// red on the base and on the tip until B36.
//
// B41 — where the caller did not choose the id, the text names what that caller CAN change: on A2A the id is
// `a2a:<messageId>` (the client changes the messageId), on the chat route without a body runId it is
// `<conversation>:<message id>` (the client changes the message id). Neither text may tell that caller to pick a
// new `runId` (it never sent one). ASSUMED reading of "names what that caller can change": the text mentions the
// message id and its example sets it. B44 (decided): A2A names `messageId`; the chat route names the message's id and
// never suggests the conversation id (changing it starts a new conversation).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';
import { InMemoryStorage, InMemoryJournal } from '@gnldev/durable';
import { roleAuth } from '@gnldev/auth';
import { createRestApi } from '../src/index.js';
import { chatSurface } from '../../chat-adapter/src/index.js';
import { createA2AServer } from '../../a2a/src/server.js';
import { createMockModel, finalTextResult, countToolResults, toolCallResult } from '../../durable/test/mock.js';
import { captureWarnings, type Captured } from '../../durable/test/k7b2/warnings.js';

let w: Captured;
beforeEach(() => { w = captureWarnings(); });
afterEach(() => { w.restore(); });

const STAFF = 'Bearer STAFF';
const auth = () => roleAuth({ admin: { token: 'STAFF', orgId: 'acme' } })!;
type Handler = (r: Request) => Promise<Response>;
const post = async (h: Handler, path: string, body: unknown) => {
  const res = await h(new Request(`http://localhost${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: STAFF }, body: JSON.stringify(body) }));
  return { status: res.status, text: await res.text() };
};
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

function agents(state: { booked: number }, confirm: boolean, preset?: string) {
  const model = createMockModel(async ({ prompt }: any) => (confirm && countToolResults(prompt) === 0 ? toolCallResult('book', 'call_0', { slot: 9 }) : finalTextResult(confirm ? 'Booked.' : 'PLAIN')));
  return { a: { model, tools: confirm ? { book: { description: 'book', inputSchema: z.object({ slot: z.number() }), confirm: true, ...(preset ? { sideEffect: false } : {}) /* critical demands a declared intent */, execute: async () => { state.booked++; return { ok: true }; } } } : {} } };
}
const rest = (preset: string | undefined, confirm: boolean, surfaces: unknown[] = []) => {
  const state = { booked: 0 };
  const api = createRestApi({ storage: new InMemoryStorage(), memory: false, ...(preset ? { preset } : {}), agents: agents(state, confirm, preset) } as never, { auth: auth(), org: {}, protectionsBanner: false, surfaces } as never) as unknown as Handler;
  return { state, api };
};

describe('K-7b B36 at the doors: no new content, no warning, no refusal', () => {
  for (const preset of [undefined, 'critical'] as const) {
    const label = preset ?? 'default';
    it(`[${label}] REST /resume { runId } with no approvals, on a finished run: 200, the recorded answer, no warning`, async () => {
      const { api } = rest(preset, false); const id = `k7b6-res-${unique()}`;
      expect((await post(api, '/agents/a/run', { runId: id, prompt: 'hello' })).status).toBe(200);
      const r = await post(api, '/agents/a/resume', { runId: id });
      expect(r.status, `B36: not refused (${r.text.slice(0, 200)})`).toBe(200);
      expect(r.text).toContain('PLAIN');
      expect(w.k7b()).toEqual([]);
    });

    it(`[${label}] REST /resume { runId } with no approvals, on a run waiting for an answer: still waiting, no warning`, async () => {
      const { api, state } = rest(preset, true); const id = `k7b6-resw-${unique()}`;
      const first = await post(api, '/agents/a/run', { runId: id, prompt: 'book' });
      expect(first.text, 'precondition: asked').toMatch(/toolCallId/);
      const r = await post(api, '/agents/a/resume', { runId: id });
      expect(r.status, `B36: not refused (${r.text.slice(0, 200)})`).toBe(200);
      expect(state.booked).toBe(0);
      expect(w.k7b()).toEqual([]);
    });

    it(`[${label}] REST /resume with the provider's raw call id (approvals { call_0: true }): booked once, no warning`, async () => {
      const { api, state } = rest(preset, true); const id = `k7b6-ralias-${unique()}`;
      await post(api, '/agents/a/run', { runId: id, prompt: 'book' });
      const r = await post(api, '/agents/a/resume', { runId: id, approvals: { call_0: true } });
      expect(r.status, `B36: not refused (${r.text.slice(0, 200)})`).toBe(200);
      expect(state.booked).toBe(1);
      expect(w.k7b()).toEqual([]);
    });

    it(`[${label}] A2A reply on a task with the provider's raw call id: booked once, no warning`, async () => {
      const state = { booked: 0 };
      const a = auth();
      const serve = createA2AServer({ journal: new InMemoryJournal(), memory: false, ...(preset ? { preset } : {}), agents: agents(state, true, preset) } as never, {
        identify: (req: Request) => a.authenticate(req) ?? undefined, authorize: (p: any, req: any, ctx: any) => a.authorize(p, req, ctx), protectionsBanner: false,
      } as never) as unknown as Handler;
      const rpc = (params: unknown) => post(serve, '/agents/a', { jsonrpc: '2.0', id: 1, method: 'message/send', params });
      const mid = `m-${unique()}`;
      const first = await rpc({ message: { kind: 'message', role: 'user', messageId: mid, parts: [{ kind: 'text', text: 'book' }] } });
      const taskId = JSON.parse(first.text)?.result?.id;
      expect(taskId, `precondition: a task (${first.text.slice(0, 200)})`).toBeTruthy();
      const r = await rpc({ message: { kind: 'message', role: 'user', messageId: `${mid}-reply`, taskId, parts: [{ kind: 'data', data: { approvals: { call_0: true } } }] } });
      expect(r.text, `B36: not refused (${r.text.slice(0, 200)})`).not.toMatch(/run_input_mismatch|RunInputMismatch|DIFFERENT input/);
      expect(state.booked).toBe(1);
      expect(w.k7b()).toEqual([]);
    });
  }
});

/** B41: the once-per-process sentence must say what is true — the memory is bounded, so it may be said again. */
export function expectOnceSentenceIsTrue(message: string): void {
  if (/\bonce per\b/i.test(message)) {
    expect(message, 'B41: "once per … per process" is not the whole truth — the memory is bounded; the text says it may be said again')
      .toMatch(/\b(may|might|can|could)\b[^.]{0,80}\bagain\b|\bagain\b[^.]{0,60}\b(after|once)\b[^.]{0,40}\b(many|other|others|more)\b/i);
  }
}

describe('K-7b B41 at the doors: the text names what that caller can change', () => {
  it('A2A (id a2a:<messageId>): the text names the messageId, its example sets a messageId, and it never says to send a new runId', async () => {
    const state = { booked: 0 };
    const a = auth();
    const serve = createA2AServer({ journal: new InMemoryJournal(), memory: false, agents: agents(state, false) } as never, {
      identify: (req: Request) => a.authenticate(req) ?? undefined, authorize: (p: any, req: any, ctx: any) => a.authorize(p, req, ctx), protectionsBanner: false,
    } as never) as unknown as Handler;
    const mid = `m-${unique()}`;
    const send = (text: string) => post(serve, '/agents/a', { jsonrpc: '2.0', id: 1, method: 'message/send', params: { message: { kind: 'message', role: 'user', messageId: mid, parts: [{ kind: 'text', text }] } } });
    await send('K7B6-A2A-A'); await send('K7B6-A2A-B');
    const said = w.k7b();
    expect(said.length, 'precondition: the mismatch is warned about').toBe(1);
    expect(said[0], 'B41: names what the A2A client changes').toMatch(/messageId/);
    expect(said[0], "B41: the example sets a messageId").toMatch(/messageId\s*[:=]\s*['"`][^'"`]+['"`]/);
    expect(said[0], 'B41: an A2A client never sent a runId').not.toMatch(/runId\s*[:=]\s*['"`]/);
    expectOnceSentenceIsTrue(said[0]!);
  });

  it('chat route without a body runId (id <conversation>:<message id>): the text names the message id, not a runId', async () => {
    const { api } = rest(undefined, false, [chatSurface()]);
    const conv = `conv-${unique()}`;
    const send = (text: string) => post(api, '/agents/a/chat', { id: conv, messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text }] }] });
    await send('K7B6-CHAT-A'); await send('K7B6-CHAT-B');
    const said = w.k7b();
    expect(said.length, 'precondition: the mismatch is warned about').toBe(1);
    expect(said[0], "B41: names what the chat client changes (the message's id)").toMatch(/message('s)?\s?id|messageId/i);
    expect(said[0], 'B41: a chat client that sent no runId is not told to pick one').not.toMatch(/runId\s*[:=]\s*['"`]/);
    expect(said[0], 'B44: the conversation id is not suggested').not.toMatch(/\b(new|another|different|fresh)\b[^.]{0,30}\bconversation\b|conversation\s?id\s*[:=]|\bid\s*[:=]\s*['"`]conv/i);
    expectOnceSentenceIsTrue(said[0]!);
  });
});
