// A repeat on another channel is a repeat of work that MAY have run, from the moment the work starts.
//
// The cross-channel id (XID: "this person's work with this business identity was done, here is where")
// was written AFTER the call's `succeeded` record, best-effort. Where that id is a DECISION — a
// duplicate policy that refuses ('block', 'skip', 'reflect') or asks ('suspend') — a process that died
// between the record and the id, or in the body, left nothing for the other channel to find. Measured
// on the headless preset with a transactional tool: the same payment from a second channel ran again
// (paid = 2; without the death it is refused, paid = 1), and resuming the first run did not write the
// id back, so the gap was permanent.
//
// The id is now claimed IN FLIGHT before the effect (compare-and-set), like the duplicate marker: an
// in-flight id met by another call is "may have run" (blocked or asked about), never "nothing"; a stale
// one is taken over only by the call that left it; success completes it; a failure before the body
// gives it back. Under 'warn' the id stays what it was — written after success, best-effort.
// Postgres runs when GNL_PG_URL is set.
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import { durableTool } from '../src/durable-tool.js';
import { InMemoryStorage, type Storage, purgeResource, withOrg } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { createGnl } from '../src/registry.js';
import { inMemoryLiveness, beginDrain, endDrain, RunDrainedError } from '../src/process-liveness.js';
import type { DurableCtx, Journal } from '../src/journal.js';
import { anotherProcess, aroundEach } from './own-journal.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { xidOnStore, ageCallRows, ageSideRows } from './store-side-rows.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { hookCalls, type HookedCall } from './fixtures/hook-writes.js';
import { scopeOf } from '../src/store-scope.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });

const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:')],
];
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    const s = new PostgresStorage({ connectionString: PG_URL });
    ends.push(() => s.close());
    return s;
  }]);
}
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const settled = <T>(p: Promise<T>) => p.then((v) => v, (e) => e);

/**
 * The journal of a process that dies at its first write `dies` picks: that write never lands or returns, and nothing
 * of that process's reaches the store afterwards. The process is the async context its calls run in (`dyingHere`): the
 * hooks sit on the store in place, since a call-mode call's writes are the store's operations, not journal members.
 */
const dyingHere = new AsyncLocalStorage<{ dead: boolean }>();
async function diesAt(storage: Storage, dies: (call: HookedCall) => boolean, onDeath: () => void = () => {}): Promise<Journal> {
  const around = (call: HookedCall, next: () => unknown): unknown => {
    const me = dyingHere.getStore();
    if (!me) return next();
    if (me.dead) return new Promise(() => {});
    if (call.write && dies(call)) { me.dead = true; onDeath(); return new Promise(() => {}); }
    return next();
  };
  // A store-made journal of its own over the same store (a hand-made Proxy has no port, PL75d); another process, with no
  // liveness on the store (as one cut off from it is judged, its session gone): its claims are judged by their age.
  const journal = anotherProcess(storage.runs) as unknown as Journal;
  await hookCalls(storage.runs, around, { scopeOf });
  await hookCalls(journal, around);
  return journal;
}
/** Runs `f` as the dying process. */
const asDying = <T>(f: () => T): T => dyingHere.run({ dead: false }, f);

/**
 * The same store, read by a process whose shared clock is `ms` later: the store's clock is the only clock (a view's own
 * `now` is not read), so the passage of time is the stamps of the store's rows moving `ms` into the past.
 */
async function later(storage: Storage, ms: number): Promise<Journal> {
  if (ms > 0) { await ageCallRows(storage.runs, ms); await ageSideRows(storage.runs, { kinds: ['dup', 'xid', 'sem'] }, ms); }
  // Another process, with no liveness on the store: its claims are judged by their age.
  return anotherProcess(storage.runs) as unknown as Journal;
}

/** The call's success: the store's one operation that ends the call as succeeded (it carries the call's side rows). */
const isCallSuccess = (call: HookedCall) => call.name === 'toolCalls.endCall' && (call.input?.ending as { state?: string } | undefined)?.state === 'succeeded';

type Action = 'block' | 'suspend' | 'skip' | 'reflect' | 'warn';
// One person per test: the Postgres store is shared by every test in the file.
let USER = '';
beforeEach(() => { USER = `u-${unique()}`; });
/** The same id as the store's side row names it (a call-mode call's cross-channel id lives there). */
const ID_PLAN = () => ({ resourceId: USER, toolName: 'pay', identity: { ref: 'f-9' } });

