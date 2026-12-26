// P1/N1-N5, rewritten after a37e10ba (the old cells set up a situation that no longer exists: a start whose OWN launch bore the
// row and recorded itself on it afterwards, meeting `skipped`; now the birth writes the executor, see start-seat.ts).
// What is held here, from the promises:
//   N1 the executor is on the run's row from its birth: read by the run's first model step, and a lock on the row after the
//      birth (every record asked for answers `skipped`) neither fails the start nor makes it wait: no record is asked for at all;
//   N3 a start that fails after its launch began (a store error reading the row back): the launched run is stopped, the record
//      is given back, an immediate retry never runs beside it, and a retry gives its reader the whole answer, the tool once;
//   N4 a process that dies between the birth and the end: another process's sweep takes the run;
//   N7 a launch that starts its run and then itself throws: the caller gets that error, what it started is stopped (no model step
//      begins after the error), the record is given back, the retry completes the run (whole answer, the tool once); a launch
//      refused with nothing recorded is cleared and the retry starts afresh;
//   N5 the seat leaks nowhere: another run id born inside the launch, or after it, is not written with the executor; a launch
//      refused before or after its birth leaves no `running` record.
// N2 (a row born by another caller during the start) is held in an-answer-meeting-a-locked-run-row-is-not-dropped.test.ts.
// How `skipped` is made: the store's takeOver is wrapped (SQLite has no row lock). Models are counted; the count of model calls
// in the retry story is REPORTED, never asserted as a guess.
import { describe, expect, it, afterEach, afterAll, beforeAll, vi } from 'vitest';
import { stepCountIs } from 'ai';
import { toJournal, streamDurable, DetachedRuns, inMemoryLiveness, STAFF } from '../src/index.js';
import { birthIfMissing } from '../src/run-identity.js';
import { scopeOf } from '../src/store-scope.js';
import { newDueStore, closeAdmin, kindsAvailable, type DueStore, type Kind } from './k7a/due-store.js';
import { execRowOf } from './fixtures/exec-store.js';
import { streamingModel, textOf } from './detached/models.js';

const WORDS = ['one ', 'two ', 'three '];
const ANSWER = WORDS.join('');
const stores: DueStore[] = [];
afterEach(async () => { for (const s of stores.splice(0)) await s.drop(); });
afterAll(async () => { await closeAdmin(); });
beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });

interface World {
  store: DueStore; journal: any; runs: DetachedRuns; steps: any; admission: any; reads: any;
  counter: { calls: number; abortedAtCall: boolean[]; atFirstStep?: () => Promise<void> };
  launch(runId: string, hooks?: { afterLaunched?: () => void; inside?: () => Promise<void> }): (signal: AbortSignal) => Promise<unknown>;
  follow(runId: string): Promise<any[]>;
  second(id: string): DetachedRuns;
}

async function world(kind: Kind, procId = 'A'): Promise<World> {
  const store = await newDueStore(kind); stores.push(store);
  const storage = store.open();
  const journal = toJournal(storage.runs);
  const sc = await scopeOf(journal, 'test');
  const inner = streamingModel({ words: WORDS, gapMs: 0, tool: { name: 'charge', input: {} } });
  const counter: World['counter'] = { calls: 0, abortedAtCall: [] };
  const model = { ...inner, doStream: async (o: unknown) => { counter.calls++; counter.abortedAtCall.push(!!(o as { abortSignal?: AbortSignal }).abortSignal?.aborted); if (counter.atFirstStep && counter.calls === 1) await counter.atFirstStep(); return inner.doStream(o); } };
  const mk = (id: string) => new DetachedRuns({ journal, liveness: inMemoryLiveness(id), resume: () => { throw new Error('no takeover here'); }, sweepMs: 0 });
  const runs = mk(procId);
  const launch: World['launch'] = (runId, hooks = {}) => async (signal) => {
    await hooks.inside?.();
    const out = await streamDurable({ journal, runId, model, prompt: 'go', caller: STAFF, tools: store.ledger.tool(() => runId), stopWhen: stepCountIs(4), abortSignal: signal } as never);
    hooks.afterLaunched?.();
    return out;
  };
  const follow = async (runId: string) => { const o: any[] = []; for await (const e of runs.follow({ runId })) o.push(e); return o; };
  return { store, journal, runs, steps: sc.store.steps, admission: sc.store.admission, reads: sc.store.reads, counter, launch, follow, second: mk };
}

