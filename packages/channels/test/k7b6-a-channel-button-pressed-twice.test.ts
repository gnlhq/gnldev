// K-7b round 6, ruling B41 at a channel's buttons: the decision job's id is made by the channel
// (`<chat>:<message>:decide:<call>`), not chosen by any developer. A person who presses Deny, then Approve on the
// same question sends that job again with another payload (supported: "a later Approve on the same call changes
// nothing", an-approval-is-answered-from-telegram). If anything is said, it must name what that caller can change —
// and nobody can change a channel-made id: the text must NOT tell anyone to "use a new id" or show an `id: '…'`
// example. B45 (decided): this is an answer turn — no warning at all, and no platform chat id in any warning.
// Behaviour is unchanged: the tool never runs after Deny.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { InMemoryStorage, mintCallId } from '@gnldev/durable';
import { jsonSchema } from 'ai';
import { telegramChannel } from '../src/index.js';
import { captureWarnings, type Captured } from '../../durable/test/k7b2/warnings.js';

let w: Captured;
beforeEach(() => { w = captureWarnings(); });
afterEach(() => { w.restore(); });

const TOKEN = '123456:test-bot-secret';
const SECRET = 'webhook-secret_123';
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

function setup(callId = 'call_abcdefghijklmnopqrstuvwx') {
  const state = { executed: 0, sent: [] as any[], answered: [] as any[] };
  const refund = { description: 'refund an order', inputSchema: jsonSchema({ type: 'object' }), confirm: true, execute: async () => { state.executed++; return { refunded: true }; } };
  const model: any = {
    specificationVersion: 'v2', provider: 'm', modelId: 'm', supportedUrls: {},
    doGenerate: async (o: any) => {
      const tool = (o.prompt ?? []).flatMap((m: any) => (m.role === 'tool' ? m.content : []))[0];
      if (!tool) return { content: [{ type: 'tool-call', toolCallId: callId, toolName: 'refund', input: '{"order":42}' }], finishReason: 'tool-calls', usage, warnings: [] };
      const out = JSON.stringify(tool.output ?? '');
      return { content: [{ type: 'text', text: /denied|rejected/.test(out) ? 'Not refunded.' : 'Refunded.' }], finishReason: 'stop', usage, warnings: [] };
    },
  };
  const fetch = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith('/answerCallbackQuery')) { state.answered.push(body); return Response.json({ ok: true, result: true }); }
    state.sent.push(body);
    return Response.json({ ok: true, result: { message_id: 1000 + state.sent.length } });
  }) as unknown as typeof globalThis.fetch;
  const ch = telegramChannel({ storage: new InMemoryStorage(), agents: { support: { model, system: 's', maxSteps: 3, tools: { refund } } } } as any, {
    botToken: TOKEN, secretToken: SECRET, agent: 'support', chats: (chat) => (chat.id === 999 ? undefined : { orgId: 'acme' }),
    worker: false, workerOptions: { retryDelayMs: 0 }, apiUrl: 'https://tg.test', fetch, studioUrl: 'https://studio.example',
  });
  channels.push(ch);
  return { ch, state };
}
const channels: Array<{ close(): Promise<void> }> = [];
afterEach(async () => { for (const c of channels.splice(0)) await c.close(); });

const post = (body: unknown) => new Request('http://app/telegram', { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET }, body: JSON.stringify(body) });
const ask = () => post({ update_id: 1, message: { message_id: 10, from: { id: 5 }, chat: { id: 77, type: 'group' }, text: 'refund 42' } });
let qn = 0;
const press = (data: string, by = 5, chat = 77) => post({
  update_id: 100 + ++qn,
  callback_query: { id: `q${qn}`, from: { id: by }, data, message: { message_id: 1001, chat: { id: chat, type: 'group' }, reply_to_message: { message_id: 10, from: { id: 5 }, text: 'refund 42' } } },
});

async function stopped(callId?: string) {
  const s = setup(callId);
  await s.ch.handle(ask());
  await s.ch.worker().drain();
  // The run id is the channel's own; read it from the question's Studio link, then name the call the
  // way the model boundary does (the button carries the GNL id of the call, not the provider's).
  const runId = /\/runs\/(run1_[0-9a-f]+)\./.exec(String(s.state.sent[0]?.text))?.[1] ?? '';
  return { ...s, id: mintCallId(callId ?? 'call_abcdefghijklmnopqrstuvwx', runId, 0, 0) };
}

describe("K-7b B41: a channel's Deny then Approve on one question", () => {
  it('B45: the tool never runs, and nothing is warned (an answer turn); no chat id in any warning', async () => {
    const { ch, state, id } = await stopped();
    await ch.handle(press(`d:${id}`));
    await ch.worker().drain();
    await ch.handle(press(`a:${id}`));
    await ch.worker().drain();
    expect(state.executed, 'UNCHANGED: denied stays denied').toBe(0);
    // B45 (decided): a button pressed again is an answer turn — never compared, never warned (B36).
    expect(w.k7b(), 'B45: no warning for a channel button pressed again').toEqual([]);
    // B5/B45/B49: no platform chat id in a K-7b warning. (The engine's older "threadId … no memory is attached" line, which
    // shows one on the base too, is out of K-7b's scope: B49.)
    expect(w.k7b().filter((m) => /\btelegram:\d+:77\b|\b77:10\b|\b77\b/.test(m)), 'B45/B49: no Telegram chat id in a K-7b warning').toEqual([]);
  });
});
