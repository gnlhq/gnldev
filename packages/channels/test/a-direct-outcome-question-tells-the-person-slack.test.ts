// Ruling Y8(c) (K-1 round 6; X7's door): when a run's OWN call is in doubt (direct, not a sub-agent's) the person is told
// nothing today - the job fails and the channel posts no answer at all (an-outcome-question-is-not-an-approval-slack.test.ts
// pins only "no button, effect stays 1" for this world). Pinned here: the person is told the run waits on an outcome
// question to be answered in `gnl pending` (loosely: /gnl pending/), and there is still no Approve / Deny.
//
// In-process (real slackChannel over InMemoryStorage, worker drained by hand, scripted model): the claim is about the
// posted blocks, not about a process boundary. World: fixtures/an-outcome-question-world.ts, kind 'direct'.
//
// PROPOSED SURFACE: the same pointer the sub-agent case gets ("... answer it in `gnl pending`."); only /gnl pending/ is pinned.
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

describe('Slack: a run whose own call is in doubt tells the person where to answer', () => {
  it('the person is told to answer the outcome question in `gnl pending`; no Approve / Deny, no approval sentence', async () => {
    const { w, posts } = await started('direct');
    expect(w.effects.pay, 'setup: the body ran once and threw').toBe(1);
    expect(posts.length, 'the person is told nothing').toBeGreaterThan(0);
    expect(wordsOf(posts)).toMatch(/gnl pending/);
    expect(buttons(posts), 'a button for a question no approval answers').toEqual([]);
    expect(wordsOf(posts)).not.toMatch(/needs an approval/i);
  });
});
