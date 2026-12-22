// Ruling Y8(c) (K-1 round 6; X7's door): when a run's OWN call is in doubt (direct, not a sub-agent's) the person is told
// nothing today - the job fails and the channel posts no answer at all (an-outcome-question-is-not-an-approval-telegram.test.ts
// pins only "no button, effect stays 1" for this world). Pinned here: the person is told the run waits on an outcome
// question to be answered in `gnl pending` (loosely: /gnl pending/), and there is still no Approve / Deny.
//
// In-process (real telegramChannel over InMemoryStorage, worker drained by hand, scripted model): the claim is about the
// sent messages, not about a process boundary. World: fixtures/an-outcome-question-world.ts, kind 'direct'.
//
// PROPOSED SURFACE: the same pointer the sub-agent case gets ("... answer it in `gnl pending`."); only /gnl pending/ is pinned.
import { describe, it, expect, afterEach } from 'vitest';
import { pendingWork } from '@gnldev/durable';
import { telegramChannel } from '../src/index.js';
import { outcomeWorld, type WorldKind } from '../../durable/test/fixtures/an-outcome-question-world.js';

const TOKEN = '123456:test-bot-secret';
const SECRET = 'webhook-secret_123';
const channels: Array<{ close(): Promise<void> }> = [];
afterEach(async () => { for (const c of channels.splice(0)) await c.close(); });

const post = (body: unknown) => new Request('http://app/telegram', { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET }, body: JSON.stringify(body) });
let qn = 0;
const press = (data: string) => post({ update_id: 100 + ++qn, callback_query: { id: `q${qn}`, from: { id: 5 }, data, message: { message_id: 1001, chat: { id: 77, type: 'group' }, reply_to_message: { message_id: 10, from: { id: 5 }, text: 'pay' } } } });
const keyboard = (sent: any[]) => sent.flatMap((m) => m.reply_markup?.inline_keyboard ?? []).flat() as Array<{ text: string; callback_data: string }>;
const approveFor = (sent: any[], tool: string) => keyboard(sent).find((b) => b.text === `Approve ${tool}`);
const wordsOf = (sent: any[]): string => sent.map((m) => m.text ?? '').join('\n');

async function started(kind: WorldKind) {
  const w = outcomeWorld(kind);
  const sent: any[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith('/answerCallbackQuery')) return Response.json({ ok: true, result: true });
    sent.push(body);
    return Response.json({ ok: true, result: { message_id: 1000 + sent.length } });
  }) as unknown as typeof globalThis.fetch;
  const ch = telegramChannel(w.config, { botToken: TOKEN, secretToken: SECRET, agent: 'ward', chats: () => ({ orgId: 'acme' }), worker: false, workerOptions: { retryDelayMs: 0, maxAttempts: 1 }, apiUrl: 'https://tg.test', fetch } as any);
  channels.push(ch);
  await ch.handle(post({ update_id: 1, message: { message_id: 10, from: { id: 5 }, chat: { id: 77, type: 'group' }, text: 'pay' } }));
  await ch.worker().drain().catch(() => {});
  return { w, ch, sent };
}
const pressed = async (s: Awaited<ReturnType<typeof started>>, data: string) => { await s.ch.handle(press(data)); await s.ch.worker().drain().catch(() => {}); };

describe('Telegram: a run whose own call is in doubt tells the person where to answer', () => {
  it('the person is told to answer the outcome question in `gnl pending`; no Approve / Deny, no approval sentence', async () => {
    const { w, sent } = await started('direct');
    expect(w.effects.pay, 'setup: the body ran once and threw').toBe(1);
    expect(sent.length, 'the person is told nothing').toBeGreaterThan(0);
    expect(wordsOf(sent)).toMatch(/gnl pending/);
    expect(keyboard(sent), 'a button for a question no approval answers').toEqual([]);
    expect(wordsOf(sent)).not.toMatch(/needs an approval/i);
  });
});
