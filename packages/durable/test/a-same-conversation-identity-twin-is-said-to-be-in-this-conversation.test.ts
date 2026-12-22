// K-12 K12-41 D1 (after k12-dogrulama-8.md D1): A TWIN WITH THE SAME BUSINESS IDENTITY IN THIS CONVERSATION IS SAID TO BE
// IN THIS CONVERSATION — in the first question and in every question asked again.
//
// The defect. A and B run in the SAME conversation and channel with the same declared business identity (`ref`) and a
// different amount: the duplicate marker (identical arguments) does not match, the cross-channel id (xid) does. The xid record
// keeps no conversation, and `priorOrigin` never answers `this-conversation`:
//   - B's first question says the work "was started in another conversation" (wrong at db36bb1e and at 1cf45415);
//   - asked again while A runs, it says "is running right now in another conversation" (db36bb1e; K12-40 routed the listed
//     xid twins through `priorOrigin` — 1cf45415 said "in this conversation" there);
//   - asked again after A succeeded, "already succeeded … in another conversation".
// The ruling (K12-41): the place is this conversation when the twin's thread is the caller's — the first question too.
//
// Cells: real processes, SQLite (always), Postgres (GNL_PG_URL), MySQL (GNL_MYSQL_URL); `suspend` without the semantic layer,
// with and without `confirm` (`block` refuses B instead of asking). A holds in its body (amount 50); B (amount 60) is asked,
// approved while A runs (asked again), A is released, B approved again (asked again or runs). Every question B gets is read.
//   this-conversation      A in B's conversation and channel → every question says "this conversation", never "another
//                          conversation" / "another channel". RED at db36bb1e.
//   another-conversation   guard: A in another conversation, same channel → every question says "in another conversation",
//                          never "in this conversation". Green at db36bb1e.
//   another-channel        guard: A in another conversation through channel `batch` → every question says "in another
//                          channel", never "in this conversation". Green at db36bb1e.
// Plus a words guard: `repeatQuestion` / `repeatNote` for the same business identity in this conversation say "in this
// conversation" in every state (the words are right; the call sites handed over the wrong place). Green at db36bb1e.
import { writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterAll } from 'vitest';
import { repeatQuestion, repeatNote } from '../src/question-text.js';
import { runProcess } from './outcome-unknown/harness.js';
import { KINDS, skipKind, orderWorld, ranOf, qidOf, reasonOfR, briefR, runOrderCleanups, untilFileO, type OWorld } from './semantic-in-doubt/order-harness.js';

afterAll(runOrderCleanups, 120_000);
const WORKER = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'k12-success-beside-live-worker.ts');
const T = { timeout: 600_000 };
const RESOURCE = 'u-k1241d1';
const HERE = { threadId: 'th-k1241d1', channel: 'chat' };

type Pol = 'suspend-nosem' | 'suspend-nosem+confirm';
const POLICIES: Pol[] = ['suspend-nosem', 'suspend-nosem+confirm'];
type Place = 'this-conversation' | 'another-conversation' | 'another-channel';
const PLACES: Place[] = ['this-conversation', 'another-conversation', 'another-channel'];
const whereA: Record<Place, { threadId: string; channel: string }> = {
  'this-conversation': HERE,
  'another-conversation': { threadId: 'th-k1241d1-other', channel: 'chat' },
  'another-channel': { threadId: 'th-k1241d1-other', channel: 'batch' },
};
const SAYS: Record<Place, RegExp> = {
  'this-conversation': /in this conversation/i,
  'another-conversation': /in another conversation/i,
  'another-channel': /in another channel/i,
};
const NEVER: Record<Place, RegExp> = {
  'this-conversation': /another conversation|another channel/i,
  'another-conversation': /in this conversation|another channel/i,
  'another-channel': /in this conversation/i,
};

describe('K12-41 D1 guard: the words for a same-business-identity twin in this conversation', () => {
  for (const state of ['completed', 'in-flight', 'running'] as const) {
    for (const [shape, words] of [['question', repeatQuestion], ['confirm note', repeatNote]] as const) {
      it(`${shape}, ${state}: says "in this conversation", never another conversation or channel`, () => {
        const text = words({ tool: 'pay', match: 'same-business-identity', state, where: 'this-conversation', ageMs: 0 });
        expect(text).toMatch(/in this conversation/);
        expect(text).not.toMatch(/another (conversation|channel)/);
      });
    }
  }
});