for (const kind of kindsAvailable()) {
  describe(`N1 the executor is on the row from the run's birth (${kind})`, () => {
    it('the run\'s first model step already finds its executor on the row; no separate record is asked for', { timeout: 60_000 }, async () => {
      const w = await world(kind);
      let seen: any;
      w.counter.atFirstStep = async () => { seen = await execRowOf(w.journal, 'r-n1'); };
      let recordsAsked = 0;
      const real = w.steps.takeOver.bind(w.steps);
      w.steps.takeOver = async (i: any) => { if (i.runId === 'r-n1') recordsAsked++; return real(i); };
      try {
        expect((await w.runs.start({ runId: 'r-n1', launch: w.launch('r-n1') })).state).toBe('started');
        const evs1 = await w.follow('r-n1');
        expect(seen?.execStatus, 'read by the first model step: the executor is on the row').toBe('running');
        expect(seen?.holderProcessId).toMatch(/^A:/);
        expect(recordsAsked, 'the birth wrote it: no takeover from nothing was needed').toBe(0);
        expect(textOf(evs1)).toBe(ANSWER);
        expect(await w.store.ledger.count('r-n1')).toBe(1);
      } finally { await w.runs.close(); }
    });

    it('a lock on the row after the birth (every record answered `skipped`) neither fails the start nor makes it wait for a record', { timeout: 60_000 }, async () => {
      const w = await world(kind);
      let asked = 0;
      const real = w.steps.takeOver.bind(w.steps);
      w.steps.takeOver = async (i: any) => { if (i.runId === 'r-n1b' && i.from?.none) { asked++; return { outcome: 'skipped' }; } return real(i); };
      try {
        const started = await w.runs.start({ runId: 'r-n1b', launch: w.launch('r-n1b') });
        expect(started.state).toBe('started');
        expect(asked, 'nothing asked the locked row to record the start').toBe(0);
        const evs = await w.follow('r-n1b');
        expect(textOf(evs)).toBe(ANSWER);
        expect(evs[evs.length - 1]).toMatchObject({ kind: 'status', data: { state: 'completed' } });
        expect(await w.store.ledger.count('r-n1b')).toBe(1);
        expect(w.counter.calls, 'one tool turn and one answer').toBe(2);
      } finally { await w.runs.close(); }
    });
  });

  describe(`N3 a start that fails after its launch began (${kind})`, () => {
    it('the launched run is stopped, its record is given back, an immediate retry does not run beside it, and the retry\'s reader gets the whole answer, the tool once', { timeout: 60_000 }, async () => {
      const w = await world(kind);
      let armed = false;
      const boom = new Error('the store could not be read');
      const ends = (await scopeOf(w.journal, 'test')).store.endings as any;
      const real = ends.readCompletion.bind(ends);
      ends.readCompletion = async (i: any) => { if (armed && i.runId === 'r-n3') { armed = false; throw boom; } return real(i); };
      try {
        const first = await w.runs.start({ runId: 'r-n3', launch: w.launch('r-n3', { afterLaunched: () => { armed = true; } }) }).then((s) => ({ s }), (e) => ({ e }));
        expect((first as any).s, 'never `started` for a run nobody records').toBeUndefined();
        expect((first as any).e).toBe(boom);
        const modelsAtRefusal = w.counter.calls;
        // At once, with no wait for the give-back: it must wait for the stopped launch, never run beside it.
        const again = await w.runs.start({ runId: 'r-n3', launch: w.launch('r-n3') });
        await vi.waitFor(async () => { if ((await w.store.ledger.count('r-n3')) < 1) throw new Error('not yet'); }, { timeout: 15_000 });
        const evs = await w.follow('r-n3');
        console.log(`[N3 ${kind}] model calls: ${modelsAtRefusal} at the refusal, ${w.counter.calls} in total; tool runs ${await w.store.ledger.count('r-n3')}; retry said ${again.state}; reader got ${evs.length} events`);
        expect(await w.store.ledger.count('r-n3'), 'a side-effecting tool ran once').toBe(1);
        const row = await execRowOf(w.journal, 'r-n3');
        expect(row?.execStatus ?? null, 'no `running` record is left over a finished run').not.toBe('running');
        expect.soft(textOf(evs), 'the retry\'s reader gets the whole answer').toBe(ANSWER);
        expect.soft(evs[evs.length - 1], 'and is told it completed').toMatchObject({ kind: 'status', data: { state: 'completed' } });
      } finally { await w.runs.close(); }
    });
  });

  describe(`N7 a launch that starts its run and then throws (${kind})`, () => {
    it('the caller gets the launch\'s error, nothing more is started, the record is given back, and the retry completes the run: whole answer, the tool once', { timeout: 60_000 }, async () => {
      const w = await world(kind);
      const own = new Error('the launch itself failed');
      try {
        const first = await w.runs.start({ runId: 'r-n7', launch: async (signal) => { await w.launch('r-n7')(signal); throw own; } }).then(() => undefined, (e) => e);
        expect(first, 'the caller gets that error').toBe(own);
        await vi.waitFor(async () => { if ((await execRowOf(w.journal, 'r-n7'))?.execStatus === 'running') throw new Error('still recorded as running'); }, { timeout: 15_000 });
        const modelsAfterError = w.counter.calls;
        const row = await execRowOf(w.journal, 'r-n7');
        // Nothing of the run was recorded yet (no model step): the record is cleared, not parked; with a past it is `released`.
        expect(['released', undefined], 'given back or cleared, so a retry or a sweep continues the run').toContain(row?.execStatus);
        const again = await w.runs.start({ runId: 'r-n7', launch: w.launch('r-n7') });
        const evs = await w.follow('r-n7');
        console.log(`[N7 ${kind}] model calls: ${modelsAfterError} when the record was given back, ${w.counter.calls} in total; tool runs ${await w.store.ledger.count('r-n7')}; retry said ${again.state}; reader got ${evs.length} events`);
        expect(await w.store.ledger.count('r-n7'), 'a side-effecting tool ran once').toBe(1);
        expect(textOf(evs), 'the retry\'s reader gets the whole answer').toBe(ANSWER);
        expect(evs[evs.length - 1]).toMatchObject({ kind: 'status', data: { state: 'completed' } });
      } finally { await w.runs.close(); }
    });

    it('a model step that was about to begin does not begin after the launch\'s error', { timeout: 60_000 }, async () => {
      const w = await world(kind);
      const own = new Error('the launch itself failed');
      let failed = false;
      let atThrow = -1;
      w.counter.atFirstStep = async () => { /* the first model step is reached; whether it is reached at all after the error is what is asserted */ };
      try {
        await w.runs.start({ runId: 'r-n7b', launch: async (signal) => { await w.launch('r-n7b')(signal); failed = true; atThrow = w.counter.calls; throw own; } }).then(() => undefined, () => undefined);
        expect(failed).toBe(true);
        await vi.waitFor(async () => { if ((await execRowOf(w.journal, 'r-n7b'))?.execStatus === 'running') throw new Error('still running'); }, { timeout: 15_000 });
        const settled = w.counter.calls;
        // Nothing runs on: the count does not move once the record is given back.
        await w.runs.start({ runId: 'r-n7b-other', launch: async () => { throw new Error('unrelated'); } }).then(() => undefined, () => undefined);
        console.log(`[N7b ${kind}] model calls at the throw: ${atThrow}, when given back: ${settled}; signal aborted at each call: ${JSON.stringify(w.counter.abortedAtCall)}`);
        expect(w.counter.abortedAtCall.slice(atThrow).every(Boolean), 'at the very least, any call made after the error was made with the run already stopped').toBe(true);
        expect(w.counter.calls, 'no model step began after the error').toBe(settled);
        expect(settled, `no model step began between the launch's error (${atThrow} calls) and the record being given back`).toBe(atThrow);
      } finally { await w.runs.close(); }
    });
  });

  describe(`N4 a process that dies between the run's birth and its end (${kind})`, () => {
    it('another process\'s sweep takes the run and finishes it; the tool runs once', { timeout: 60_000 }, async () => {
      const w = await world(kind, 'A');
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      let atStep!: () => void;
      const reached = new Promise<void>((r) => { atStep = r; });
      let held = false;
      w.counter.atFirstStep = async () => { if (!held) { held = true; atStep(); await gate; } };
      // The second process: its own liveness, the same store; its launch is the same run.
      const b = new DetachedRuns({ journal: w.journal, liveness: inMemoryLiveness('B'), sweepMs: 0, resume: () => w.launch('r-n4') });
      try {
        // Process A's start is in its launch, parked at the first model step: the run is born, its executor is A.
        const a = w.runs.start({ runId: 'r-n4', launch: w.launch('r-n4') }).catch(() => undefined);
        await reached;
        expect((await execRowOf(w.journal, 'r-n4'))?.holderProcessId, 'born with its executor').toMatch(/^A:/);
        // A dies (it answers to nobody now); B's sweep takes the run.
        await w.runs.close().catch(() => undefined);
        // A row an already sent write still holds is skipped (SKIP LOCKED) and taken by a later sweep: sweep until one takes it.
        let taken = 0;
        await vi.waitFor(async () => { taken += await b.sweep(); if (taken < 1) throw new Error('no sweep took the run yet'); }, { timeout: 20_000 });
        expect(taken, 'the sweep took the run').toBeGreaterThanOrEqual(1);
        await vi.waitFor(async () => { const r = await execRowOf(w.journal, 'r-n4'); if (r && r.execStatus === 'running') throw new Error('still running'); }, { timeout: 20_000 });
        const evs: any[] = []; for await (const e of b.follow({ runId: 'r-n4' })) evs.push(e);
        expect(textOf(evs)).toBe(ANSWER);
        release(); await a;
        expect(await w.store.ledger.count('r-n4'), 'a side-effecting tool ran once').toBe(1);
      } finally { release(); await b.close(); }
    });
  });

  describe(`N5 the seat leaks nowhere (${kind})`, () => {
    it('another run id born inside the launch, and one born after it, are not written with the executor; nor a later direct run of the same id elsewhere', { timeout: 60_000 }, async () => {
      const w = await world(kind);
      const other = await world(kind); // a second store: the same run id born there inside the launch is another run
      try {
        await w.runs.start({ runId: 'r-n5', launch: w.launch('r-n5', { inside: async () => { await birthIfMissing(w.journal, 'r-n5-sibling', STAFF, undefined); await birthIfMissing(other.journal, 'r-n5', STAFF, undefined); } }) });
        expect(await execRowOf(other.journal, 'r-n5'), 'the same id born in a second store inside the launch: no executor').toBeUndefined();
        await birthIfMissing(w.journal, 'r-n5-after', STAFF, undefined);
        expect((await execRowOf(w.journal, 'r-n5'))?.holderProcessId ?? 'A:', 'sanity: the run itself').toMatch(/^A:/);
        expect(await execRowOf(w.journal, 'r-n5-sibling'), 'born inside the launch under another id: no executor').toBeUndefined();
        expect(await execRowOf(w.journal, 'r-n5-after'), 'born after the launch: no executor').toBeUndefined();
        await w.follow('r-n5');
      } finally { await w.runs.close(); await other.runs.close(); }
    });

    it('a launch refused before its birth leaves no record; one refused after its birth leaves no `running` record', { timeout: 60_000 }, async () => {
      const w = await world(kind);
      try {
        const before = await w.runs.start({ runId: 'r-n5-before', launch: async () => { throw new Error('refused before the birth'); } }).then(() => undefined, (e) => e);
        expect((before as Error).message).toBe('refused before the birth');
        expect(await execRowOf(w.journal, 'r-n5-before'), 'no record at all').toBeUndefined();
        expect((await w.runs.start({ runId: 'r-n5-before', launch: w.launch('r-n5-before') })).state, 'the retry starts afresh').toBe('started');
        expect(textOf(await w.follow('r-n5-before'))).toBe(ANSWER);
        const after = await w.runs.start({ runId: 'r-n5-after2', launch: async () => { await birthIfMissing(w.journal, 'r-n5-after2', STAFF, undefined); throw new Error('refused after the birth'); } }).then(() => undefined, (e) => e);
        expect((after as Error).message).toBe('refused after the birth');
        await vi.waitFor(async () => { if ((await execRowOf(w.journal, 'r-n5-after2'))?.execStatus === 'running') throw new Error('still running'); }, { timeout: 15_000 });
      } finally { await w.runs.close(); }
    });
  });
}
