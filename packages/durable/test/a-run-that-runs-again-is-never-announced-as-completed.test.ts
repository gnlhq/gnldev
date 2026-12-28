// PROMISE A: nobody (the end hook, `onComplete`, a follower's status event) is ever told `completed` for a run that has not
// completed, and such a run is continued to its real end, its tool bodies running once.
// The shape that broke it: a launch whose first attempt FAILS (the engine records the failure and the run's ending, owed by
// the process executing it), catches the failure and runs the SAME id again; the process is gone during the second attempt.
// The process that takes the ending over found a run whose outcome said `running`, and told it `completed`.
// Every store leg of the harness (SQLite always; the servers when their URL is set, visibly skipped otherwise).
// Order is set by gates the test opens; the only waits are polls for a state, never a duration.
import { describe, expect, afterEach, vi, beforeAll } from 'vitest';
import { tool } from 'ai';
import { z } from 'zod';
import { DetachedRuns, streamDurable, claimRunOwner, user, readRunEvents, pendingWork, installProcessLiveness, readRunOutcome, type Journal, type ProcessLiveness } from '../src/index.js';
import { journalBridge } from '../src/store/views.js';
import { scopeOf } from '../src/store-scope.js';
import { releaseHold } from '../src/liveness.js';
import { unbindLiveness } from '../src/process-liveness.js';
import { execRowOf } from './fixtures/exec-store.js';
import { hookCalls } from './fixtures/hook-writes.js';
import { LEGS, legIt, type Leg } from './store/harness.js';
import { textOf } from './detached/models.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c().catch(() => undefined); installProcessLiveness(undefined); });

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
type Step = 'fail' | 'tool' | 'text';

/** A model whose call number n does `plan[n - 1]` (the last repeats); a gate holds a call until the test opens it. */
function scripted(plan: Step[]) {
  const counter = { calls: 0 };
  const gates = new Map<number, { reached: Promise<void>; open: () => void }>();
  const reachedOf = new Map<number, () => void>();
  const gateAt = (n: number) => {
    let open!: () => void; const held = new Promise<void>((r) => { open = r; });
    let reached!: () => void; const at = new Promise<void>((r) => { reached = r; });
    gates.set(n, { reached: at, open }); reachedOf.set(n, reached);
    return { reached: at, open, held };
  };
  const held = new Map<number, Promise<void>>();
  const gate = (n: number) => { const g = gateAt(n); held.set(n, g.held); return { reached: g.reached, open: g.open }; };
  const model: any = {
    specificationVersion: 'v3', provider: 'scripted', modelId: 'm', supportedUrls: {},
    doGenerate: async () => { throw new Error('stream only'); },
    doStream: async () => {
      const n = ++counter.calls;
      reachedOf.get(n)?.();
      await held.get(n);
      const what = plan[Math.min(n, plan.length) - 1]!;
      if (what === 'fail') throw new Error(`the provider failed (call ${n})`);
      return { stream: new ReadableStream({ start(c) {
        c.enqueue({ type: 'stream-start', warnings: [] });
        if (what === 'tool') {
          c.enqueue({ type: 'tool-call', toolCallId: `call-${n}`, toolName: 'lookup', input: JSON.stringify({ q: 'x' }) });
          c.enqueue({ type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage });
        } else {
          c.enqueue({ type: 'text-start', id: 't' }); c.enqueue({ type: 'text-delta', id: 't', delta: 'done' }); c.enqueue({ type: 'text-end', id: 't' });
          c.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage });
        }
        c.close();
      } }) };
    },
  };
  return { model, counter, gate };
}

const alive = new Set<string>();
const liveness = (id: string): ProcessLiveness => { alive.add(id); return { id, isAlive: async (o) => alive.has(o), confirm: async () => alive.has(id), close: async () => { alive.delete(id); } }; };
let seq = 0;
const unique = () => `${Date.now().toString(36)}${(seq++).toString(36)}`;

/**
 * A SLOW STORE, as a server is: the calls a holder's delivery of an ending makes (the read before its notice, its finish, its give-back)
 * answer later than a test's own polling. It is a simulated latency, not a wait the cells rely on: what they rely on is ORDER (they wait
 * for the delivery they need to have happened, by its own call being made).
 */
const SLOW_CALLS = new Set(['endings.readCompletion', 'endings.finishEnding', 'endings.giveBackEnding']);
const SLOW_MS = 40;

