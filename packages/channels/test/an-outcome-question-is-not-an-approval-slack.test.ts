// Ruling X7 (K-1 round 6, finding D7) at the Slack channel: an OUTCOME question ("did this call's effect happen?")
// is not offered with Approve / Deny. Today `runAndAnswer` posts "This needs an approval before I go on." and an
// Approve / Deny pair for EVERY entry of the run's `interrupts`; for an outcome entry (carries `outcome: { key }`,
// no `needs`) the click runs nothing — no approval answers it (the answer is declareInDoubtDone /
// declareInDoubtNotDone in `gnl pending`) — so the channel offers a button that does nothing and does not say what
// the question is.
//
// Measured (`.impl/t6-x7-measure.log`, X7S lines): a parent whose child's call threw -> one post with the approval
// sentence and Approve / Deny; clicking Approve: effect stays 1, pendingWork still lists the question. A run that
// has an approval AND an outcome question open lists both with a button pair each. The direct call (the run's own
// tool in doubt) posts nothing at all (the job fails; the person gets no answer) — the same in the control sense:
// no button, effect 1.
//
// In-process (real slackChannel over InMemoryStorage, worker drained by hand, scripted model): the claim is about
// the posted blocks and the effect count, not about a process boundary.
//
// PROPOSED SURFACE (smallest truthful value; the channel's own vocabulary is Block Kit sections and `actions`
// blocks, as built in packages/channels/src/slack.ts `runAndAnswer`): an outcome entry is a `section` block that
// names the tool and says the question and where it is answered — "Did `pay`'s effect happen? An approval does not
// answer this; answer it in `gnl pending`." — and has NO `actions` block. The leading sentence "This needs an
// approval before I go on." is posted only when at least one approval entry is open. The tests pin: no button for
// an outcome entry, no approval sentence when only outcome entries are open, `/gnl pending/` as the pointer.
import { describe, it, expect, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { slackChannel } from '../src/index.js';
import { outcomeWorld, type WorldKind } from '../../durable/test/fixtures/an-outcome-question-world.js';
import { pendingWork } from '@gnldev/durable';

const SECRET = 'slack-signing-secret-0123456789';
const channels: Array<{ close(): Promise<void> }> = [];
afterEach(async () => { for (const c of channels.splice(0)) await c.close(); });

const signed = (body: string, type: string) => {
  const ts = Math.floor(Date.now() / 1000);
  return new Request('http://app/slack', { method: 'POST', body, headers: { 'content-type': type, 'x-slack-request-timestamp': String(ts), 'x-slack-signature': `v0=${createHmac('sha256', SECRET).update(`v0:${ts}:${body}`).digest('hex')}` } });
};
const mention = () => signed(JSON.stringify({ type: 'event_callback', team_id: 'T1', event_id: 'Ev1', event: { type: 'app_mention', user: 'U1', text: '<@UBOT> pay', channel: 'C1', ts: '100.1' } }), 'application/json');
const click = (el: any) => signed(new URLSearchParams({ payload: JSON.stringify({ type: 'block_actions', team: { id: 'T1' }, user: { id: 'U1' }, actions: [{ action_id: el.action_id, value: el.value }] }) }).toString(), 'application/x-www-form-urlencoded');
const buttons = (posts: any[]) => posts.flatMap((p) => (p.blocks ?? []).filter((b: any) => b.type === 'actions').flatMap((b: any) => b.elements));
const approveOf = (posts: any[], tool: string) => buttons(posts).find((e: any) => e.text?.text === 'Approve' && JSON.parse(e.value).d.toolName === tool);
const wordsOf = (posts: any[]): string => posts.map((p) => `${p.text ?? ''}\n${(p.blocks ?? []).map((b: any) => b.text?.text ?? '').join('\n')}`).join('\n');

async function started(kind: WorldKind) {
  const w = outcomeWorld(kind);
  const posts: any[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    const form = new Headers(init.headers).get('content-type')?.startsWith('application/x-www-form-urlencoded') ?? false; // Slack reads a read method's arguments only form-encoded
    if (url.endsWith('/conversations.replies') && !form) return Response.json({ ok: false, error: 'missing_argument' });
    if (url.endsWith('/conversations.replies')) return Response.json({ ok: true, messages: [] });
    const body = JSON.parse(String(init.body));
    posts.push(body);
    return Response.json({ ok: true, ts: `${posts.length}.0` });
  }) as unknown as typeof globalThis.fetch;
  const ch = slackChannel(w.config, { signingSecret: SECRET, botToken: 'test-bot-token-123', agent: 'ward', workspaces: { T1: { orgId: 'acme' } }, worker: false, workerOptions: { retryDelayMs: 0, maxAttempts: 1 }, apiUrl: 'https://slack.test/api', fetch } as any);
  channels.push(ch);
  await ch.handle(mention());
  await ch.worker().drain().catch(() => {});
  return { w, ch, posts };
}
const press = async (s: Awaited<ReturnType<typeof started>>, el: any) => { await s.ch.handle(click(el)); await s.ch.worker().drain().catch(() => {}); };

