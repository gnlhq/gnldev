// A person's "no" racing the takeover claim of the same call, on every store (ruling 4 Dec 2026, "the store's
// answerQuestion keeps today's change of mind"). The answer reads "has the call run?" from the call row under the lock
// the take writes under, and the take reads the standing "no" under the same lock: exactly one of {denied, ran}, never
// both. Two shapes: an approved question about to be resumed (`suspended`), and an attempt a person answered "it did
// not run" (`failed`, `declared_not_done`) about to be tried again. Each forced order once, then parallel racers.
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import type { AnswerAnswer, CallFacts, ClaimAnswer } from '../../../src/store/tool-calls/types.js';
import { withFreshStore } from '../harness.js';
import { admitRun, claimed, eachLeg, facts, markDeclaredNotDone } from './fixture.js';

const O = 'org-a';
const REFUSAL = { __denied: true, reason: 'A human refused this call — it did NOT run.' };

type Shape = 'suspended' | 'did-not-run';

/** A call in `shape`, its question answered yes (the resume that reads it is about to take the claim over). */
async function setUp(s: Store, runId: string, shape: Shape): Promise<{ e: number; c: CallFacts }> {
  const e = await admitRun(s, O, runId);
  const c = facts(runId, 't1');
  await s.toolCalls.askPerson({
    orgId: O, runId, attemptEpoch: e, call: c, pass: 'before-claim', kind: 'confirm', needs: 'confirm', questionId: 't1',
    prompt: { title: 'Charge the card?' }, sentinel: { __gnl_suspend: { toolCallId: 't1', kind: 'confirm', needs: 'confirm', reason: 'Charge the card?' } }, denialReason: 'Confirmation denied.',
  });
  expect(await s.toolCalls.answerQuestion({ orgId: O, runId, call: c, decision: true, answeredBy: 'pat', answeredAs: 'staff' })).toEqual({ outcome: 'answered' });
  if (shape === 'did-not-run') {
    const seen = (await s.toolCalls.readCall({ orgId: O, callId: c.callId }))!;
    const t = await s.toolCalls.takeClaim({ orgId: O, runId, attemptEpoch: e, call: c, claimTtlMs: 60_000, holdId: 'h-first', over: { state: seen.state, claimEpoch: seen.claimEpoch } });
    if (t.outcome !== 'taken') throw new Error(`setup: ${JSON.stringify(t)}`);
    await s.toolCalls.endCall({ orgId: O, runId, holder: t.holder, ending: { state: 'failed', error: 'boom', sideEffect: true } });
    await markDeclaredNotDone(s, O, c.callId);
  }
  return { e, c };
}

const no = (s: Store, runId: string, c: CallFacts) => s.toolCalls.answerQuestion({ orgId: O, runId, call: c, decision: false, answeredBy: 'pat', answeredAs: 'staff' });
async function take(s: Store, runId: string, e: number, c: CallFacts, hold: string): Promise<ClaimAnswer> {
  const seen = (await s.toolCalls.readCall({ orgId: O, callId: c.callId }))!;
  return s.toolCalls.takeClaim({ orgId: O, runId, attemptEpoch: e, call: c, claimTtlMs: 60_000, holdId: hold, over: { state: seen.state, claimEpoch: seen.claimEpoch }, refusal: REFUSAL });
}

/** The one invariant: the "no" stood and nothing ran, or the take ran and the "no" was ignored. */
async function exactlyOne(s: Store, c: CallFacts, answer: AnswerAnswer, claim: ClaimAnswer): Promise<'denied' | 'ran'> {
  const row = (await s.toolCalls.readCall({ orgId: O, callId: c.callId }))!;
  const noStood = answer.outcome === 'changed' || answer.outcome === 'denial-kept';
  const ran = claim.outcome === 'taken';
  expect(noStood !== ran, `answer ${answer.outcome}, take ${claim.outcome}: never both, never neither`).toBe(true);
  if (ran) {
    expect(answer.outcome).toBe('final');
    expect(row).toMatchObject({ state: 'running', holdId: (claim as { holder: { holdId: string } }).holder.holdId });
    return 'ran';
  }
  // The take that read a moved row is `busy` and writes nothing; the one that read the "no" writes `denied`.
  expect(['refused', 'busy']).toContain(claim.outcome);
  expect(row).toMatchObject({ state: 'denied', result: REFUSAL });
  return 'denied';
}

eachLeg('tool calls: a "no" races the takeover', (leg, it) => {
  for (const shape of ['suspended', 'did-not-run'] as const) {
    it(`${shape}: the "no" first — the take writes \`denied\`, nothing runs`, () => withFreshStore(leg, async (s) => {
      const { e, c } = await setUp(s, 'r1', shape);
      const answer = await no(s, 'r1', c);
      expect(answer.outcome).toBe(shape === 'suspended' ? 'changed' : 'denial-kept');
      const claim = await take(s, 'r1', e, c, 'h-2');
      expect(claim).toMatchObject({ outcome: 'refused' });
      expect(await exactlyOne(s, c, answer, claim)).toBe('denied');
    }), 60_000);

    it(`${shape}: the take first — the "no" meets a live claim and is ignored (\`final\`)`, () => withFreshStore(leg, async (s) => {
      const { e, c } = await setUp(s, 'r1', shape);
      const claim = await take(s, 'r1', e, c, 'h-2');
      expect(claim).toMatchObject({ outcome: 'taken' });
      const answer = await no(s, 'r1', c);
      expect(await exactlyOne(s, c, answer, claim)).toBe('ran');
    }), 60_000);

    it(`${shape}: 12 calls, each "no" and its take in parallel — exactly one of {denied, ran} per call`, () => withFreshStore(leg, async (s) => {
      const runs = Array.from({ length: 12 }, (_, n) => `r${n}`);
      const set = await Promise.all(runs.map((r) => setUp(s, r, shape)));
      const out = await Promise.all(runs.map(async (r, n) => {
        const { e, c } = set[n]!;
        const [answer, claim] = await Promise.all([no(s, r, c), take(s, r, e, c, `h-${r}`)]);
        return exactlyOne(s, c, answer, claim);
      }));
      expect(out.every((o) => o === 'denied' || o === 'ran')).toBe(true);
    }), 120_000);
  }
});

// The fence is the takeover's only: a first claim of a call nobody asked about is not refused by a "no" kept for it.
eachLeg('tool calls: a "no" races the takeover (control)', (leg, it) => {
  it('a "no" to a call with no question and no row is kept; a take of that call is not fenced (no question was asked)', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const c = facts('r1', 't9');
    expect(await no(s, 'r1', c)).toEqual({ outcome: 'denial-kept' });
    expect(await claimed(s, O, 'r1', e, c)).toMatchObject({ callId: c.callId });
  }), 60_000);
});
