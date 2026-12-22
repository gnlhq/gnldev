// K-12 K12-35 (Y2 and O1 of the fourth verification): ONE SOURCE FOR "WHAT THE PERSON HAS SEEN". K12-34 made the question's
// list (`twinCalls`) the record of every twin the person has been shown, but not every reader and writer used it:
//   - Y2: under `block`, the approval of a question that named a COMPLETED twin did not count an UNFINISHED twin listed by an
//     earlier question of the chain as seen; the claim refused the call (`DuplicateSideEffectError`) on every approval, and
//     the question stayed open for ever. Without the completed twin the same approval ran the call.
//   - O1: under `suspend`, the same path wrote an extra `kind: 'duplicate'` question about the already-listed twin: no list,
//     the FIRST question's identity (no new identity). So a listed, unchanged twin was asked about again, a twin that appeared
//     while that question was open ran unnamed (K12-15), and the first question's old approval answered it (K12-2/K12-17).
//
// The ruling: every question written for a call already in a re-ask chain gets a NEW identity and the cumulative list plus
// what it names; a question that would only re-name an unchanged listed twin is not written; an approval stands down from the
// in-flight arbitration when the list holds an unfinished twin (the person was told that work may be unfinished).
//
// The cells (one process per turn; twins dead in their body by SIGKILL; the person approves every question B is shown):
//   Y2  `block`, no semantic layer: X ('ORDER 42') completed in another channel; A (B's exact arguments) dead in its body.
//       Control: A only — B runs on the first approval (true before the fix: a guard).
//   O1  `suspend`: (1) A (B's exact arguments) dead + C (paraphrase) completed; (2) the same, and D (paraphrase) completes while
//       the chain's last question is open; (3) X (B's identity, another channel) dead + C completed in this conversation;
//       (4) no semantic layer: X completed in another channel + A (exact) dead.
// Every question of the chain is read from the store: a new identity each time, a list that only grows, never a question
// that only re-names an unchanged listed twin, and every earlier question's approval re-sent answers nothing. B's effect lands
// exactly once, after a question whose list names every twin.
//
// The direct door (`resumeRun` with the approvals map). SQLite always; Postgres with GNL_PG_URL; MySQL with GNL_MYSQL_URL.
import { describe, it, expect, afterAll } from 'vitest';
import { KINDS, skipKind, orderWorld, oturn, effectRuns, ranOf, qidOf, reasonOfR, briefR, runOrderCleanups, openQuestionOf, type OWorld, type ListedTwin } from './semantic-in-doubt/order-harness.js';

afterAll(runOrderCleanups, 120_000);
const T = { timeout: 900_000 };
const COMPLETED = /ALREADY COMPLETED|already succeeded/i;
const base = { threadId: 'th-k1235', resourceId: 'u-k1235', confirm: true };
/** More approvals than any correct chain needs: a loop or a refusal shows up as "B never ran" instead of a hang. */
const MAX_APPROVALS = 5;

const count = (w: OWorld, id: string) => effectRuns(w).filter((r) => r === id).length;
const runOfListed = (t: ListedTwin) => t.id.split('/')[0]!;
const show = (l?: ListedTwin[]) => (l ? `[${l.map((t) => `${t.id}:${t.state}`).join(' ')}]` : '(no list)');

/** A twin whose body ran and died (SIGKILL): its effect landed, its outcome is open, its holder dead. */
async function killedTwin(w: OWorld, runId: string, ref: string, o: Record<string, unknown> = {}) {
  let r: any = await oturn(w, { ...base, ...o, runId, ref, body: 'ok' });
  for (let i = 0; i < 6 && qidOf(r); i++) r = await oturn(w, { ...base, ...o, runId, ref, body: 'die-after-effect', start: false, approvals: { [qidOf(r)!]: true } });
  expect(r.signal, `setup: ${runId} died in its body: ${briefR(r)}`).toBe('SIGKILL');
}
/** A twin approved at every question it is shown, until it completes. */
async function completedTwin(w: OWorld, runId: string, ref: string, o: Record<string, unknown> = {}) {
  let r: any = await oturn(w, { ...base, ...o, runId, ref, body: 'ok' });
  for (let i = 0; i < 6 && qidOf(r); i++) r = await oturn(w, { ...base, ...o, runId, ref, body: 'ok', start: false, approvals: { [qidOf(r)!]: true } });
  expect(ranOf(r), `setup: ${runId} completed: ${briefR(r)}`).toBe(true);
}