describe('Slack: an outcome question is not offered as an approval', () => {
  it('a sub-agent\'s outcome question: no Approve / Deny, no approval sentence, a pointer to where it is answered', async () => {
    const { w, posts } = await started('outcome');
    expect(w.effects.pay, 'setup: the body ran once and threw').toBe(1);
    expect(posts.length, 'the person is told something').toBeGreaterThan(0);
    expect(buttons(posts), 'a button for a question no approval answers').toEqual([]);
    expect(wordsOf(posts), 'the channel says "approval" for an outcome question').not.toMatch(/needs an approval/i);
    expect(wordsOf(posts)).toMatch(/gnl pending/);
  });

  it('SIBLING (green today): an Approve the channel offers for the outcome entry (none after the fix) runs nothing — effect stays 1, the question stays listed', async () => {
    const s = await started('outcome');
    const offered = buttons(s.posts).find((e: any) => e.text?.text === 'Approve');
    if (offered) await press(s, offered);
    expect(s.w.effects.pay, 'the effect count is unchanged').toBe(1);
    expect((await pendingWork(s.w.journal)).inDoubt, 'the question is still open').toHaveLength(1);
  });

  it('CONTROL (green): an ordinary confirm question is still offered with Approve / Deny and approving it runs the tool once', async () => {
    const s = await started('confirm');
    expect(wordsOf(s.posts)).toMatch(/needs an approval/i);
    const approve = buttons(s.posts).find((e: any) => e.text?.text === 'Approve');
    expect(approve, 'the approval entry has its buttons').toBeDefined();
    expect(buttons(s.posts).map((e: any) => e.text.text).sort()).toEqual(['Approve', 'Deny']);
    await press(s, approve);
    expect(s.w.effects.pay).toBe(1);
  });

  it('BOTH open: only the approval entry (`ship`) has Approve / Deny; the outcome entry (`pay`) has none', async () => {
    const { w, posts } = await started('mixed');
    expect(w.effects, 'setup: pay threw once, ship has not run').toEqual({ pay: 1, ship: 0 });
    expect(approveOf(posts, 'ship'), 'the approval entry has its Approve').toBeDefined();
    expect(approveOf(posts, 'pay'), 'the outcome entry has no Approve').toBeUndefined();
    expect(buttons(posts).map((e: any) => JSON.parse(e.value).d.toolName), 'one button pair, for ship').toEqual(['ship', 'ship']);
  });

  it('BOTH open, sibling (green today): approving `ship` runs it once and never runs `pay` again', async () => {
    const s = await started('mixed');
    await press(s, approveOf(s.posts, 'ship'));
    expect(s.w.effects).toEqual({ pay: 1, ship: 1 });
  });

  it('BOTH open, then `ship` approved: the follow-up post does not offer an Approve for the outcome entry', async () => {
    const s = await started('mixed');
    const before = s.posts.length;
    await press(s, approveOf(s.posts, 'ship'));
    expect(approveOf(s.posts.slice(before), 'pay'), 'a follow-up offers Approve for pay').toBeUndefined();
  });

  it('DIRECT (green today): the run\'s own call in doubt posts no button; effect stays 1', async () => {
    const { w, posts } = await started('direct');
    expect(buttons(posts)).toEqual([]);
    expect(w.effects.pay).toBe(1);
  });
});