async function world(leg: Leg, slow = false) {
  const t = await leg.fresh();
  const store = await t.open();
  cleanups.push(() => store.close());
  const journal = journalBridge(store) as unknown as Journal;
  // A slow store (see SLOW_CALLS): what a server leaves in flight (a notice on its way, a finish not yet written) is in flight here too.
  // ONE hook for the store's calls (a second hook on the same call is passed over by the first: hook-writes.ts `inside`): the slow store's
  // latency, then the swallowing of a finish. It is installed once, when a cell first needs either.
  const swallow = { on: false, n: 0 };
  /** What the store answered to every takeover (`<call>:<outcome>`, by run): a sweep that meets a row locked answers `skipped` (SKIP LOCKED). */
  const takeovers: Array<{ runId: unknown; answer: string }> = [];
  /** A test's own `skipped` answers for the next takeovers (they are what a locked row answers; the store is not asked). */
  const injected = { left: 0 };
  let hooked = false;
  /** Every store call the hook saw, in order (a cell can wait for the store to have been asked, never for a duration). */
  const storeCalls: string[] = [];
  const hookOnce = async () => {
    if (hooked) return; hooked = true;
    await hookCalls(journal, async (c, next) => {
      if (c.source === 'store') storeCalls.push(c.name);
      if (slow && c.source === 'store' && SLOW_CALLS.has(c.name)) await new Promise<void>((r) => setTimeout(r, SLOW_MS));
      if (c.source === 'store' && c.name === 'endings.finishEnding' && swallow.on) { swallow.n++; return 'cleared'; }
      if (c.source === 'store' && (c.name === 'endings.takeOverEnding' || c.name === 'steps.takeOver')) {
        if (injected.left > 0) { injected.left--; takeovers.push({ runId: c.input?.runId, answer: `${c.name}:skipped` }); return { outcome: 'skipped' }; }
        const out = (await next()) as { outcome?: string } | undefined;
        takeovers.push({ runId: c.input?.runId, answer: `${c.name}:${out?.outcome}` });
        return out;
      }
      return next();
    }, { scopeOf });
  };
  const slowDown = hookOnce;
  const takeoversOf = (runId: string) => takeovers.filter((t) => t.runId === runId).map((t) => t.answer);
  /**
   * The sweeps the takeover of the run takes. The execution that held the record ran its failed run AGAIN itself, so its record went back to
   * `running` (nothing owed): the next sweep after its death takes the run over as any other: ONE sweep, plus one for every `skipped` answer, and
   * the store answers `steps.takeOver:taken` and nothing else (no `takeOverEnding` at all). Held exactly.
   */
  const expectSweeps = (sweeps: number, told: readonly string[], answered: readonly string[]) => {
    const others = answered.filter((a) => !a.endsWith(':skipped'));
    const detail = `answers ${JSON.stringify(answered)}; told ${JSON.stringify(told)}`;
    expect(others, `apart from \`skipped\`, the store answered the takeover and nothing else (${detail})`).toEqual(['steps.takeOver:taken']);
    expect(sweeps, `one sweep, plus one for every \`skipped\` answer (${detail})`).toBe(1 + (answered.length - others.length));
  };
  const status = async (runId: string) => (await readRunOutcome(journal, runId))?.status;
  const told: string[] = [];
  /** A gate in a notice's delivery: `entered` is called when one is being delivered, `held` is awaited before it is told. */
  const noticeHold: { held?: Promise<void>; entered?: () => void } = {};
  /** `<who> completed while <the outcome the store held at that moment>`: a notice is judged when it is told, not later. */
  const falseTellings: string[] = [];
  const effects = { n: 0 };
  /** A gate inside the tool body: `held` is awaited by `execute`, `entered` is called when a body has begun. */
  const toolHold: { held?: Promise<void>; entered?: () => void } = {};
  const lookup = tool({ description: 'reads', inputSchema: z.object({ q: z.string() }), execute: async () => { effects.n++; toolHold.entered?.(); await toolHold.held; return 'found it'; } });
  const instance = (name: string, resume: () => (signal: AbortSignal) => Promise<any>) => {
    const id = `${name}-${unique()}`;
    unbindLiveness(journal); // a store has one liveness at a time: the process that takes over is another's
    const runs = new DetachedRuns({ journal, liveness: liveness(id), sweepMs: 0, resume: resume as never, onComplete: async (c) => { noticeHold.entered?.(); await noticeHold.held; const held = await status(c.runId); told.push(`${name} ${c.state}`); if (c.state === 'completed' && held !== 'completed') falseTellings.push(`${name} completed while the store says ${held}`); } });
    cleanups.push(async () => { alive.delete(id); await runs.close(); });
    // A killed process's holds go with it; one store object keeps this process's hold registry, so P's hold ends as its death would.
    const die = async () => { alive.delete(id); const sc = await scopeOf(journal, 'test'); for (const r of await sc.store.reads.readExecutions({ via: sc.at.via })) if (r.holderProcessId === id) releaseHold(r.holderHoldId, journal); };
    return { runs, id, die };
  };
  const args = (runId: string, model: unknown, signal: AbortSignal, extra: object = {}) => ({ journal, runId, model, tools: { lookup }, prompt: 'go', resourceId: 'alice', abortSignal: signal, ...extra });
  const run = (runId: string, model: unknown, signal: AbortSignal, extra: object = {}) => streamDurable(args(runId, model, signal, extra) as never) as Promise<any>;
  const drain = async (r: any) => { try { for await (const _ of r.fullStream) { /* to its end */ } } catch { /* a recorded failure */ } };
  const follow = async (runs: DetachedRuns, runId: string) => { const o: any[] = []; for await (const e of runs.follow({ runId })) o.push(e); return o; };
  const waitFor = (what: string, fn: () => Promise<boolean>) => vi.waitFor(async () => { if (!(await fn())) throw new Error(`not yet: ${what}`); }, { timeout: 30_000, interval: 20 });
  /** The host was never told `completed` for a run that had not completed (judged at the moment of telling). */
  const neverFalse = async (_runId?: string) => { expect(falseTellings, 'told completed for a run that has not completed').toEqual([]); };
  /** finishEnding swallowed (a holder that dies in its delivery), and counted: a set-up can wait for the delivery to have happened. */
  const swallowFinish = async () => { await hookOnce(); swallow.on = true; return swallow; };
  // ONE RULE FOR EVERY SWEEP THE CELLS MAKE. A sweep that meets a row another transaction holds is answered `skipped` by the store (SKIP LOCKED)
  // and the next sweep takes it: that is the design, and a sweep that took nothing is explained only by a `skipped` recorded for the run.
  /** One sweep of `runs`, with the takeover answers the store gave to it for the run. */
  const sweepOnce = async (runs: DetachedRuns, runId: string): Promise<{ took: number; answers: string[] }> => {
    const before = takeoversOf(runId).length;
    const took = await runs.sweep();
    return { took, answers: takeoversOf(runId).slice(before) };
  };
  const SWEEP_LIMIT = 60;
  const holds = (answers: readonly string[]) => answers.some((a) => a.endsWith(':skipped'));
  /**
   * Sweeps until one TAKES something. A sweep that took nothing must hold a recorded `skipped` for the run (the row is locked by another
   * transaction), else the cell is red at once with the answers and what was told. After a `skipped` the next sweep is made at the poll
   * interval of `waitFor`, until the lock is gone, within `waitFor`'s own bound: how long another transaction keeps a row is the store's
   * business, so the cell waits for the lock going away and not for a count of sweeps. A lock that never goes ends red with every answer.
   */
  const sweepUntilTaken = async (runs: DetachedRuns, runId: string, what: string) => {
    let sweeps = 0;
    let taken: { took: number; answers: string[]; sweeps: number } | undefined;
    let unexplained: Error | undefined;
    try {
      await vi.waitFor(async () => {
        const r = await sweepOnce(runs, runId);
        sweeps++;
        if (r.took >= 1) { taken = { ...r, sweeps }; return; }
        if (!holds(r.answers)) { unexplained = new Error(`${what}: sweep ${sweeps} took nothing and no takeover of the run was answered skipped (answers ${JSON.stringify(r.answers)}; told ${JSON.stringify(told)})`); return; }
        throw new Error('the row is still locked by another transaction');
      }, { timeout: 30_000, interval: 20 });
    } catch (e) {
      throw new Error(`${what}: no sweep took anything in ${sweeps} sweeps while the row stayed locked (${(e as Error).message}; answers ${JSON.stringify(takeoversOf(runId))}; told ${JSON.stringify(told)})`);
    }
    if (unexplained) throw unexplained;
    return taken!;
  };
  /** Sweeps that are expected to take or tell NOTHING: one counts only when its answers hold no `skipped` (a skipped one looked at nothing). Until `n` have counted. */
  const sweepCounted = async (runs: DetachedRuns, runId: string, n: number) => {
    const counted: Array<{ took: number; answers: string[] }> = [];
    for (let i = 0; i < SWEEP_LIMIT && counted.length < n; i++) {
      const r = await sweepOnce(runs, runId);
      if (!holds(r.answers)) counted.push(r);
    }
    if (counted.length < n) throw new Error(`only ${counted.length} of ${n} sweeps looked at the run without a skipped answer (answers ${JSON.stringify(takeoversOf(runId))}; told ${JSON.stringify(told)})`);
    return counted;
  };
  return { journal, storeCalls, told, effects, toolHold, noticeHold, neverFalse, swallowFinish, slowDown, injected, expectSweeps, takeoversOf, sweepUntilTaken, sweepCounted, instance, run, drain, status, follow, waitFor, claim: (runId: string) => claimRunOwner(journal as never, runId, user('alice')) };
}

