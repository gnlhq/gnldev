// K-12 K12-36 (the K12-35 implementer's open question): STANDING DOWN APPLIES ONLY TO TWINS THE PERSON HAS SEEN.
//
// An approval whose question chain lists an UNFINISHED twin stands down from the in-flight arbitration: the person was told the
// same work may still be unfinished. Before the ruling, that stand-down skipped the duplicate claim (`claimDup`) altogether. So
// under `block`, a NEW identical twin E that started after the last question, passed its own claim and stopped in its body
// (its holder SIGKILLed) was never shown to the person — `twinVerdict` leaves identical in-flight work under `block` to the
// claim — and the claim did not run: B ran beside E. That is the release-audit E5 shape (two executions under `block`).
//
// The ruling: `claimDup` always runs. A claim lost to a holder IN the seen list leaves the approval standing; a claim lost to
// any other holder meets the existing `block` / `suspend` refusal.
//
// The cells (one process per turn; twins dead in their body by SIGKILL; the person approves every question B is shown):
//   1  `block`. A listed unfinished twin, then E (B's exact arguments, never shown to the person) passes its claim and dies in
//      its body BEFORE the approval of the question that lists it. The approval must not run B beside E: B's effect count is 0
//      and the outcome is the `block` refusal or a new question naming E (which one is logged; the ruling says the refusal).
//   2  The same under `suspend` (with and without the semantic layer): B does not run before a question names E.
//   3  Guard: the lost claim's holder IS in the seen list (the plain K12-16 cell, and the K12-35 Y2 chain): the approval runs B
//      exactly once.
//   4  A LIVE unlisted identical twin (its holder in its body) refuses / asks: with no listed unfinished twin it is a guard (as
//      before the ruling); with one it is the K12-36 cell itself (the stand-down skipped the claim over live work too).
//
// Three shapes of "a listed unfinished twin, and E holds the claim":
//   window  A (B's exact arguments) dead in its body is the twin B's question names; the duplicate policy's `ttlMs` window lets
//           E take A's stale marker once it is older than the window (attempt.ts `windowExpired`). E has no confirm.
//   chain   the K12-35 Y2 chain: X ('ORDER 42') completed in another channel and A dead; b1 names A, ~q2 names X; E as in
//           `window`, while ~q2 is open. The question approved is a LATER chain question that lists A as unfinished.
//   xid     X (B's business identity, another channel) dead in its body is the twin B's question names; E (B's exact
//           arguments, this conversation) is asked about X, approved, and dies in its body. A free marker: E's claim wins
//           (after the ruling; before it, E's own approval stood down and skipped the claim too).
//
// The direct door (`resumeRun` with the approvals map). SQLite always; Postgres with GNL_PG_URL; MySQL with GNL_MYSQL_URL.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, afterAll } from 'vitest';
import { KINDS, skipKind, orderWorld, oturn, effectRuns, ranOf, qidOf, reasonOfR, briefR, runOrderCleanups, openQuestionOf, dupMarkersOf, untilFileO, type OWorld, type ListedTwin } from './semantic-in-doubt/order-harness.js';

afterAll(runOrderCleanups, 120_000);
const T = { timeout: 900_000 };
const THREAD = 'th-k1236';
const base = { threadId: THREAD, resourceId: 'u-k1236', confirm: true };
const other = { threadId: 'th-other', channel: 'batch' };
/** The duplicate window of the `window` and `chain` shapes: E's claim and B's approval fall well inside it; A ages past it. */
const WINDOW_MS = 20_000;
const MAX_APPROVALS = 5;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const count = (w: OWorld, id: string) => effectRuns(w).filter((r) => r === id).length;
const runOfListed = (t: ListedTwin) => t.id.split('/')[0]!;
const show = (l?: ListedTwin[]) => (l ? `[${l.map((t) => `${t.id}:${t.state}`).join(' ')}]` : '(no list)');
const isRefusal = (r: any) => r?.result?.ok === false && /DuplicateSideEffect/.test(`${r.result.name} ${r.result.code} ${r.result.message}`);