interface Cell {
  name: string;
  /** Options of every turn in B's conversation (policy, channel). */
  o: Record<string, unknown>;
  /** Builds the twins present before B is asked; returns their run ids (D, added later, is not in it). */
  setup(w: OWorld): Promise<string[]>;
  /** The most re-asks a correct chain needs: one per twin the first question did not name. */
  bound: number;
  /** A twin D completes while the question at this position of the chain (0 = B's first question) is open. */
  dAt?: number;
}

const other = { threadId: 'th-other', channel: 'batch' };
const CELLS: Cell[] = [
  {
    name: "Y2, `block`, no semantic layer: X completed in another channel, A (B's exact arguments) dead in its body",
    o: { policy: 'block', channel: 'chat' }, bound: 1,
    setup: async (w) => {
      await completedTwin(w, 'X', 'ORDER 42', { policy: 'block', ...other });
      await killedTwin(w, 'A', 'order 42', { policy: 'block', channel: 'chat' });
      return ['X', 'A'];
    },
  },
  {
    name: "Y2 control, `block`, no semantic layer: A (B's exact arguments) dead in its body, no other twin",
    o: { policy: 'block', channel: 'chat' }, bound: 0,
    setup: async (w) => { await killedTwin(w, 'A', 'order 42', { policy: 'block', channel: 'chat' }); return ['A']; },
  },
  {
    name: "O1 (1), `suspend`: A (B's exact arguments) dead in its body, C (paraphrase) completed",
    o: {}, bound: 1,
    setup: async (w) => { await killedTwin(w, 'A', 'order 42'); await completedTwin(w, 'C', 'order 0042'); return ['A', 'C']; },
  },
  {
    name: "O1 (2), `suspend`: as (1), and D (paraphrase) completes while the chain's last question is open — D is named before B runs",
    o: {}, bound: 2, dAt: 1,
    setup: async (w) => { await killedTwin(w, 'A', 'order 42'); await completedTwin(w, 'C', 'order 0042'); return ['A', 'C']; },
  },
  {
    name: "O1 (3), `suspend`: X (B's identity, another channel) dead in its body, C (paraphrase) completed in this conversation",
    o: { channel: 'chat' }, bound: 1,
    setup: async (w) => {
      await killedTwin(w, 'X', 'ORDER 42', other);
      await completedTwin(w, 'C', 'Order 0042', { channel: 'chat' });
      return ['X', 'C'];
    },
  },
  {
    name: "O1 (4), `suspend` without the semantic layer: X completed in another channel, A (B's exact arguments) dead in its body",
    o: { policy: 'suspend-nosem', channel: 'chat' }, bound: 1,
    setup: async (w) => {
      await completedTwin(w, 'X', 'ORDER 42', { policy: 'suspend-nosem', ...other });
      await killedTwin(w, 'A', 'order 42', { policy: 'suspend-nosem', channel: 'chat' });
      return ['X', 'A'];
    },
  },
];