for (const leg of LEGS) for (const slow of [false, true]) {
  describe(`a run that runs again is never announced as completed (${leg.name}${slow ? ', slow store' : ''})`, () => {
    // Cell 1 (and 1b: the store answers `skipped` once, as a locked row does)
    for (const skips of [0, 1]) legIt(leg, (skips ? '1b (one takeover answered skipped). ' : '1. ') + 'its first attempt fails, the launch runs the same id again, the process is gone during the second: the sweeps tell no `completed`, continue the run to its end, the tool runs once', async () => {
      const w = await world(leg, slow);
      const runId = `r-again-${unique()}`;
      await w.slowDown();
      const m = scripted(['fail', 'tool', 'tool', 'text']);
      const second = m.gate(2);
      const P = w.instance('P', () => { throw new Error('P does not resume'); });
      const launch = async (signal: AbortSignal) => {
        await w.drain(await w.run(runId, m.model, signal)); // the first attempt fails: its ending is recorded
        return w.run(runId, m.model, signal); // the same id again: held at its first model call
      };
      const started = P.runs.start({ runId, admit: () => w.claim(runId), launch: launch as never }).catch(() => undefined);
      await second.reached;
      expect(await w.status(runId), 'setup: the run is running again').not.toBe('failed');
      await P.die(); // the process is gone during the second attempt
      const B = w.instance('B', () => (signal) => w.run(runId, m.model, signal)); // another process, alive, from here
      // The sweeps until one takes the run (answers 1): the promise is how many that takes. What happens after is waited for, not counted.
      const answeredBefore = w.takeoversOf(runId).length; // P's own start is one of them: only the sweeps' are asked about
      w.injected.left = skips; // the next takeovers are answered `skipped`, as a locked row does
      let sweeps = 0;
      await w.waitFor('a sweep took the run', async () => { sweeps++; return (await B.runs.sweep()) >= 1; });
      const sweepsOfTheTakeover = sweeps;
      const answeredAtTheTakeover = w.takeoversOf(runId).slice(answeredBefore); // as they were when the takeover happened
      w.expectSweeps(sweepsOfTheTakeover, w.told, answeredAtTheTakeover);
      // Not counted: a run whose record was released (the execution stopped, which a store slow enough does to a run) is continued by a later sweep.
      let moreSweeps = 0;
      await w.waitFor('the run ended and was told', async () => { const done = (await w.status(runId)) === 'completed' && w.told.length > 0; if (!done) { moreSweeps++; await B.runs.sweep(); } return done; });
      await w.neverFalse();
      console.log(`[cell 1 ${leg.name}${slow ? ' slow' : ''}] sweeps to the takeover ${sweeps} (and ${moreSweeps} more until it ended); told ${JSON.stringify(w.told)}; model calls ${m.counter.calls}; tool runs ${w.effects.n}`);
      expect(w.told, 'told once, as completed, by the process that ended it').toEqual(['B completed']);
      expect(w.effects.n, 'the tool body ran once').toBe(1);
      // The last status event is written with the clear, after the notice: waited for by what it says.
      await w.waitFor('the reader\'s last status', async () => (await readRunEvents(w.journal, runId, 0)).filter((e) => e.kind === 'status').map((e: any) => e.data.state).at(-1) === 'completed');
      second.open(); await started;
    }, undefined, 120_000);

    // Cell 2 (and 2b)
    for (const skips of [0, 1]) legIt(leg, (skips ? '2b (one takeover answered skipped). ' : '2. ') + 'the same, and the second attempt fails after the takeover: `failed` is told, never `completed`', async () => {
      const w = await world(leg, slow);
      const runId = `r-again-fail-${unique()}`;
      await w.slowDown();
      const m = scripted(['fail', 'tool', 'tool', 'fail']);
      const second = m.gate(2);
      const P = w.instance('P', () => { throw new Error('P does not resume'); });
      const launch = async (signal: AbortSignal) => { await w.drain(await w.run(runId, m.model, signal)); return w.run(runId, m.model, signal); };
      const started = P.runs.start({ runId, admit: () => w.claim(runId), launch: launch as never }).catch(() => undefined);
      await second.reached;
      await P.die();
      const B = w.instance('B', () => (signal) => w.run(runId, m.model, signal));
      const answeredBefore = w.takeoversOf(runId).length; // P's own start is one of them: only the sweeps' are asked about
      w.injected.left = skips; // the next takeovers are answered `skipped`, as a locked row does
      let sweeps = 0;
      await w.waitFor('a sweep took the run', async () => { sweeps++; return (await B.runs.sweep()) >= 1; });
      const sweepsOfTheTakeover = sweeps;
      const answeredAtTheTakeover = w.takeoversOf(runId).slice(answeredBefore);
      let moreSweeps = 0;
      await w.waitFor('the run ended and was told', async () => { const done = (await w.status(runId)) === 'failed' && w.told.length > 0; if (!done) { moreSweeps++; await B.runs.sweep(); } return done; });
      await w.neverFalse();
      console.log(`[cell 2 ${leg.name}${slow ? ' slow' : ''}] sweeps to the takeover ${sweeps} (and ${moreSweeps} more until it ended); told ${JSON.stringify(w.told)}`);
      // What was told first, so that a red sweep count still shows it (it is also in the count's message).
      expect(w.told, 'told once, as failed, never completed').toEqual(['B failed']);
      w.expectSweeps(sweepsOfTheTakeover, w.told, answeredAtTheTakeover);
      expect(w.effects.n, 'the tool body ran once').toBe(1);
      second.open(); await started;
    }, undefined, 120_000);

    // Cell 3
    legIt(leg, '3. the second attempt stops at an approval question in the SAME process: the run is not told `completed`, still asks, and completes after the yes', async () => {
      const w = await world(leg, slow);
      const runId = `r-again-ask-${unique()}`;
      await w.slowDown();
      const m = scripted(['fail', 'tool', 'text']);
      const guard = () => ({ action: 'require-approval', reason: 'a human' });
      let P!: ReturnType<typeof w.instance>;
      const launchWith = (approvals?: Record<string, boolean>) => async (signal: AbortSignal) => {
        if (!approvals) await w.drain(await w.run(runId, m.model, signal, { guard })); // the first attempt fails
        return w.run(runId, m.model, signal, { guard, ...(approvals ? { approvals } : {}) });
      };
      P = w.instance('P', () => launchWith() as never);
      await P.runs.start({ runId, admit: () => w.claim(runId), launch: launchWith() as never });
      await w.waitFor('the run asks', async () => (await pendingWork(w.journal)).awaitingApproval.some((a) => a.runId === runId));
      await w.sweepCounted(P.runs, runId, 2); // two sweeps that looked at the run (none answered skipped): they told and took nothing
      await w.neverFalse(runId);
      expect(w.told.filter((x) => x.endsWith(' completed')), 'not told completed while it asks').toEqual([]);
      expect(w.effects.n, 'the tool has not run').toBe(0);
      const ask = (await pendingWork(w.journal)).awaitingApproval.find((a) => a.runId === runId)!;
      await P.runs.start({ runId, launch: launchWith({ [ask.toolCallId]: true }) as never, resumeIntent: true });
      await w.waitFor('completed', async () => (await w.status(runId)) === 'completed' && w.told.length > 0);
      expect(w.told, 'told once, after the yes').toEqual(['P completed']);
      expect(w.effects.n, 'the tool body ran once').toBe(1);
    }, undefined, 120_000);

    // Cell 4a
    legIt(leg, '4a. a failed run whose ending was GIVEN BACK (no holder), run again by a live direct caller: the sweeps launch nothing and tell nothing, the caller\'s own completion is accepted', async () => {
      const w = await world(leg, slow);
      const runId = `r-again-given-${unique()}`;
      const m = scripted(['fail', 'tool', 'text']);
      const direct = m.gate(2);
      const swallowing = await w.swallowFinish();
      const P = w.instance('P', () => { throw new Error('P does not resume'); });
      await P.runs.start({ runId, admit: () => w.claim(runId), launch: ((signal: AbortSignal) => w.run(runId, m.model, signal)) as never });
      // By order: P has delivered its notice and its finish was called (and swallowed); only then is the ending left as P's death leaves it.
      await w.waitFor('P\'s delivery reached its finish', async () => swallowing.n >= 1);
      expect(await w.status(runId), 'setup').toBe('failed');
      expect((await execRowOf(w.journal, runId))?.execStatus, 'setup: the ending is owed').toBe('ending');
      swallowing.on = false;
      // The execution that was over gives its ending back (the store's own operation, as a holder that cannot deliver does): no holder.
      { const sc = await scopeOf(w.journal, 'test'); const hold = (await execRowOf(w.journal, runId))!.holderHoldId!; expect(await sc.store.endings.giveBackEnding({ ...sc.at, runId, holdId: hold }), 'setup').toBe('given-back'); }
      expect((await execRowOf(w.journal, runId))?.holderHoldId, 'setup: no holder').toBeNull();
      await P.die();
      w.told.length = 0;
      const callsBefore = m.counter.calls;
      // A live caller runs the failed run again, directly; its second model call is held.
      const finished = (async () => { try { for await (const _ of (await w.run(runId, m.model, new AbortController().signal)).fullStream) { /* */ } } catch (e) { console.log('[4a] the direct stream ended with an error: ', String((e as Error).message).slice(0, 200)); } })();
      await direct.reached;
      expect(await w.status(runId), 'setup: the run runs again').toBe('running');
      const B = w.instance('B', () => (signal) => w.run(runId, m.model, signal));
      const callsHeld = m.counter.calls;
      // The admission of the direct caller cleared the given-back ending (another caller's run): the sweeps find NO record.
      expect(await execRowOf(w.journal, runId), 'the caller\'s admission cleared the record').toBeUndefined();
      const looked = await w.sweepCounted(B.runs, runId, 3); // each of them looked at the run (none answered skipped)
      expect(looked.map((r) => r.took), 'the sweeps take nothing').toEqual([0, 0, 0]);
      expect(looked.flatMap((r) => r.answers), 'the store was asked about no takeover at all: there is no record').toEqual([]);
      expect(m.counter.calls, 'the sweeps launched nothing: no model call but the caller\'s own').toBe(callsHeld);
      expect(w.told, 'nothing is told').toEqual([]);
      direct.open(); await finished;
      expect(await w.status(runId), 'the caller\'s own completion is accepted').toBe('completed');
      await w.sweepCounted(B.runs, runId, 1);
      expect(w.told, 'nothing was told, while it worked and after it ended').toEqual([]);
      expect(m.counter.calls, 'the model was asked for the retry only').toBe(callsBefore + 2);
      expect(w.effects.n, 'the tool body ran once').toBe(1);
    }, undefined, 120_000);

    // Cell 4b
    legIt(leg, '4b. a direct call runs a failed run again while its DEAD holder\'s ending is still owed: its admission clears the record, the sweeps find none and tell nothing, the caller\'s completion is accepted, the tool once', async () => {
      const w = await world(leg, slow);
      const runId = `r-again-direct-${unique()}`;
      await w.slowDown();
      const m = scripted(['fail', 'tool', 'text']);
      const direct = m.gate(2);
      let release!: () => void;
      const hold = new Promise<void>((r) => { release = r; }); // P's launch stays here, as a process that is about to die
      const P = w.instance('P', () => { throw new Error('P does not resume'); });
      const launch = async (signal: AbortSignal) => { await w.drain(await w.run(runId, m.model, signal)); await hold; throw new Error('P is gone'); };
      const started = P.runs.start({ runId, admit: () => w.claim(runId), launch: launch as never }).catch(() => undefined);
      await w.waitFor('the first attempt failed, its ending owed by P', async () => (await w.status(runId)) === 'failed' && (await execRowOf(w.journal, runId))?.execStatus === 'ending');
      await P.die();
      const finished = (async () => w.drain(await w.run(runId, m.model, new AbortController().signal)))();
      await direct.reached;
      expect(await w.status(runId), 'setup: the run runs again').toBe('running');
      const B = w.instance('B', () => (signal) => w.run(runId, m.model, signal));
      // The admission of the direct caller cleared the dead holder's owed ending (another caller's run): the sweeps find NO record.
      expect(await execRowOf(w.journal, runId), 'the caller\'s admission cleared the record').toBeUndefined();
      const looked = await w.sweepCounted(B.runs, runId, 1);
      expect(looked[0]!.took, 'the sweep takes nothing').toBe(0);
      expect(looked[0]!.answers, 'no takeover was asked: there is no record').toEqual([]);
      expect(w.told, 'nothing is told while the run runs').toEqual([]);
      expect(await w.status(runId)).toBe('running');
      const callsHeld = m.counter.calls;
      direct.open(); await finished;
      expect(await w.status(runId), 'the direct call completed it').toBe('completed');
      const after = await w.sweepCounted(B.runs, runId, 2);
      expect(after.map((r) => r.took), 'the sweeps after it ended take nothing').toEqual([0, 0]);
      expect(after.flatMap((r) => r.answers)).toEqual([]);
      await w.neverFalse(runId);
      expect(w.told, 'nothing was told, while it worked and after it ended').toEqual([]);
      expect(m.counter.calls, 'no second launch: the model was asked by the direct caller only (the failed attempt, then two calls of the caller)').toBe(callsHeld + 1);
      expect(m.counter.calls).toBe(3);
      expect(w.effects.n, 'the tool body ran once').toBe(1);
      release(); await started;
    }, undefined, 120_000);

    // Cell 4c. The holder is DEAD with its failure's ending still owed, and another caller runs the run directly and is still ALIVE. Its
    // admission clears the record (the run is that caller's): a second process that sweeps finds NO record, so it takes nothing, launches
    // nothing and tells nothing, while the caller works and after it ended. Two moments for the caller: held at its model call, and held
    // INSIDE the tool body. Promised: the tool body runs once; the model is asked by the caller alone (the failed attempt, then its two calls);
    // nobody is told anything; the caller's completion is accepted: the outcome is `completed`.
    for (const where of ['model', 'tool'] as const) legIt(leg, `4c (${where}). a dead holder, a direct caller alive and held ${where === 'model' ? 'at its model call' : 'inside the tool body'}: the sweeps find no record, take and launch and tell nothing, and the caller's completion is accepted`, async () => {
      const w = await world(leg, slow);
      const runId = `r-again-both-${where}-${unique()}`;
      await w.slowDown();
      // call 1: the first attempt fails; 2 and 3: the direct caller's (no other launch exists)
      const m = scripted(['fail', 'tool', 'text']);
      const modelGate = where === 'model' ? m.gate(2) : undefined;
      let openTool!: () => void; let toolEntered!: () => void;
      const toolReached = new Promise<void>((r) => { toolEntered = r; });
      if (where === 'tool') { w.toolHold.held = new Promise<void>((r) => { openTool = r; }); w.toolHold.entered = toolEntered; }
      let release!: () => void;
      const hold = new Promise<void>((r) => { release = r; });
      let started: Promise<unknown> = Promise.resolve();
      try {
        const P = w.instance('P', () => { throw new Error('P does not resume'); });
        const launch = async (signal: AbortSignal) => { await w.drain(await w.run(runId, m.model, signal)); await hold; throw new Error('P is gone'); };
        started = P.runs.start({ runId, admit: () => w.claim(runId), launch: launch as never }).catch(() => undefined);
        await w.waitFor('the first attempt failed, its ending owed by P', async () => (await w.status(runId)) === 'failed' && (await execRowOf(w.journal, runId))?.execStatus === 'ending');
        await P.die();
        // B is alive and the store's liveness from here (the direct caller's tool is judged by it).
        const B = w.instance('B', () => (signal) => w.run(runId, m.model, signal));
        const finished = w.drain(await Promise.resolve(w.run(runId, m.model, new AbortController().signal)));
        await (modelGate ? modelGate.reached : toolReached);
        expect(await w.status(runId), 'setup: the run runs again, the caller held').toBe('running');
        expect(await execRowOf(w.journal, runId), 'the caller\'s admission cleared the record').toBeUndefined();
        const callsHeld = m.counter.calls;
        const during = await w.sweepCounted(B.runs, runId, 3);
        expect(during.map((r) => r.took), 'while the caller works, the sweeps take nothing').toEqual([0, 0, 0]);
        expect(during.flatMap((r) => r.answers), 'no takeover is asked: there is no record').toEqual([]);
        expect(m.counter.calls, 'nothing is launched').toBe(callsHeld);
        expect(w.told, 'nothing is told').toEqual([]);
        // The caller's gate, now: it goes on to its end.
        modelGate?.open(); openTool?.();
        await finished;
        expect(await w.status(runId), 'the caller\'s completion is accepted').toBe('completed');
        const after = await w.sweepCounted(B.runs, runId, 2);
        expect(after.map((r) => r.took), 'after it ended, the sweeps take nothing').toEqual([0, 0]);
        expect(after.flatMap((r) => r.answers)).toEqual([]);
        await w.neverFalse();
        expect(w.told, 'nothing is told, while it worked and after it ended').toEqual([]);
        expect(m.counter.calls, 'the model was asked by the caller alone: the failed attempt and its two calls').toBe(3);
        expect(w.effects.n, 'the tool body ran once').toBe(1);
        expect(await execRowOf(w.journal, runId), 'no record at the end').toBeUndefined();
      } finally { release(); modelGate?.open(); openTool?.(); await started; }
    }, undefined, 120_000);

    // Cell 4d. The holder is ALIVE and still delivering its failure (its notice held by a gate) when another caller runs the run directly:
    // the admission clears the record, the caller's run is not touched when the holder then goes on to its finish, and `failed` is told at most once.
    legIt(leg, '4d. the holder is ALIVE and still delivering its failure when a direct caller runs the run again: its run is not touched when the holder goes on to its finish, `failed` is told at most once', async () => {
      const w = await world(leg, slow);
      const runId = `r-again-alive-${unique()}`;
      await w.slowDown();
      const m = scripted(['fail', 'tool', 'text']);
      let openNotice!: () => void; let noticeEntered!: () => void;
      const noticeReached = new Promise<void>((r) => { noticeEntered = r; });
      w.noticeHold.held = new Promise<void>((r) => { openNotice = r; }); w.noticeHold.entered = noticeEntered;
      try {
        const P = w.instance('P', () => { throw new Error('P does not resume'); });
        await P.runs.start({ runId, admit: () => w.claim(runId), launch: ((signal: AbortSignal) => w.run(runId, m.model, signal)) as never });
        await noticeReached; // P ended the run failed and is delivering its notice: alive, holding the ending
        expect(await w.status(runId), 'setup').toBe('failed');
        expect((await execRowOf(w.journal, runId))?.holderProcessId, 'setup: P holds the owed ending').toBe(P.id);
        // Another caller runs the failed run again, directly, to its end.
        await w.drain(await w.run(runId, m.model, new AbortController().signal));
        expect(await w.status(runId), 'the direct caller completed the run').toBe('completed');
        expect(await execRowOf(w.journal, runId), 'its admission cleared the record P held').toBeUndefined();
        // The holder goes on: its notice, then its finish (which finds no record of its own).
        openNotice();
        await w.waitFor('P\'s delivery ended', async () => w.told.length > 0);
        await w.sweepCounted(P.runs, runId, 2);
        expect(await w.status(runId), 'the caller\'s run is not touched by the holder\'s finish').toBe('completed');
        expect(await execRowOf(w.journal, runId), 'still no record').toBeUndefined();
        expect(w.told.filter((x) => x.endsWith(' failed')).length, '`failed` is told at most once').toBeLessThanOrEqual(1);
        expect(w.told.filter((x) => x.endsWith(' completed')), 'nothing is told completed (the caller is not a detached run)').toEqual([]);
        await w.neverFalse();
        expect(w.effects.n, 'the tool body ran once').toBe(1);
        expect(m.counter.calls, 'the failed attempt and the caller\'s two calls').toBe(3);
      } finally { openNotice(); }
    }, undefined, 120_000);

    // Cell 5
    for (const how of ['completed', 'failed', 'canceled'] as const) {
      legIt(leg, `5. a genuinely ${how} run whose holder is dead is told its real ending once, and cleared`, async () => {
        const w = await world(leg, slow);
        const runId = `r-real-${how}-${unique()}`;
        const m = scripted(how === 'failed' ? ['fail'] : ['text']);
        const gate = how === 'canceled' ? m.gate(1) : undefined;
        const swallowing = await w.swallowFinish();
        const P = w.instance('P', () => { throw new Error('P does not resume'); });
        await P.runs.start({ runId, admit: () => w.claim(runId), launch: ((signal: AbortSignal) => w.run(runId, m.model, signal)) as never });
        if (gate) { await gate.reached; expect(await P.runs.cancel({ runId })).toBe('delivered'); gate.open(); }
        // By order: P ended the run, delivered its notice and called its finish (swallowed): only then is it dead.
        await w.waitFor(`P's delivery of the ${how} ending reached its finish`, async () => swallowing.n >= 1);
        expect(await w.status(runId), 'setup').toBe(how);
        expect((await execRowOf(w.journal, runId))?.execStatus, 'setup: the ending is owed by P').toBe('ending');
        await P.die();
        swallowing.on = false;
        w.told.length = 0; // what P itself told before it died is not what is asked here
        const B = w.instance('B', () => { throw new Error('B does not resume'); });
        await w.sweepUntilTaken(B.runs, runId, 'the ending is taken');
        await w.waitFor('told', async () => w.told.length > 0);
        await w.sweepCounted(B.runs, runId, 2);
        expect(w.told, 'told its real ending, once').toEqual([`B ${how}`]);
        expect(await execRowOf(w.journal, runId), 'cleared').toBeUndefined();
      }, undefined, 120_000);
    }
    legIt(leg, '5b. a completed run whose ending was GIVEN BACK (no holder) is told once and cleared', async () => {
      const w = await world(leg, slow);
      const runId = `r-real-given-${unique()}`;
      const m = scripted(['text']);
      const swallowing = await w.swallowFinish();
      const P = w.instance('P', () => { throw new Error('P does not resume'); });
      await P.runs.start({ runId, admit: () => w.claim(runId), launch: ((signal: AbortSignal) => w.run(runId, m.model, signal)) as never });
      await w.waitFor('P\'s delivery reached its finish', async () => swallowing.n >= 1);
      expect(await w.status(runId), 'setup').toBe('completed');
      swallowing.on = false;
      // P believes it cleared (its finish was swallowed), so closing it gives nothing back: the ending is given back by the store's own
      // operation, as a holder that cannot deliver does (as cell 4a does), and that is asserted before anybody looks at it.
      { const sc = await scopeOf(w.journal, 'test'); const hold = (await execRowOf(w.journal, runId))!.holderHoldId!; expect(await sc.store.endings.giveBackEnding({ ...sc.at, runId, holdId: hold }), 'setup').toBe('given-back'); }
      const given = await execRowOf(w.journal, runId);
      expect(given?.execStatus, 'setup: still an ending owed').toBe('ending');
      expect(given?.holderHoldId, 'setup: no holder').toBeNull();
      await P.die();
      w.told.length = 0; // what P itself told is not what is asked here
      const B = w.instance('B', () => { throw new Error('B does not resume'); });
      await w.sweepUntilTaken(B.runs, runId, 'the given-back ending is taken');
      await w.waitFor('told by the sweep', async () => w.told.length > 0);
      await w.sweepCounted(B.runs, runId, 1);
      expect(w.told).toEqual(['B completed']);
      expect(await execRowOf(w.journal, runId), 'cleared').toBeUndefined();
    }, undefined, 120_000);

    // Cell 8 (decided): while the second call of the run lives, nothing is announced, and `completed` is never told for the failed attempt;
    // when the last call leaves, the ending that stands is announced once.
    legIt(leg, '8. a launch in the same live process fails, runs the id again: nothing is announced while the second call lives, and when it leaves the ending that stands is told once', async () => {
      const w = await world(leg, slow);
      const runId = `r-own-again-${unique()}`;
      await w.slowDown();
      const m = scripted(['fail', 'tool', 'text']);
      const second = m.gate(2); // the second attempt is under way and stays so while the launch ends
      const P = w.instance('P', () => { throw new Error('P does not resume'); });
      let bg: Promise<unknown> = Promise.resolve();
      let launchEnded = -1;
      const launch = async (signal: AbortSignal) => {
        await w.drain(await w.run(runId, m.model, signal)); // the first attempt fails
        bg = w.run(runId, m.model, signal).then((r) => w.drain(r)); // the same id again: the run runs again (its model call is held)
        await second.reached;
        launchEnded = w.storeCalls.length;
        return { steps: Promise.resolve([]), fullStream: (async function* () { yield { type: 'start' }; yield { type: 'finish-step', finishReason: 'stop', usage: {} }; yield { type: 'finish', finishReason: 'stop', totalUsage: {} }; })() };
      };
      await P.runs.start({ runId, admit: () => w.claim(runId), launch: launch as never });
      // By order: the launch has ended, and the store has been asked about the run's ending since (the delivery looked and found the run running).
      await w.waitFor('the delivery of the launch asked the store about its ending', async () => launchEnded >= 0 && w.storeCalls.slice(launchEnded).some((n) => n.startsWith('endings.')));
      expect(w.told, 'nothing is announced while the second call of the run lives').toEqual([]);
      expect(await w.status(runId), 'the run is not over').not.toBe('completed');
      second.open(); await bg;
      await w.waitFor('the ending that stands is told', async () => w.told.length > 0);
      expect(await w.status(runId), 'setup: the second call completed the run').toBe('completed');
      expect(w.told, 'the ending that stands, once').toEqual(['P completed']);
      await w.neverFalse();
    }, undefined, 120_000);
  });
}