/** A twin whose body ran and died (SIGKILL): its effect landed, its outcome is open, its holder dead. */
async function killedTwin(w: OWorld, runId: string, ref: string, o: Record<string, unknown> = {}) {
  let r: any = await oturn(w, { ...base, ...o, runId, ref, body: o.confirm === false ? 'die-after-effect' : 'ok' });
  for (let i = 0; i < 6 && qidOf(r); i++) r = await oturn(w, { ...base, ...o, runId, ref, body: 'die-after-effect', start: false, approvals: { [qidOf(r)!]: true } });
  expect(r.signal, `setup: ${runId} died in its body: ${briefR(r)}`).toBe('SIGKILL');
}
/** A twin approved at every question it is shown, until it completes. */
async function completedTwin(w: OWorld, runId: string, ref: string, o: Record<string, unknown> = {}) {
  let r: any = await oturn(w, { ...base, ...o, runId, ref, body: 'ok' });
  for (let i = 0; i < 6 && qidOf(r); i++) r = await oturn(w, { ...base, ...o, runId, ref, body: 'ok', start: false, approvals: { [qidOf(r)!]: true } });
  expect(ranOf(r), `setup: ${runId} completed: ${briefR(r)}`).toBe(true);
}
/** E in its body, holding: resolves once its effect landed; `release()` lets it finish. */
async function heldTwin(w: OWorld, runId: string, ref: string, o: Record<string, unknown>) {
  const ready = join(w.dir, `${runId}-ready`); const release = join(w.dir, `${runId}-release`);
  const turn = (extra: Record<string, unknown>) => oturn(w, { ...base, ...o, runId, ref, body: 'hold', holdReady: ready, holdRelease: release, ...extra });
  let done: Promise<any>;
  if (o.confirm === false) done = turn({});
  else {
    const r: any = await oturn(w, { ...base, ...o, runId, ref, body: 'ok' });
    expect(qidOf(r), `setup: ${runId} is asked before it holds: ${briefR(r)}`).toBeTruthy();
    done = turn({ start: false, approvals: { [qidOf(r)!]: true } });
  }
  const exited = done.then((r) => { exitedEarly = r; return r; });
  let exitedEarly: any;
  await Promise.race([untilFileO(ready), exited.then(() => { throw new Error(`setup: ${runId} never held: ${briefR(exitedEarly)}`); })]);
  return { release: async () => { writeFileSync(release, ''); return exited; } };
}

type Shape = 'window' | 'chain' | 'xid';
type Policy = 'block' | 'suspend-nosem' | 'suspend';
const optsOf = (p: Policy, shape: Shape) => ({ ...(p === 'suspend' ? {} : { policy: p }), channel: 'chat', ...(shape === 'xid' ? {} : { dupTtlMs: WINDOW_MS }) });

/** The twins present before B is asked, by shape; `eAt`: the position in B's chain whose approval E precedes. */
async function setupShape(w: OWorld, shape: Shape, p: Policy): Promise<{ twins: string[]; listed: string; eAt: number; aDiedAt: number }> {
  const o = optsOf(p, shape);
  if (shape === 'window') { await killedTwin(w, 'A', 'order 42', o); return { twins: ['A'], listed: 'A', eAt: 0, aDiedAt: Date.now() }; }
  if (shape === 'chain') {
    await completedTwin(w, 'X', 'ORDER 42', { ...o, ...other });
    await killedTwin(w, 'A', 'order 42', o);
    return { twins: ['X', 'A'], listed: 'A', eAt: 1, aDiedAt: Date.now() };
  }
  await killedTwin(w, 'X', 'ORDER 42', { ...o, ...other });
  return { twins: ['X'], listed: 'X', eAt: 0, aDiedAt: Date.now() };
}

/** E: B's exact arguments in B's conversation, started after B's last question; `window`/`chain` without confirm, `xid` asked about X and approved. */
const eOpts = (p: Policy, shape: Shape) => ({ ...optsOf(p, shape), ...(shape === 'xid' ? {} : { confirm: false }) });

