// N8 / N8b, written from the promises (the Postgres S1 of k2-sib-detached.test.ts is the real-world shape of N8).
//   N8  A new run (no `admit`) whose launch itself takes the run to an ending through the engine (it awaits `streamDurable` to
//       its end) and then hands back a stream of its own: the execution counts as `running` until THAT stream ends.
//       A graceful close() in the middle: another executor continues it, the reader gets the whole of the launch's stream, the
//       completion hook runs once and only from the executor that ended it. A lock (`skipped`) when the start records itself is waited for.
//   N8b The same launch taking the run to a recorded FAILURE and then throwing: the caller's first retry runs the run again.
//   N9  No lock on the row right after such a launch matters: no record is asked for (the row stays `running` through the launch,
//       store/launching.ts). A launch that awaits the run to a failure after a recorded step and throws is NOT run again by a sweep,
//       a new call does; with a completion the retry's reader gets the whole answer. A launch that retries its own run and whose
//       process dies in the second attempt: nobody announces `completed`; another process's sweep continues the run, and the final
//       outcome agrees with what the hook said.
// SQLite always; Postgres when GNL_PG_URL is set (the kinds `kindsAvailable` gives: nothing here skips itself).
// Order is set by gates the test opens, never by a pause.
import { describe, expect, it, afterEach, afterAll, beforeAll, vi } from 'vitest';
import { toJournal, streamDurable, DetachedRuns, inMemoryLiveness, readRunEvents, readRunOutcome, type Journal, type Launch } from '../src/index.js';
import { stepCountIs } from 'ai';
import { scopeOf } from '../src/store-scope.js';
import { newDueStore, closeAdmin, kindsAvailable, type DueStore, type Kind } from './k7a/due-store.js';
import { execRowOf } from './fixtures/exec-store.js';
import { streamingModel, textOf } from './detached/models.js';

const stores: DueStore[] = [];
afterEach(async () => { for (const s of stores.splice(0)) await s.drop(); });
afterAll(async () => { await closeAdmin(); });
beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });

/** A sweep that takes the run: a row an already sent write still holds is skipped (SKIP LOCKED) and taken by a LATER sweep, so sweeps are repeated until one takes it. */
async function sweepUntilTaken(p: DetachedRuns): Promise<number> {
  let taken = 0;
  await vi.waitFor(async () => { taken += await p.sweep(); if (taken < 1) throw new Error('no sweep took the run yet'); }, { timeout: 20_000 });
  return taken;
}

const N = 6;
const WHOLE = Array.from({ length: N }, (_, i) => `y${i} `).join('');
const states = (evs: any[]) => evs.filter((e) => e.kind === 'status').map((e) => e.data.state);

/** A launch that takes its run to its end through the engine, then hands back a stream of its own (as the k2 S1 launch does). */
function ownStreamLaunch(gate: { reached: () => void; open: Promise<void> | undefined }) {
  return (runId: string, journal: Journal): Launch => async (signal) => {
    const r: any = await streamDurable({ journal, runId, model: streamingModel({ words: ['x '], gapMs: 0 }), prompt: 'hi', resourceId: 'alice' } as any);
    for await (const _ of r.fullStream) { /* the run is taken to its end here */ }
    return {
      steps: Promise.resolve([]),
      fullStream: (async function* () {
        yield { type: 'start' }; yield { type: 'start-step' }; yield { type: 'text-start', id: 't' };
        for (let i = 0; i < N; i++) {
          if (signal.aborted) return;
          yield { type: 'text-delta', id: 't', text: `y${i} ` };
          if (i === 2 && gate.open) { gate.reached(); await Promise.race([gate.open, new Promise<void>((r2) => signal.addEventListener('abort', () => r2(), { once: true }))]); if (signal.aborted) return; }
        }
        yield { type: 'text-end', id: 't' };
        yield { type: 'finish-step', finishReason: 'stop', usage: {} };
        yield { type: 'finish', finishReason: 'stop', totalUsage: {} };
      })(),
    };
  };
}

