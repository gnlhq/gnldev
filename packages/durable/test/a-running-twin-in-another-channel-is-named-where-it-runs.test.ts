// K-12 K12-40 D1 (after k12-dogrulama-7.md D1): the "running right now" sentence always said "in this conversation"
// (question-text.ts, the `running` branch of the duplicate question and of the note appended to a `confirm` question): it
// never read `where`. A twin with the same business identity that runs in ANOTHER channel (another conversation, `batch`)
// was described to the person as running "in this conversation". No safety effect; the person is told the wrong place.
//
// The ruling: the "running right now" text names the right place — "in another channel" for a cross-channel twin.
//
// Two layers:
//   words    `repeatQuestion` / `repeatNote` with the facts a call site hands over (state 'running'), for every `where`.
//            The place each `where` already has in the other states ('in another channel', 'in another conversation',
//            'earlier in this conversation', 'in this run') is the reference: 'running' must not say a different one.
//   engine   real processes (SQLite always, Postgres with GNL_PG_URL, MySQL with GNL_MYSQL_URL): A (chat) dies in its body;
//            B (chat) is asked naming A; X (`ORDER 42`: the same business identity, another conversation, channel `batch`)
//            is asked and approved and holds in its body; B is approved. B is asked again about X (K12-39), whose process is
//            alive: the question says X is running right now, and in another channel — not in this conversation.
//            `suspend` without the semantic layer, with and without `confirm` (`block` refuses B instead of asking).
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, afterAll } from 'vitest';
import { repeatQuestion, repeatNote, type RepeatFacts, type RepeatWhere } from '../src/question-text.js';
import { KINDS, skipKind, orderWorld, oturn, effectRuns, ranOf, qidOf, reasonOfR, briefR, runOrderCleanups, openQuestionOf, untilFileO, type ListedTwin } from './semantic-in-doubt/order-harness.js';

afterAll(runOrderCleanups, 120_000);

const PLACE: Record<RepeatWhere, RegExp> = {
  'this-run': /in this run/,
  'this-conversation': /in this conversation/,
  'another-conversation': /in another conversation/,
  'another-channel': /in another channel/,
};
const WRONG: Partial<Record<RepeatWhere, RegExp>> = {
  'another-conversation': /in this conversation/,
  'another-channel': /in this conversation/,
};
const facts = (where: RepeatWhere, match: RepeatFacts['match']): RepeatFacts => ({
  tool: 'pay', match, state: 'running', where, ...(where === 'another-channel' ? { priorChannel: 'batch' } : {}),
});

describe('K12-40 D1: the "running right now" words name where the twin runs', () => {
  for (const match of ['identical-arguments', 'same-business-identity'] as const) {
    for (const where of ['another-channel', 'another-conversation'] as const) {
      for (const [shape, words] of [['question', repeatQuestion], ['confirm note', repeatNote]] as const) {
        it(`${shape}, ${match}, running ${where}: says it is running right now ${PLACE[where].source.replace(/\\/g, '')}, not in this conversation`, () => {
          const text = words(facts(where, match));
          expect(text, `the running state is kept: ${text}`).toMatch(/running right now/i);
          expect(text, `K12-40 D1: the place is wrong: ${text}`).toMatch(PLACE[where]);
          expect(text, `K12-40 D1: a twin ${where} is said to run in this conversation: ${text}`).not.toMatch(WRONG[where]!);
        });
      }
    }
  }
  // Guard: a twin running in this conversation is still said to be so (the words at 1cf45415 for this case).
  for (const [shape, words] of [['question', repeatQuestion], ['confirm note', repeatNote]] as const) {
    it(`guard: ${shape}, running in this conversation: still "running right now in this conversation"`, () => {
      const text = words(facts('this-conversation', 'identical-arguments'));
      expect(text).toMatch(/running right now/i);
      expect(text).toMatch(/in this conversation/);
      expect(text).not.toMatch(/another (channel|conversation)/);
    });
  }
});