interface Walk { trail: string[]; q: string; list: ListedTwin[]; r: any }
/** B asked, then its chain approved up to (not including) position `upTo`; every step logged. */
async function walkTo(w: OWorld, B: Record<string, unknown>, upTo: number): Promise<Walk> {
  const trail: string[] = [];
  let r: any = await oturn(w, B);
  let q = qidOf(r);
  expect(q, `setup: B is asked: ${briefR(r)}`).toBeTruthy();
  let stored = await openQuestionOf(w, 'B');
  trail.push(`b1 ${q} list=${show(stored?.list)} "${reasonOfR(r).slice(0, 140)}"`);
  for (let i = 0; i < upTo; i++) {
    r = await oturn(w, { ...B, start: false, approvals: { [q!]: true } });
    trail.push(`approve ${q} -> ran=${ranOf(r)} next=${qidOf(r) ?? '-'} "${reasonOfR(r).slice(0, 140)}"`);
    expect(qidOf(r), `setup: the chain asks again before E:\n${trail.join('\n')}`).toBeTruthy();
    q = qidOf(r); stored = await openQuestionOf(w, 'B');
    trail.push(`  stored ${stored?.toolCallId} list=${show(stored?.list)}`);
  }
  return { trail, q: q!, list: stored?.list ?? [], r };
}

const SHAPES: Array<{ shape: Shape; policies: Policy[] }> = [
  { shape: 'window', policies: ['block', 'suspend-nosem', 'suspend'] },
  { shape: 'chain', policies: ['block', 'suspend-nosem'] },
  { shape: 'xid', policies: ['block', 'suspend-nosem', 'suspend'] },
];