function payTool(counter: { paid: number }, body?: () => Promise<unknown>, extra: Record<string, unknown> = {}) {
  return {
    sideEffect: true, semanticIdentity: { keys: ['ref'], amountFields: ['amount'] },
    recover: async () => ({ done: false as const }),
    execute: async () => { counter.paid++; if (body) return body(); return { ok: counter.paid }; },
    ...extra,
  };
}
const ctxOf = (journal: Journal, runId: string, channel: string, action: Action, more: Record<string, unknown> = {}) =>
  ({ journal, runId, channel, identity: { kind: 'user', id: USER, runId }, limits: { sideEffectDuplicates: action }, ...more }) as unknown as DurableCtx;
const pay = (tool: object, ctx: DurableCtx, toolCallId: string) =>
  durableTool(tool as any, ctx, 'pay').execute!({ ref: 'F-9', amount: 50 }, { toolCallId } as any);

/** What a refusal or a question looks like: the call did not run. */
function expectNotRun(out: unknown, action: Action): void {
  const o = out as { __gnl_limit_exceeded?: { kind?: string }; __gnl_suspend?: { kind?: string } };
  if (action === 'suspend') expect(o.__gnl_suspend?.kind).toBe('duplicate');
  else expect(o.__gnl_limit_exceeded?.kind).toBe('duplicateSideEffect');
}

/** recover() that tells the truth: the effect landed when the counter says so. `asked` counts the questions. */
const honestRecover = (counter: { paid: number }, asked: { n: number }) => async () => {
  asked.n++;
  return counter.paid > 0 ? { done: true as const, output: { ok: counter.paid } } : { done: false as const };
};