type Pol = 'suspend-nosem' | 'suspend-nosem+confirm';
const POLICIES: Pol[] = ['suspend-nosem', 'suspend-nosem+confirm'];
const RESOURCE = 'u-k1240d1';
const polOf = (p: Pol) => ({ policy: 'suspend-nosem', confirm: p.endsWith('+confirm') });
const hereO = (p: Pol) => ({ ...polOf(p), threadId: 'th-k1240d1', resourceId: RESOURCE, channel: 'chat', ref: 'order 42' });
const thereO = (p: Pol) => ({ ...polOf(p), threadId: 'th-k1240d1-other', resourceId: RESOURCE, channel: 'batch', ref: 'ORDER 42' });
const runOfListed = (t: ListedTwin) => t.id.split('/')[0]!;
const show = (l?: ListedTwin[]) => (l ? `[${l.map((t) => `${t.id}:${t.state}`).join(' ')}]` : '(no list)');

for (const kind of KINDS) {
  describe.skipIf(skipKind(kind))(`K12-40 D1: a running twin in another channel is named where it runs (${kind})`, () => {
    for (const p of POLICIES) {
      it(`${p}: A dead; B asked naming A; X (same work, channel batch) approved and in its body; B approved → asked again: X is running right now in another channel`, { timeout: 600_000 }, async () => {
        const w = await orderWorld(kind);
        const trail: string[] = [];
        let ra: any = await oturn(w, { ...hereO(p), runId: 'A', body: polOf(p).confirm ? 'ok' : 'die-after-effect' });
        for (let i = 0; i < 4 && qidOf(ra); i++) ra = await oturn(w, { ...hereO(p), runId: 'A', body: 'die-after-effect', start: false, approvals: { [qidOf(ra)!]: true } });
        expect(ra.signal, `setup: A died in its body: ${briefR(ra)}`).toBe('SIGKILL');
        const b1: any = await oturn(w, { ...hereO(p), runId: 'B', body: 'ok' });
        expect(qidOf(b1), `setup: B is asked: ${briefR(b1)}`).toBeTruthy();
        const x1: any = await oturn(w, { ...thereO(p), runId: 'X', body: 'ok' });
        expect(qidOf(x1), `setup: X is asked (A is the same work, unfinished): ${briefR(x1)}`).toBeTruthy();
        const ready = join(w.dir, 'X-in'); const go = join(w.dir, 'X-go');
        const xDone = oturn(w, { ...thereO(p), runId: 'X', body: 'hold', holdReady: ready, holdRelease: go, start: false, approvals: { [qidOf(x1)!]: true } }, 300_000);
        try {
          const entered = await Promise.race([untilFileO(ready, 30_000).then(() => true), xDone.then(() => false)]).catch(() => false);
          if (!entered) expect.fail(`setup: X's approval runs X: ${briefR(await xDone)}`);
          const r: any = await oturn(w, { ...hereO(p), runId: 'B', body: 'ok', start: false, approvals: { [qidOf(b1)!]: true } });
          const stored = await openQuestionOf(w, 'B');
          const reason = reasonOfR(r);
          trail.push(`B approved -> ran=${ranOf(r)} next=${qidOf(r) ?? '-'} list=${show(stored?.list)} "${reason}" effects=${effectRuns(w).join(',')}`);
          const log = trail.join('\n');
          console.log(`[${kind}] D1 ${p}\n${log}`);
          expect(ranOf(r), `setup: B does not run beside live X (K12-39):\n${log}`).toBe(false);
          expect(qidOf(r), `setup: B is asked again:\n${log}`).toBeTruthy();
          expect(stored?.list?.map(runOfListed), `setup: the new question names X:\n${log}`).toContain('X');
          expect(reason, `setup: the question says the work is running right now:\n${log}`).toMatch(/running right now/i);
          expect(reason, `K12-40 D1: X runs in another channel, the question says it runs in this conversation:\n${log}`).not.toMatch(/running right now in this conversation/i);
          expect(reason, `K12-40 D1: the question names the place X runs:\n${log}`).toMatch(/in another channel/i);
        } finally { writeFileSync(go, 'go'); await xDone; }
      });
    }
  });
}