for (const kind of KINDS) {
  describe.skipIf(skipKind(kind))(`an approval reads every twin the person has seen (${kind})`, () => {
    for (const cell of CELLS) {
      it(`K12-35 ${cell.name}: B runs exactly once; every question has a new identity and the growing list`, T, async () => {
        const w = await orderWorld(kind);
        const twins = await cell.setup(w);
        const B = { ...base, ...cell.o, runId: 'B', ref: 'order 42', body: 'ok' };
        let r: any = await oturn(w, B);
        let q = qidOf(r);
        const trail: string[] = [];
        expect(q, `setup: B is asked: ${briefR(r)}`).toBeTruthy();
        let stored = await openQuestionOf(w, 'B');
        trail.push(`b1 ${q} list=${show(stored?.list)} "${reasonOfR(r).slice(0, 140)}"`);
        expect(stored?.toolCallId, `B's first question is the one stored:\n${trail.join('\n')}`).toBe(q);
        expect(stored?.list?.length, `B's first question carries the twin it names:\n${trail.join('\n')}`).toBeGreaterThan(0);
        const seen: string[] = [q!];
        let list = stored!.list!;
        let reasks = 0;
        let lastAnswered = list;
        for (let i = 0; i < MAX_APPROVALS; i++) {
          if (cell.dAt === i) {
            await completedTwin(w, 'D', 'ORDER 0042 ');
            twins.push('D');
            trail.push(`D completed while ${q} was open`);
          }
          lastAnswered = list;
          r = await oturn(w, { ...B, start: false, approvals: { [q!]: true } });
          trail.push(`approve ${q} -> ran=${ranOf(r)} next=${qidOf(r) ?? '-'} "${reasonOfR(r).slice(0, 140)}" ${ranOf(r) || qidOf(r) ? '' : briefR(r)} effects=${effectRuns(w).join(',')}`);
          if (ranOf(r)) break;
          expect(count(w, 'B'), `B's effect landed though the turn did not finish:\n${trail.join('\n')}`).toBe(0);
          const next = qidOf(r);
          expect(next, `the approval neither ran B nor asked a new question (Y2: refused under \`block\`):\n${trail.join('\n')}`).toBeTruthy();
          // K12-2/K12-9: every question asked again has a new identity.
          expect(seen, `the question asked again reuses an earlier question's identity (K12-2):\n${trail.join('\n')}`).not.toContain(next);
          stored = await openQuestionOf(w, 'B');
          trail.push(`  stored ${stored?.toolCallId} kind=${stored?.kind ?? '-'} twin=${stored?.twin ?? '-'} list=${show(stored?.list)}`);
          expect(stored?.toolCallId, `the open question is the one returned:\n${trail.join('\n')}`).toBe(next);
          // K12-35: the question carries the cumulative list, and the list only grows.
          expect(stored?.list, `the question asked again carries no list:\n${trail.join('\n')}`).toBeDefined();
          const ids = stored!.list!.map((t) => t.id);
          for (const t of list) expect(ids, `the list lost a twin an earlier question named (${t.id}):\n${trail.join('\n')}`).toContain(t.id);
          // K12-34/K12-35: a question is written only for a twin not listed yet, or a listed one whose state worsened.
          const grew = stored!.list!.some((t) => !list.some((p) => p.id === t.id));
          const worsened = stored!.list!.some((t) => t.state === 'completed' && list.some((p) => p.id === t.id && p.state !== 'completed'));
          expect(grew || worsened, `the question only re-names a twin already listed, unchanged:\n${trail.join('\n')}`).toBe(true);
          seen.push(next!); reasks++; q = next; list = stored!.list!;
          // K12-2/K12-17: an approval of any earlier question answers nothing now.
          for (const old of seen.slice(0, -1)) {
            const s = await oturn(w, { ...B, start: false, approvals: { [old]: true } });
            trail.push(`  re-send approval of ${old} -> ran=${ranOf(s)} next=${qidOf(s) ?? '-'}`);
            expect(ranOf(s), `an approval of an earlier question (${old}) ran B:\n${trail.join('\n')}`).toBe(false);
            expect(count(w, 'B'), `an approval of an earlier question (${old}) landed B's effect:\n${trail.join('\n')}`).toBe(0);
            expect(qidOf(s), `an approval of an earlier question (${old}) changed the open question:\n${trail.join('\n')}`).toBe(q);
          }
        }
        const log = trail.join('\n');
        console.log(`[${kind}] ${cell.name}\n${log}`);
        expect(ranOf(r), `B never ran though the person approved every question:\n${log}`).toBe(true);
        expect(r.result?.ok, `B's run finished without an error:\n${log}`).toBe(true);
        expect(count(w, 'B'), `B's effect count:\n${log}`).toBe(1);
        expect(await openQuestionOf(w, 'B'), `B's question is closed:\n${log}`).toBeUndefined();
        expect(reasks, `the chain is bounded (one re-ask per twin the first question did not name):\n${log}`).toBeLessThanOrEqual(cell.bound);
        // "The call runs once the person has seen them all": the question whose approval ran B lists every twin.
        const named = new Set(lastAnswered.map(runOfListed));
        for (const t of twins) expect(named.has(t), `B ran on a question whose list does not name twin ${t}:\n${log}`).toBe(true);
        for (const t of twins) expect(count(w, t), `twin ${t} landed once`).toBe(1);
        if (cell.dAt !== undefined) {
          const dQuestion = trail.findIndex((l) => l.startsWith('D completed'));
          expect(trail.slice(dQuestion + 1).find((l) => l.startsWith('approve')) ?? '', `the approval after D appeared re-asks with the duplicate warning, naming D:\n${log}`).toMatch(COMPLETED);
          expect(effectRuns(w).indexOf('D'), 'D landed before B').toBeLessThan(effectRuns(w).indexOf('B'));
        }
      });
    }
  });
}