describe.each(STORES)('a cross-channel id is claimed before the effect — %s', (_name, make) => {
  for (const action of ['block', 'suspend', 'skip', 'reflect'] as const) {
    // AA2 (round 7), moved with the store: a call-mode call's success is ONE store operation (`toolCalls.endCall`) that
    // lands the side rows in its own transaction, so the id is no longer completed before the record. The death moves to
    // the nearest real moment, right before that operation: the id still stands in flight, the record open. (An in-process death, `diesAt`; the real-process SIGKILL form of
    // this window is an-engine-killed-after-its-side-records-before-its-success-leaves-the-call-open.test.ts.)
    it(`'${action}': the process dies after the id and before the call's success record; the same work from another channel does not run again`, async () => {
      const storage = await make();
      const counter = { paid: 0 };
      const died = gate();
      const dying = await diesAt(storage, isCallSuccess, died.open);
      void asDying(() => pay(payTool(counter), ctxOf(dying, `ch-${unique()}`, 'chat', action), 'a1'));
      await died.p;
      expect(counter.paid).toBe(1);
      // The id is claimed in flight before the effect; the call's success (one store operation that carries the side rows
      // in its own transaction) is what completes it, and the process died right before that operation.
      const id = await xidOnStore(storage.runs, ID_PLAN());
      expect({ written: id !== undefined, inFlight: id?.inFlight, released: id?.released }, 'setup: the id stands in flight at the death').toEqual({ written: true, inFlight: true, released: undefined });
      for (const ms of [0, 120_000]) {
        const out = await settled(pay(payTool(counter), ctxOf(await later(storage, ms), `bt-${unique()}`, 'batch', action), `b-${ms}`));
        expect(counter.paid).toBe(1);
        expectNotRun(out, action);
      }
    });

    it(`'${action}': the process dies in the body; the same work from another channel, live or after the claim TTL, does not run`, async () => {
      const storage = await make();
      const counter = { paid: 0 };
      const inBody = gate();
      void pay(payTool(counter, async () => { inBody.open(); return new Promise(() => {}); }), ctxOf(storage.runs, `ch-${unique()}`, 'chat', action), 'a1');
      await inBody.p;
      for (const ms of [0, 120_000]) {
        const out = await settled(pay(payTool(counter), ctxOf(await later(storage, ms), `bt-${unique()}`, 'batch', action), `b-${ms}`));
        expect(counter.paid).toBe(1);
        expectNotRun(out, action);
      }
    });
  }

  it('resuming the run that died after the id and before its success record asks recover() first and does not run the body', async () => {
    const storage = await make();
    const counter = { paid: 0 };
    const asked = { n: 0 };
    const tool = () => payTool(counter, undefined, { recover: honestRecover(counter, asked) });
    const runId = `ch-${unique()}`;
    const died = gate();
    const dying = await diesAt(storage, isCallSuccess, died.open);
    void asDying(() => pay(tool(), ctxOf(dying, runId, 'chat', 'block'), 'a1'));
    await died.p;
    expect(counter.paid, 'setup: the body ran once before the death').toBe(1);
    // The call's record is open (its success was not written): the resume asks the ladder — recover() first — and
    // recover() says done, so the call is answered from it, with no second effect, and the id names the call.
    expect(await pay(tool(), ctxOf(await later(storage, 120_000), runId, 'chat', 'block'), 'a1')).toEqual({ ok: 1 });
    expect(asked.n, 'the resume asked recover()').toBeGreaterThan(0);
    expect(counter.paid, 'recover() said done: the body did not run again').toBe(1);
    const rec = await xidOnStore(storage.runs, ID_PLAN());
    expect(rec?.inFlight).toBeUndefined();
    expect(rec?.first).toMatchObject({ runId, toolCallId: 'a1' });
    // And the other channel now meets the completed work.
    expectNotRun(await pay(tool(), ctxOf(await later(storage, 120_000), `bt-${unique()}`, 'batch', 'block'), 'b1'), 'block');
    expect(counter.paid).toBe(1);
  });

  it('a stale in-flight id is taken over by the call that left it, and that call completes it', async () => {
    const storage = await make();
    const counter = { paid: 0 };
    const runId = `ch-${unique()}`;
    const inBody = gate();
    void pay(payTool(counter, async () => { inBody.open(); return new Promise(() => {}); }), ctxOf(storage.runs, runId, 'chat', 'block'), 'a1');
    await inBody.p;
    // Its crash ladder says the effect did not land (recover: not done) and runs it again.
    expect(await pay(payTool(counter), ctxOf(await later(storage, 120_000), runId, 'chat', 'block'), 'a1')).toEqual({ ok: 2 });
    expect(counter.paid).toBe(2);
    const rec = await xidOnStore(storage.runs, ID_PLAN());
    expect(rec?.inFlight).toBeUndefined();
    expect(rec?.first).toMatchObject({ runId, toolCallId: 'a1' });
    // And the other channel now meets the completed id.
    expectNotRun(await pay(payTool(counter), ctxOf(await later(storage, 120_000), `bt-${unique()}`, 'batch', 'block'), 'b1'), 'block');
    expect(counter.paid).toBe(2);
  });

  it('a failure before the body starts gives the id back; the other channel then runs the work once', async () => {
    const storage = await make();
    const counter = { paid: 0 };
    const runId = `ch-${unique()}`;
    // A call that stops after its claims and before its body: the process begins draining in between
    // (its lookup() is the last thing before the body). This used to be an approval that could not be
    // spent (`approvalScope: 'attempt'`, removed); a drain is the same moment without it.
    const ctx = ctxOf(storage.runs, runId, 'chat', 'block', { limits: { sideEffectDuplicates: 'block' } });
    const drains = payTool(counter, undefined, { lookup: async () => { beginDrain(); return { exists: false as const }; } });
    try {
      await expect(pay(drains, ctx, 'a1')).rejects.toThrow(RunDrainedError);
    } finally { endDrain(); }
    expect(counter.paid).toBe(0);
    expect(await pay(payTool(counter), ctxOf(storage.runs, `bt-${unique()}`, 'batch', 'block'), 'b1')).toEqual({ ok: 1 });
    expect(counter.paid).toBe(1);
  });

  it('a failure in the body gives the id back, as it gives the duplicate marker back', async () => {
    const storage = await make();
    const counter = { paid: 0 };
    await expect(pay(payTool(counter, async () => { throw new Error('declined'); }), ctxOf(storage.runs, `ch-${unique()}`, 'chat', 'block'), 'a1')).rejects.toThrow('declined');
    expect(await pay(payTool(counter), ctxOf(storage.runs, `bt-${unique()}`, 'batch', 'block'), 'b1')).toEqual({ ok: 2 });
  });

  it('a live attempt keeps its in-flight id past the claim TTL and the dedup window', async () => {
    const storage = await make();
    const counter = { paid: 0 };
    const TTL = 150;
    const inBody = gate();
    const finish = gate();
    const limits = { sideEffectDuplicates: { action: 'block', ttlMs: 100 } };
    const a = settled(pay(payTool(counter, async () => { inBody.open(); await finish.p; return { ok: 1 }; }, { claimTtlMs: TTL }), ctxOf(storage.runs, `ch-${unique()}`, 'chat', 'block', { limits }), 'a1'));
    await inBody.p;
    await sleep(TTL * 3);
    const b = settled(pay(payTool(counter, undefined, { claimTtlMs: TTL }), ctxOf(storage.runs, `bt-${unique()}`, 'batch', 'block', { limits }), 'b1'));
    await Promise.race([b, sleep(200)]);
    expect(counter.paid).toBe(1);
    finish.open();
    expectNotRun(await b, 'block');
    expect(await a).toEqual({ ok: 1 });
    expect(counter.paid).toBe(1);
  });

  it("'warn' keeps the id best-effort: nothing is claimed before the effect", async () => {
    const storage = await make();
    const counter = { paid: 0 };
    const inBody = gate();
    const finish = gate();
    const a = settled(pay(payTool(counter, async () => { inBody.open(); await finish.p; return { ok: 1 }; }), ctxOf(storage.runs, `ch-${unique()}`, 'chat', 'warn'), 'a1'));
    await inBody.p;
    // A call-mode call's id is the store's side row (B4 S2.2 (c)); the journal key holds none either way.
    expect(await xidOnStore(storage.runs, ID_PLAN())).toBeUndefined();
    finish.open();
    await a;
    expect(await xidOnStore(storage.runs, ID_PLAN())).toMatchObject({ first: { toolCallId: 'a1' } });
  });

  it('an in-flight id is erased with the person, and the attempt finishing afterwards does not write it back', async () => {
    const storage = await make();
    const counter = { paid: 0 };
    const inBody = gate();
    const finish = gate();
    const a = settled(pay(payTool(counter, async () => { inBody.open(); await finish.p; return { ok: 1 }; }), ctxOf(storage.runs, `ch-${unique()}`, 'chat', 'block'), 'a1'));
    await inBody.p;
    expect(await xidOnStore(storage.runs, ID_PLAN())).toMatchObject({ inFlight: true });
    await purgeResource(storage.runs, USER);
    expect(await xidOnStore(storage.runs, ID_PLAN())).toBeUndefined();
    finish.open();
    await a;
    expect(await xidOnStore(storage.runs, ID_PLAN())).toBeUndefined();
  });

  it("one organization's in-flight id does not reach another organization's same person", async () => {
    const storage = await make();
    const counter = { paid: 0 };
    const inBody = gate();
    void pay(payTool(counter, async () => { inBody.open(); return new Promise(() => {}); }), ctxOf(withOrg(storage.runs, `oa${unique()}`), `ch-${unique()}`, 'chat', 'block'), 'a1');
    await inBody.p;
    expect(await pay(payTool(counter), ctxOf(withOrg(storage.runs, `ob${unique()}`), `bt-${unique()}`, 'batch', 'block'), 'b1')).toEqual({ ok: 2 });
  });

  it('headless preset, transactional tool: a death before the id leaves a repeat from another channel refused', async () => {
    const storage = await make();
    let paid = 0;
    const tool = {
      description: 'pay', sideEffect: true, effectClass: 'transactional', recover: async () => ({ done: false as const }),
      semanticIdentity: { keys: ['ref'], amountFields: ['amount'] }, execute: async () => { paid++; return { ok: true }; },
    };
    const model = (id: string) => createMockModel(async ({ prompt }: any) =>
      countToolResults(prompt) === 0 ? toolCallResult('pay', id, { ref: 'F-9', amount: 50 }) : finalTextResult('ok'));
    const ch1 = `ch1-${unique()}`;
    const died = gate();
    const dying = await diesAt(storage, isCallSuccess, died.open);
    // A death simulated INSIDE this process: a store's process liveness would (rightly) call it alive, so
    // both registries run with this process's own in-memory identity, as a single process does.
    void asDying(() => createGnl({ journal: dying as any, liveness: inMemoryLiveness(), preset: 'headless', agents: { p: { model: model('a1'), tools: { pay: tool } } } })
      .run('p', { runId: ch1, prompt: 'pay', threadId: `thread-A-${ch1}`, resourceId: USER, channel: 'chat' }));
    await died.p;
    expect(paid).toBe(1);
    const second = await createGnl({ journal: storage.runs as any, liveness: inMemoryLiveness(), preset: 'headless', agents: { p: { model: model('b1'), tools: { pay: tool } } } })
      .run('p', { runId: `bt1-${unique()}`, prompt: 'pay', threadId: `thread-B-${ch1}`, resourceId: USER, channel: 'batch' })
      .then(() => 'finished', (e) => `refused: ${String(e?.message)}`);
    expect(paid).toBe(1);
    expect(second).toMatch(/^refused/);
  });
}, 60_000);