let seq = 0;
function wturn(w: OWorld, o: Record<string, unknown>, timeoutMs = 120_000) {
  const result = join(w.dir, `k1241d1-${seq++}.json`);
  return runProcess(WORKER, { store: w.kind, db: w.db, effects: w.effectsFile, result, resourceId: RESOURCE, ref: 'order 42', policy: 'suspend-nosem', ...o }, result, timeoutMs);
}

for (const kind of KINDS) {
  describe.skipIf(skipKind(kind))(`K12-41 D1: a same-business-identity twin is described where it is (${kind})`, () => {
    for (const p of POLICIES) {
      const confirm = p.endsWith('+confirm');
      for (const place of PLACES) {
        it(`${place}, ${p}: every question B gets about A (first, asked again while A runs, after A succeeded) says ${SAYS[place].source}`, T, async () => {
          const w = await orderWorld(kind);
          const trail: string[] = [];
          const aO = { ...whereA[place], runId: 'A', confirm, amount: 50 };
          // A in its body, holding (its own `confirm` question approved on the way).
          const ready = join(w.dir, 'A-in'); const go = `${ready}-go`;
          let approvals: Record<string, boolean> | undefined;
          let aDone: Promise<any> | undefined;
          for (let i = 0; i < 3 && !aDone; i++) {
            const d = wturn(w, { ...aO, body: 'hold', holdReady: ready, holdRelease: go, ...(approvals ? { start: false, approvals } : {}) }, 300_000);
            const entered = await Promise.race([untilFileO(ready, 60_000).then(() => true), d.then(() => false)]).catch(() => false);
            if (entered) { aDone = d; break; }
            const r: any = await d;
            if (!qidOf(r)) expect.fail(`setup: A neither held nor asked: ${briefR(r)}`);
            approvals = { [qidOf(r)!]: true };
          }
          if (!aDone) expect.fail('setup: A never entered its body');
          const questions: Array<{ when: string; reason: string }> = [];
          try {
            const bO = { ...HERE, runId: 'B', confirm, amount: 60, body: 'ok' };
            let r: any = await wturn(w, bO);
            trail.push(`B first: q=${qidOf(r) ?? '-'} ran=${ranOf(r)} "${reasonOfR(r)}" ${qidOf(r) ? '' : briefR(r)}`);
            expect(qidOf(r), `setup: B is asked about A:\n${trail.join('\n')}`).toBeTruthy();
            questions.push({ when: 'first question', reason: reasonOfR(r) });
            r = await wturn(w, { ...bO, start: false, approvals: { [qidOf(r)!]: true } });
            trail.push(`B approved while A runs: q=${qidOf(r) ?? '-'} ran=${ranOf(r)} "${reasonOfR(r)}" ${qidOf(r) ? '' : briefR(r)}`);
            expect(ranOf(r), `setup: B does not run beside the running A:\n${trail.join('\n')}`).toBe(false);
            expect(qidOf(r), `setup: B is asked again while A runs:\n${trail.join('\n')}`).toBeTruthy();
            expect(reasonOfR(r), `setup: the question asked again says A is running right now:\n${trail.join('\n')}`).toMatch(/running right now/i);
            questions.push({ when: 'asked again while A runs', reason: reasonOfR(r) });
            writeFileSync(go, 'go');
            const ra: any = await aDone;
            trail.push(`A finished: ran=${ranOf(ra)} ${ranOf(ra) ? '' : briefR(ra)}`);
            expect(ranOf(ra), `setup: A's run completed:\n${trail.join('\n')}`).toBe(true);
            r = await wturn(w, { ...bO, start: false, approvals: { [qidOf(r)!]: true } });
            trail.push(`B approved after A succeeded: q=${qidOf(r) ?? '-'} ran=${ranOf(r)} "${reasonOfR(r)}" ${qidOf(r) || ranOf(r) ? '' : briefR(r)}`);
            if (qidOf(r)) questions.push({ when: 'asked again after A succeeded', reason: reasonOfR(r) });
          } finally { writeFileSync(go, 'go'); await aDone; }
          const log = trail.join('\n');
          console.log(`[${kind}] D1 ${place} ${p}\n${log}`);
          for (const q of questions) {
            expect(q.reason, `K12-41 D1: the ${q.when} names the wrong place for a twin ${place}:\n${log}`).not.toMatch(NEVER[place]);
            expect(q.reason, `K12-41 D1: the ${q.when} does not say the twin is ${place}:\n${log}`).toMatch(SAYS[place]);
          }
        });
      }
    }
  });
}
