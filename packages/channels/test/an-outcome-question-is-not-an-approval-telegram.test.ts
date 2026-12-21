// Ruling X7 (K-1 round 6, finding D7) at the Telegram channel: an OUTCOME question ("did this call's effect
// happen?") is not offered with Approve / Deny. Today `runAndAnswer` posts "This needs an approval before I go on."
// and an `Approve <tool>` / `Deny` inline-keyboard row for EVERY entry of the run's `interrupts`; an outcome entry
// (carries `outcome: { key }`, no `needs`) is answered by no approval (declareInDoubtDone / declareInDoubtNotDone in
// `gnl pending`).
//
// Measured (`.impl/t6-x7-measure.log`, X7T lines): a parent whose child's call threw -> one message with the
// approval sentence and an Approve / Deny row; pressing Approve: the effect stays 1, pendingWork still lists the
// question, and the chat gets "That needs an authorised person's approval ..." (a wrong reason: the entry has no
// `needs`, so the channel read it as an `approve` question). With an approval AND an outcome question open both
// get a button row, and after the approval is pressed the follow-up asks again for the outcome entry. The direct
// call (the run's own tool in doubt) posts nothing at all.
//
// In-process (real telegramChannel over InMemoryStorage, worker drained by hand, scripted model): the claim is
// about the sent messages and the effect count, not about a process boundary.
//
// PROPOSED SURFACE (smallest truthful value; the channel's own vocabulary is the message text and the
// `inline_keyboard` rows built in packages/channels/src/telegram.ts `runAndAnswer`): an outcome entry is a text
// line — "• pay: did its effect happen? An approval does not answer this; answer it in `gnl pending`." — and has NO
// keyboard row. "This needs an approval before I go on." is sent only when an approval entry is open. The tests pin:
// no `a:` / `d:` button for an outcome entry, no approval sentence when only outcome entries are open, and
// `/gnl pending/` as the pointer.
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

describe('Telegram: an outcome question is not offered as an approval', () => {
  it('a sub-agent\'s outcome question: no Approve / Deny, no approval sentence, a pointer to where it is answered', async () => {
    const { w, sent } = await started('outcome');
    expect(w.effects.pay, 'setup: the body ran once and threw').toBe(1);
    expect(sent.length, 'the person is told something').toBeGreaterThan(0);
    expect(keyboard(sent), 'a button for a question no approval answers').toEqual([]);
    expect(wordsOf(sent), 'the channel says "approval" for an outcome question').not.toMatch(/needs an approval/i);
    expect(wordsOf(sent)).toMatch(/gnl pending/);
  });

  it('SIBLING (green today): an Approve the channel offers for the outcome entry (none after the fix) runs nothing — effect stays 1, the question stays listed', async () => {
    const s = await started('outcome');
    const offered = keyboard(s.sent).find((b) => b.callback_data.startsWith('a:'));
    if (offered) await pressed(s, offered.callback_data);
    expect(s.w.effects.pay, 'the effect count is unchanged').toBe(1);
    expect((await pendingWork(s.w.journal)).inDoubt, 'the question is still open').toHaveLength(1);
  });

  it('CONTROL (green): an ordinary confirm question is still offered with Approve / Deny and approving it runs the tool once', async () => {
    const s = await started('confirm');
    expect(wordsOf(s.sent)).toMatch(/needs an approval/i);
    const approve = approveFor(s.sent, 'pay');
    expect(approve, 'the approval entry has its buttons').toBeDefined();
    expect(keyboard(s.sent).map((b) => b.text).sort()).toEqual(['Approve pay', 'Deny']);
    await pressed(s, approve!.callback_data);
    expect(s.w.effects.pay).toBe(1);
  });

  it('BOTH open: only the approval entry (`ship`) has Approve / Deny; the outcome entry (`pay`) has none', async () => {
    const { w, sent } = await started('mixed');
    expect(w.effects, 'setup: pay threw once, ship has not run').toEqual({ pay: 1, ship: 0 });
    expect(approveFor(sent, 'ship'), 'the approval entry has its Approve').toBeDefined();
    expect(approveFor(sent, 'pay'), 'the outcome entry has no Approve').toBeUndefined();
  });

  it('BOTH open, sibling (green today): approving `ship` runs it once and never runs `pay` again', async () => {
    const s = await started('mixed');
    await pressed(s, approveFor(s.sent, 'ship')!.callback_data);
    expect(s.w.effects).toEqual({ pay: 1, ship: 1 });
  });

  it('BOTH open, then `ship` approved: the follow-up message does not offer an Approve for the outcome entry', async () => {
    const s = await started('mixed');
    const before = s.sent.length;
    await pressed(s, approveFor(s.sent, 'ship')!.callback_data);
    expect(approveFor(s.sent.slice(before), 'pay'), 'a follow-up offers Approve for pay').toBeUndefined();
  });

  it('DIRECT (green today): the run\'s own call in doubt sends no button; effect stays 1', async () => {
    const { w, sent } = await started('direct');
    expect(keyboard(sent)).toEqual([]);
    expect(w.effects.pay).toBe(1);
  });
});