for (const kind of kindsAvailable()) {
  describe(`N8 a launch that ends its run, then hands on a stream of its own (${kind})`, () => {
    it('close() in the middle of that stream: another executor continues it, the reader gets the whole stream, the hook runs once, and not at the close', { timeout: 60_000 }, async () => {
      const store = await newDueStore(kind); stores.push(store);
      const storage = store.open(); const journal = toJournal(storage.runs) as unknown as Journal;
      const notices: string[] = [];
      let reached!: () => void; const at = new Promise<void>((r) => { reached = r; });
      const gate = { reached, open: new Promise<void>(() => undefined) as Promise<void> | undefined };
      const launchFor = ownStreamLaunch(gate);
      const mk = (id: string) => new DetachedRuns({ journal, liveness: inMemoryLiveness(id), sweepMs: 0, resume: (rec) => launchFor(rec.runId, journal), onComplete: async (c) => { notices.push(`${id} ${c.runId} ${c.state}`); } });
      const A = mk('A');
      await A.start({ runId: 'r-n8', launch: launchFor('r-n8', journal) });
      await at;
      expect((await execRowOf(journal, 'r-n8'))?.execStatus, 'the execution counts as running until its own stream ends').toBe('running');
      await A.close();
      expect(states(await readRunEvents(journal, 'r-n8')), 'the close wrote no ending').toEqual(['running']);
      expect(notices, 'the host was told nothing at the close').toEqual([]);
      gate.open = undefined; // the continuing executor's stream does not wait
      const B = mk('B');
      try {
        expect(await sweepUntilTaken(B), 'the other executor took the run').toBeGreaterThanOrEqual(1);
        const evs: any[] = []; for await (const e of B.follow({ runId: 'r-n8' })) evs.push(e);
        expect(textOf(evs), 'the reader gets the whole of the launch\'s stream').toBe(WHOLE);
        expect(states(evs).at(-1)).toBe('completed');
        await vi.waitFor(() => { if (notices.length < 1) throw new Error('no notice yet'); }, { timeout: 15_000 });
        expect(notices, 'the completion hook ran once, by the executor that ended it').toEqual(['B r-n8 completed']);
      } finally { await B.close(); }
    });

    it('a lock on the row right after the launch does not matter: no record is asked for, the start is `started`, the whole stream', { timeout: 60_000 }, async () => {
      const store = await newDueStore(kind); stores.push(store);
      const storage = store.open(); const journal = toJournal(storage.runs) as unknown as Journal;
      const steps = (await scopeOf(journal, 'n8')).store.steps as any;
      const real = steps.takeOver.bind(steps);
      const asked: string[] = [];
      // Every record asked of the row would meet a lock.
      steps.takeOver = async (i: any) => { if (i.runId === 'r-n8-lock' && i.from?.none) { asked.push('asked'); return { outcome: 'skipped' }; } return real(i); };
      const gate = { reached: () => undefined, open: undefined };
      const launchFor = ownStreamLaunch(gate);
      const runs = new DetachedRuns({ journal, liveness: inMemoryLiveness('A'), sweepMs: 0, resume: () => { throw new Error('no takeover here'); } });
      try {
        expect((await runs.start({ runId: 'r-n8-lock', launch: launchFor('r-n8-lock', journal) })).state).toBe('started');
        expect(asked, 'no record was asked of the locked row').toEqual([]);
        const evs: any[] = []; for await (const e of runs.follow({ runId: 'r-n8-lock' })) evs.push(e);
        expect(textOf(evs)).toBe(WHOLE);
      } finally { await runs.close(); }
    });
  });

  describe(`N8b a launch that takes its run to a recorded failure, then throws (${kind})`, () => {
    it('the caller gets the launch\'s error, and the first retry runs the run again', { timeout: 60_000 }, async () => {
      const store = await newDueStore(kind); stores.push(store);
      const storage = store.open(); const journal = toJournal(storage.runs) as unknown as Journal;
      let calls = 0;
      const good = streamingModel({ words: ['fine '], gapMs: 0 });
      const model: any = { ...good, doStream: async (o: unknown) => { calls++; if (calls === 1) throw new Error('the provider failed'); return good.doStream(o); } };
      const own = new Error('the launch itself failed');
      const runs = new DetachedRuns({ journal, liveness: inMemoryLiveness('A'), sweepMs: 0, resume: () => { throw new Error('no takeover here'); } });
      const run = async (signal?: AbortSignal) => streamDurable({ journal, runId: 'r-n8b', model, prompt: 'hi', resourceId: 'alice', abortSignal: signal } as any);
      try {
        const first = await runs.start({ runId: 'r-n8b', launch: async (signal) => { const r: any = await run(signal); try { for await (const _ of r.fullStream) { /* to its end */ } } catch { /* the run's failure is recorded */ } throw own; } }).then(() => undefined, (e) => e);
        expect(first, 'the caller gets the launch\'s error').toBe(own);
        const afterFirst = calls;
        const again = await runs.start({ runId: 'r-n8b', launch: (signal) => run(signal) });
        const evs: any[] = []; for await (const e of runs.follow({ runId: 'r-n8b' })) evs.push(e);
        console.log(`[N8b ${kind}] model calls ${afterFirst} before the retry, ${calls} after; retry said ${again.state}; states ${JSON.stringify(states(evs))}`);
        expect(afterFirst).toBe(1);
        expect(calls, 'the retry ran the run again: the model was asked again').toBeGreaterThan(afterFirst);
        expect(again.state, 'not merely told of the old ending').not.toBe('finished');
        expect(textOf(evs)).toContain('fine ');
        expect(states(evs).at(-1)).toBe('completed');
      } finally { await runs.close(); }
    });
  });
}