for (const kind of KINDS) {
  describe.skipIf(skipKind(kind))(`K12-36: an approval never runs beside a twin the person has not seen (${kind})`, () => {
    for (const { shape, policies } of SHAPES) for (const p of policies) {
      it(`K12-36 ${p}, ${shape}: E (B's exact arguments, never shown) passes its claim and dies in its body before the approval; B does not run beside E`, T, async () => {
        const w = await orderWorld(kind);
        const s = await setupShape(w, shape, p);
        const B = { ...base, ...optsOf(p, shape), runId: 'B', ref: 'order 42', body: 'ok' };
        const walk = await walkTo(w, B, s.eAt);
        const { trail } = walk;
        expect(walk.list.map(runOfListed), `setup: the question about to be approved lists ${s.listed} as unfinished:\n${trail.join('\n')}`).toContain(s.listed);
        expect(walk.list.find((t) => runOfListed(t) === s.listed)?.state, `setup: ${s.listed} is listed unfinished:\n${trail.join('\n')}`).toBe('in-flight');
        // `window`/`chain`: A's marker ages past the window, so E can take it (A's holder is dead: no one else could).
        if (shape !== 'xid') await sleep(Math.max(0, s.aDiedAt + WINDOW_MS + 1_500 - Date.now()));
        await killedTwin(w, 'E', 'order 42', eOpts(p, shape));
        expect(count(w, 'E'), `setup: E's body ran (its effect landed)`).toBe(1);
        trail.push(`E died in its body; markers ${JSON.stringify(await dupMarkersOf(w, THREAD))}`);
        expect(walk.list.map(runOfListed), `setup: E was never shown to the person`).not.toContain('E');

        // THE APPROVAL of the question that lists the unfinished twin.
        let q = walk.q; let list = walk.list; let lastAnswered = list;
        let r: any = await oturn(w, { ...B, start: false, approvals: { [q]: true } });
        trail.push(`approve ${q} -> ran=${ranOf(r)} next=${qidOf(r) ?? '-'} refusal=${isRefusal(r)} "${reasonOfR(r).slice(0, 140)}" ${ranOf(r) || qidOf(r) ? '' : briefR(r)} effects=${effectRuns(w).join(',')}`);
        expect(count(w, 'B'), `K12-36: B ran beside E, a twin the person never saw (effects=${effectRuns(w).join(',')}):\n${trail.join('\n')}`).toBe(0);
        expect(ranOf(r), `K12-36: B's approval ran B beside E:\n${trail.join('\n')}`).toBe(false);
        const outcome = isRefusal(r) ? 'block refusal' : qidOf(r) ? 'a new question' : `neither (${briefR(r)})`;
        trail.push(`  outcome: ${outcome}`);
        expect(outcome === 'block refusal' || outcome === 'a new question', `the approval neither refused nor asked:\n${trail.join('\n')}`).toBe(true);
        if (p === 'block' && outcome === 'block refusal') {
          console.log(`[${kind}] ${p}, ${shape}\n${trail.join('\n')}`);
          expect(count(w, 'B'), 'B never ran').toBe(0);
          return;
        }
        // A new question: it names E (E is not passed silently); then the person approves on, and B runs only after seeing E.
        for (let i = 0; i < MAX_APPROVALS && qidOf(r); i++) {
          const stored = await openQuestionOf(w, 'B');
          trail.push(`  stored ${stored?.toolCallId} kind=${stored?.kind ?? '-'} list=${show(stored?.list)}`);
          expect(stored?.toolCallId, `the open question is the one returned:\n${trail.join('\n')}`).toBe(qidOf(r));
          q = qidOf(r)!; list = stored?.list ?? [];
          lastAnswered = list;
          r = await oturn(w, { ...B, start: false, approvals: { [q]: true } });
          trail.push(`approve ${q} -> ran=${ranOf(r)} next=${qidOf(r) ?? '-'} refusal=${isRefusal(r)} "${reasonOfR(r).slice(0, 140)}" effects=${effectRuns(w).join(',')}`);
          if (!ranOf(r)) expect(count(w, 'B'), `B's effect landed though its turn did not finish:\n${trail.join('\n')}`).toBe(0);
        }
        const log = trail.join('\n');
        console.log(`[${kind}] ${p}, ${shape}\n${log}`);
        expect(count(w, 'B'), `B's effect count:\n${log}`).toBeLessThanOrEqual(1);
        if (count(w, 'B') === 1) expect(lastAnswered.map(runOfListed), `B ran on a question whose list does not name E:\n${log}`).toContain('E');
        if (p !== 'block') expect(ranOf(r), `under \`suspend\`, B runs once the person has seen E:\n${log}`).toBe(true);
      });
    }

    // 3. Guard: the lost claim's holder IS in the seen list — the approval stands and runs B exactly once.
    const GUARDS: Array<{ name: string; p: Policy; setup(w: OWorld, o: Record<string, unknown>): Promise<string[]> }> = [
      { name: 'K12-16 plain, `block`: A (B\'s exact arguments) dead in its body, listed', p: 'block', setup: async (w, o) => { await killedTwin(w, 'A', 'order 42', o); return ['A']; } },
      { name: 'K12-16 plain, `suspend` without the semantic layer: A dead, listed', p: 'suspend-nosem', setup: async (w, o) => { await killedTwin(w, 'A', 'order 42', o); return ['A']; } },
      { name: 'K12-16 plain, `suspend`: A dead, listed', p: 'suspend', setup: async (w, o) => { await killedTwin(w, 'A', 'order 42', o); return ['A']; } },
      {
        name: 'K12-35 Y2, `block`: X completed in another channel, A dead; ~q2 lists A unfinished', p: 'block',
        setup: async (w, o) => { await completedTwin(w, 'X', 'ORDER 42', { ...o, ...other }); await killedTwin(w, 'A', 'order 42', o); return ['X', 'A']; },
      },
      {
        name: 'K12-35 Y2, `suspend` without the semantic layer: X completed in another channel, A dead', p: 'suspend-nosem',
        setup: async (w, o) => { await completedTwin(w, 'X', 'ORDER 42', { ...o, ...other }); await killedTwin(w, 'A', 'order 42', o); return ['X', 'A']; },
      },
    ];
    for (const g of GUARDS) {
      it(`K12-36 guard (3) ${g.name}: the approval runs B exactly once`, T, async () => {
        const w = await orderWorld(kind);
        const o = { ...(g.p === 'suspend' ? {} : { policy: g.p }), channel: 'chat' };
        const twins = await g.setup(w, o);
        const B = { ...base, ...o, runId: 'B', ref: 'order 42', body: 'ok' };
        const walk = await walkTo(w, B, 0);
        const { trail } = walk;
        let q = walk.q; let r: any; let lastAnswered = walk.list;
        for (let i = 0; i < MAX_APPROVALS; i++) {
          lastAnswered = (await openQuestionOf(w, 'B'))?.list ?? [];
          r = await oturn(w, { ...B, start: false, approvals: { [q]: true } });
          trail.push(`approve ${q} -> ran=${ranOf(r)} next=${qidOf(r) ?? '-'} refusal=${isRefusal(r)} "${reasonOfR(r).slice(0, 140)}" ${ranOf(r) || qidOf(r) ? '' : briefR(r)}`);
          if (ranOf(r) || !qidOf(r)) break;
          q = qidOf(r)!;
        }
        const log = trail.join('\n');
        console.log(`[${kind}] guard ${g.name}\n${log}`);
        expect(ranOf(r), `B never ran though the person approved every question:\n${log}`).toBe(true);
        expect(r.result?.ok, `B's run finished without an error:\n${log}`).toBe(true);
        expect(count(w, 'B'), `B's effect count:\n${log}`).toBe(1);
        for (const t of twins) expect(lastAnswered.map(runOfListed), `B ran on a question whose list does not name ${t}:\n${log}`).toContain(t);
      });
    }

    // 4. Guard: a LIVE unlisted identical twin E (its holder in its body) — the approval refuses (`block`) or asks (`suspend`).
    const LIVE: Array<{ name: string; p: Policy; listed: boolean; shape?: Shape }> = [
      { name: '`block`, no listed twin (B\'s plain confirm)', p: 'block', listed: false },
      { name: '`suspend` without the semantic layer, no listed twin', p: 'suspend-nosem', listed: false },
      { name: '`block`, A listed unfinished (window)', p: 'block', listed: true, shape: 'window' },
      { name: '`suspend` without the semantic layer, A listed unfinished (window)', p: 'suspend-nosem', listed: true, shape: 'window' },
      { name: '`block`, X listed unfinished (xid)', p: 'block', listed: true, shape: 'xid' },
      { name: '`suspend` without the semantic layer, X listed unfinished (xid)', p: 'suspend-nosem', listed: true, shape: 'xid' },
    ];
    for (const l of LIVE) {
      it(`K12-36 ${l.listed ? '(4, live twin, a listed unfinished twin)' : 'guard (4)'} ${l.name}: a live unlisted identical twin E still refuses or asks; B does not run`, T, async () => {
        const w = await orderWorld(kind);
        const shape = l.shape ?? 'xid';
        const o = optsOf(l.p, shape);
        const s = l.listed ? await setupShape(w, shape, l.p) : undefined;
        const B = { ...base, ...o, runId: 'B', ref: 'order 42', body: 'ok' };
        const walk = await walkTo(w, B, s?.eAt ?? 0);
        const { trail } = walk;
        if (s) expect(walk.list.map(runOfListed), `setup: the question lists ${s.listed}:\n${trail.join('\n')}`).toContain(s.listed);
        else expect(walk.list.length, `setup: B's first question names no twin:\n${trail.join('\n')}`).toBe(0);
        if (s && shape !== 'xid') await sleep(Math.max(0, s.aDiedAt + WINDOW_MS + 1_500 - Date.now()));
        const e = await heldTwin(w, 'E', 'order 42', eOpts(l.p, shape));
        try {
          trail.push(`E holds in its body; markers ${JSON.stringify(await dupMarkersOf(w, THREAD))}`);
          const r: any = await oturn(w, { ...B, start: false, approvals: { [walk.q]: true } });
          const outcome = isRefusal(r) ? 'block refusal' : qidOf(r) ? 'a new question' : ranOf(r) ? 'B ran' : `neither (${briefR(r)})`;
          trail.push(`approve ${walk.q} -> ran=${ranOf(r)} next=${qidOf(r) ?? '-'} outcome=${outcome} "${reasonOfR(r).slice(0, 160)}" effects=${effectRuns(w).join(',')}`);
          const stored = await openQuestionOf(w, 'B');
          if (qidOf(r)) trail.push(`  stored ${stored?.toolCallId} kind=${stored?.kind ?? '-'} list=${show(stored?.list)}`);
          const log = trail.join('\n');
          console.log(`[${kind}] live ${l.name}\n${log}`);
          expect(count(w, 'B'), `B ran beside a LIVE twin E:\n${log}`).toBe(0);
          expect(ranOf(r), `B's approval ran B beside a live twin:\n${log}`).toBe(false);
          if (l.p === 'block') expect(outcome === 'block refusal' || outcome === 'a new question', `under \`block\`: refused or asked:\n${log}`).toBe(true);
          else {
            expect(outcome, `under \`suspend\`: asked again:\n${log}`).toBe('a new question');
            expect(stored?.list?.map(runOfListed), `the new question names E:\n${log}`).toContain('E');
            expect(reasonOfR(r), `the question says E is running right now (K12-14/K12-21):\n${log}`).toMatch(/is running right now/i);
          }
        } finally { await e.release(); }
      });
    }
  });
}