/** A model whose calls are scripted: `plan(n)` is 'tool' (asks for the side-effecting tool), 'text', or 'fail' (throws), by call number. */
function scripted(plan: (n: number) => 'tool' | 'text' | 'fail', gate?: { at: number; reached: () => void; open: Promise<void> }) {
  const inner = streamingModel({ words: ['done '], gapMs: 0, tool: { name: 'charge', input: {} } });
  const counter = { calls: 0 };
  const model: any = { ...inner, doStream: async (o: any) => {
    const n = ++counter.calls;
    if (gate && n === gate.at) { gate.reached(); await gate.open; }
    const what = plan(n);
    if (what === 'fail') throw new Error('the provider failed');
    return what === 'tool' ? inner.doStream(o) : inner.doStream({ ...o, prompt: [...(o.prompt ?? []), { role: 'tool' }] });
  } };
  return { model, counter };
}

for (const kind of kindsAvailable()) {
  describe(`N9 a launch that awaits its run to an ending and then throws, or retries its own run (${kind})`, () => {
    const world = async () => {
      const store = await newDueStore(kind); stores.push(store);
      const storage = store.open(); const journal = toJournal(storage.runs) as unknown as Journal;
      const notices: string[] = [];
      const mk = (id: string, resume?: (rec: any) => Launch) => new DetachedRuns({ journal, liveness: inMemoryLiveness(id), sweepMs: 0, resume: resume ?? (() => { throw new Error('no takeover here'); }), onComplete: async (c) => { notices.push(`${id} ${c.runId} ${c.state}`); } });
      const stream = (runId: string, model: any, signal?: AbortSignal) => streamDurable({ journal, runId, model, prompt: 'go', resourceId: 'u1', tools: store.ledger.tool(() => runId), stopWhen: stepCountIs(4), abortSignal: signal } as any) as Promise<any>;
      const drain = async (r: any) => { try { for await (const _ of r.fullStream) { /* to its end */ } } catch { /* a recorded failure */ } };
      return { store, journal, notices, mk, stream, drain };
    };

    it('to a FAILURE after a recorded step, then throws: a sweep does not run it again (no model call, nothing announced); a new call does, the tool once', { timeout: 60_000 }, async () => {
      const w = await world();
      const m = scripted((n) => (n === 1 ? 'tool' : n === 2 ? 'fail' : 'text'));
      const own = new Error('the launch itself failed');
      const A = w.mk('A');
      const B = w.mk('B', (rec) => (signal) => w.stream(rec.runId, m.model, signal));
      try {
        const first = await A.start({ runId: 'r-n9a', launch: async (signal) => { await w.drain(await w.stream('r-n9a', m.model, signal)); throw own; } }).then(() => undefined, (e) => e);
        expect(first).toBe(own);
        await vi.waitFor(async () => { if ((await execRowOf(w.journal, 'r-n9a'))?.execStatus === 'running') throw new Error('still running'); }, { timeout: 15_000 });
        const callsAfter = m.counter.calls;
        expect((await readRunOutcome(w.journal, 'r-n9a'))?.status, 'the run failed after a recorded step').toBe('failed');
        // Not vacuous: a sweep that met a lock would also take nothing. The run has no executor record at all, so there is nothing to take.
        expect(await execRowOf(w.journal, 'r-n9a'), 'no executor record: nothing to list or take').toBeUndefined();
        expect(await B.sweep() + await B.sweep(), 'sweeps found nothing to take').toBe(0);
        expect(m.counter.calls, 'a sweep did not run the failed run again').toBe(callsAfter);
        expect(w.notices.filter((n) => n.includes('completed')), 'nothing announced as completed').toEqual([]);
        const again = await A.start({ runId: 'r-n9a', launch: (signal) => w.stream('r-n9a', m.model, signal) });
        const evs: any[] = []; for await (const e of A.follow({ runId: 'r-n9a' })) evs.push(e);
        console.log(`[N9a ${kind}] model calls ${callsAfter} before the new call, ${m.counter.calls} after; it said ${again.state}; tool runs ${await w.store.ledger.count('r-n9a')}`);
        expect(m.counter.calls, 'a new call ran it again').toBeGreaterThan(callsAfter);
        expect(await w.store.ledger.count('r-n9a'), 'the recorded step is replayed, its tool not run again').toBe(1);
        expect(states(evs).at(-1)).toBe('completed');
      } finally { await A.close(); await B.close(); }
    });

    /** `readCompletion` of this run throws once, from the moment `arm()` is called (the start reading its record back). */
    const readsBackOnce = async (w: Awaited<ReturnType<typeof world>>, runId: string) => {
      const ends = (await scopeOf(w.journal, 'n9')).store.endings as any;
      const real = ends.readCompletion.bind(ends);
      const boom = new Error('the store could not be read');
      let armed = false;
      ends.readCompletion = async (i: any) => { if (armed && i.runId === runId) { armed = false; throw boom; } return real(i); };
      return { boom, arm: () => { armed = true; } };
    };

    it('the launch takes the run to FAILURE after a recorded tool step and RETURNS a stream of its own, and reading the row back throws once: the caller gets the error, a sweep does not run it again, a new call does (tool once)', { timeout: 60_000 }, async () => {
      const w = await world();
      const m = scripted((n) => (n === 1 ? 'tool' : n === 2 ? 'fail' : 'text'));
      const A = w.mk('A');
      const B = w.mk('B', (rec) => (signal) => w.stream(rec.runId, m.model, signal));
      const back = await readsBackOnce(w, 'r-n9d');
      try {
        const first = await A.start({ runId: 'r-n9d', launch: async (signal) => {
          await w.drain(await w.stream('r-n9d', m.model, signal));
          back.arm();
          return { steps: Promise.resolve([]), fullStream: (async function* () { yield { type: 'start' }; })() } as any;
        } }).then(() => undefined, (e) => e);
        expect(first, 'the caller gets the read error').toBe(back.boom);
        await vi.waitFor(async () => { if ((await execRowOf(w.journal, 'r-n9d'))?.execStatus === 'running') throw new Error('still running'); }, { timeout: 15_000 });
        const callsAfter = m.counter.calls;
        expect((await readRunOutcome(w.journal, 'r-n9d'))?.status).toBe('failed');
        // Not vacuous: a sweep that met a lock would also take nothing. The run has no executor record at all, so there is nothing to take.
        expect(await execRowOf(w.journal, 'r-n9d'), 'no executor record: nothing to list or take').toBeUndefined();
        expect(await B.sweep() + await B.sweep(), 'sweeps found nothing to take').toBe(0);
        expect(m.counter.calls, 'a sweep did not run the failed run again').toBe(callsAfter);
        expect(await w.store.ledger.count('r-n9d'), 'the tool ran once').toBe(1);
        expect(w.notices.filter((n) => n.includes('completed')), 'nothing announced').toEqual([]);
        const again = await A.start({ runId: 'r-n9d', launch: (signal) => w.stream('r-n9d', m.model, signal) });
        const evs: any[] = []; for await (const e of A.follow({ runId: 'r-n9d' })) evs.push(e);
        console.log(`[N9d ${kind}] model calls ${callsAfter} then ${m.counter.calls}; the new call said ${again.state}`);
        expect(m.counter.calls, 'a new call ran it again').toBeGreaterThan(callsAfter);
        expect(await w.store.ledger.count('r-n9d'), 'the recorded tool step is replayed, not run again').toBe(1);
        expect(states(evs).at(-1)).toBe('completed');
      } finally { await A.close(); await B.close(); }
    });

    it('the same with an outcome that is not over (the launch began the run and returned): the record is given back, and a sweep continues it, the tool once', { timeout: 60_000 }, async () => {
      const w = await world();
      const m = scripted((n) => (n === 1 ? 'tool' : 'text'));
      const A = w.mk('A');
      const B = w.mk('B', (rec) => (signal) => w.stream(rec.runId, m.model, signal));
      const back = await readsBackOnce(w, 'r-n9e');
      try {
        const first = await A.start({ runId: 'r-n9e', launch: async (signal) => { const r = await w.stream('r-n9e', m.model, signal); back.arm(); return r; } }).then(() => undefined, (e) => e);
        expect(first, 'the caller gets the read error').toBe(back.boom);
        await vi.waitFor(async () => { if ((await execRowOf(w.journal, 'r-n9e'))?.execStatus === 'running') throw new Error('still running'); }, { timeout: 15_000 });
        expect(['released', undefined, 'parked'], 'given back, not left running').toContain((await execRowOf(w.journal, 'r-n9e'))?.execStatus);
        expect(await sweepUntilTaken(B), 'a sweep takes the run').toBeGreaterThanOrEqual(1);
        const evs: any[] = []; for await (const e of B.follow({ runId: 'r-n9e' })) evs.push(e);
        await vi.waitFor(() => { if (!w.notices.some((n) => n.startsWith('B '))) throw new Error('not announced'); }, { timeout: 15_000 });
        expect(states(evs).at(-1)).toBe('completed');
        expect(await w.store.ledger.count('r-n9e'), 'the tool ran once').toBe(1);
        expect(w.notices.filter((n) => n.includes('r-n9e')), 'announced once, by the sweep').toEqual(['B r-n9e completed']);
      } finally { await A.close(); await B.close(); }
    });

    it('to a COMPLETION, then throws: the retry gives its reader the whole answer, the model is not asked again', { timeout: 60_000 }, async () => {
      const w = await world();
      const m = scripted((n) => (n === 1 ? 'tool' : 'text'));
      const own = new Error('the launch itself failed');
      const A = w.mk('A');
      try {
        const first = await A.start({ runId: 'r-n9b', launch: async (signal) => { await w.drain(await w.stream('r-n9b', m.model, signal)); throw own; } }).then(() => undefined, (e) => e);
        expect(first).toBe(own);
        await vi.waitFor(async () => { if ((await execRowOf(w.journal, 'r-n9b'))?.execStatus === 'running') throw new Error('still running'); }, { timeout: 15_000 });
        const callsAfter = m.counter.calls;
        const again = await A.start({ runId: 'r-n9b', launch: (signal) => w.stream('r-n9b', m.model, signal) });
        const evs: any[] = []; for await (const e of A.follow({ runId: 'r-n9b' })) evs.push(e);
        console.log(`[N9b ${kind}] model calls ${callsAfter} then ${m.counter.calls}; the retry said ${again.state}; its reader got ${evs.length} events: "${textOf(evs)}"`);
        expect(textOf(evs), 'the retry\'s reader gets the whole answer').toBe('done ');
        expect(states(evs).at(-1)).toBe('completed');
        expect(await w.store.ledger.count('r-n9b')).toBe(1);
      } finally { await A.close(); }
    });

    it('a launch that retries its own run, its process dying in the second attempt: nobody announces `completed`; a sweep of another process continues it, and the outcome agrees with the hook', { timeout: 60_000 }, async () => {
      const w = await world();
      let reached!: () => void; const at = new Promise<void>((r) => { reached = r; });
      let open!: () => void; const gate = new Promise<void>((r) => { open = r; });
      // Call 1 fails the first attempt; call 2 (the second attempt's first step) waits at the gate: the process "dies" there.
      const m = scripted((n) => (n === 1 ? 'fail' : n === 2 ? 'tool' : 'text'), { at: 2, reached, open: gate });
      const A = w.mk('A');
      const B = w.mk('B', (rec) => (signal) => w.stream(rec.runId, scripted((n) => (n === 1 ? 'tool' : 'text')).model, signal));
      try {
        const started = A.start({ runId: 'r-n9c', launch: async (signal) => {
          await w.drain(await w.stream('r-n9c', m.model, signal)); // the first attempt fails
          await w.drain(await w.stream('r-n9c', m.model, signal)); // the same id again: hangs where the process dies
          return w.stream('r-n9c', m.model, signal);
        } }).catch(() => undefined);
        await at;
        expect(w.notices.filter((n) => n.includes('completed')), 'nobody announced completed while the second attempt is unfinished').toEqual([]);
        // The process goes away (what a sweep of another process can see: its record, its holder no longer answering).
        await A.close().catch(() => undefined);
        expect(w.notices.filter((n) => n.includes('completed')), 'nor at its going away').toEqual([]);
        expect(await sweepUntilTaken(B), 'another process\'s sweep took the run').toBeGreaterThanOrEqual(1);
        await vi.waitFor(async () => { const o = (await readRunOutcome(w.journal, 'r-n9c'))?.status; if (o !== 'completed' && o !== 'failed') throw new Error(`outcome ${o}`); }, { timeout: 20_000 });
        await vi.waitFor(() => { if (w.notices.length < 1) throw new Error('not announced'); }, { timeout: 15_000 });
        const outcome = (await readRunOutcome(w.journal, 'r-n9c'))?.status;
        console.log(`[N9c ${kind}] outcome ${outcome}; notices ${JSON.stringify(w.notices)}`);
        expect(w.notices.some((n) => n.startsWith('A ')), 'the dead process announced nothing').toBe(false);
        expect(w.notices.filter((n) => n.includes('completed')).length === 0 || outcome === 'completed', 'a completed notice only when the outcome is completed').toBe(true);
        expect(w.notices, 'one announcement, by the process that ended it').toHaveLength(1);
        open(); await started;
      } finally { open(); await A.close().catch(() => undefined); await B.close(); }
    });
  });
}
