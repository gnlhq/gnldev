/**
 * `@gnldev/durable/testing` — the conformance kit of the store's contract (`@gnldev/durable/contract`), for any
 * store: the ones shipped here and one you build yourself.
 *
 * WHY. What the engine asks of a store is more than its types: a claim that many workers race on must let exactly
 * one win (exactly-once rests on it), a batch must land whole or not at all, counters must be exact, the clock must
 * be the store's, and a deletion must take what the model says a thread, a run or a person owns, and nothing else,
 * even when the process dies half-way. `storageConformance` holds a store to those promises.
 *
 * SHAPE. One call registers the scenarios with the caller's test runner: it takes `describe` and `it`, and asserts
 * with `node:assert`, so vitest, jest, mocha and `node:test` all run it and none of them is a dependency of this
 * package. A scenario gets a fresh store from `make` and closes it after. The world a deletion scenario deletes from
 * is written the way the engine writes it: by real runs (`runDurable`) on the store, never by raw rows. A process
 * dying mid-operation is the store layer's own fault injection (store/faults.ts) in the store's connection: a chosen
 * statement of a chosen operation fails, so nothing bypasses the store.
 */
import assert from 'node:assert/strict';
import { jsonSchema, stepCountIs, tool, type ToolSet } from 'ai';
import { refuseUnknownNames } from '@gnldev/options';
import { STORAGE_CONFORMANCE_NAMES } from './option-names.js';
import { toJournal, oneExisted, manyExisted, type Storage, type WorkRecord } from './storage.js';
import { missingGuarantees, type Journal, type JournalReader, type RunListQuery, type RunSummary } from './journal.js';
import { withOrg } from './organization.js';
import { purgeThread, purgeRun, purgeResource } from './retention.js';
import { ThreadRunsInFlightError } from './errors.js';
import { runDurable } from './run.js';
import { cancelAgentRun } from './cancel.js';
import { createAgentTool } from './agent-tool.js';
import { echoModel, toolCallingModel } from './mock-model.js';
import { user } from './contract/identity.js';
import { openedStore } from './bundled-store.js';
import { scopeOf } from './store-scope.js';
import { workHeldReady, workTakeReady } from './store-handles.js';
import { missingStoreGuarantees } from './store/guarantees.js';
import { storeWithFaults } from './store/open.js';
import { faultSeams, type Fault } from './store/faults.js';
import { boundPort, portOfGiven, registerMade } from './store/link.js';
import { writeOrg } from './store/restriction.js';
import type { Store } from './store/port.js';
import { vectorStoreConformance } from './vector-conformance.js';

// ── The storage: the store's contract and every port a Storage hands the engine ──────────────────────

/**
 * A part of a store the kit holds beside its run handle (`runs`: the contract's guarantees and the deletions, held
 * for every store). Each one named in `ports` is held whole, and fails if the store does not have it.
 */
export type StoragePort = 'work' | 'vectors' | 'memory' | 'liveness' | 'upgrade';

/** The test runner's registration functions, and what the kit may assume of the store. */
export interface StorageConformanceOptions {
  /** Your runner's `describe` (vitest, jest, mocha, `node:test`). */
  describe: (name: string, fn: () => void) => unknown;
  /**
   * Your runner's `it`. With `timeout` set it also gets a third argument — `timeout` plus a second — for a runner
   * that reads one (vitest, jest), so its own default does not cut a scenario before `timeout` does; a runner that
   * does not (`node:test`, mocha) ignores it.
   */
  it: (name: string, fn: () => Promise<void>, timeout?: number) => unknown;
  /**
   * Per-scenario limit in ms, enforced by the kit itself on every runner: a scenario still running then fails, naming
   * the limit, and its store is closed. Unset, the runner's own limit is the only one.
   */
  timeout?: number;
  /**
   * The ports this store offers beside its runs. Each one named is held whole, and fails if the store does not have
   * it; one left out is not checked, and is not claimed. Default: every port.
   */
  ports?: readonly StoragePort[];
  /**
   * A second handle on the SAME data — what another process would open. With it, a liveness is checked from that
   * other side too (alive while held, dead once closed), and racing creates are sent through both handles.
   */
  reopen?: (s: Storage) => Storage | Promise<Storage>;
}

const STORAGE_PORTS: readonly StoragePort[] = ['work', 'vectors', 'memory', 'liveness', 'upgrade'];

/** The options of the kit of the removed key-value port, refused by name with the reason. */
const REMOVED_KIT_OPTIONS = {
  exactClaim: 'was removed: it excused a test double that cannot report a lost claim; every store the contract accepts reports one (atomicClaim).',
  pageWalk: 'was removed: it excused a test double that cannot read a second page; every store the contract accepts pages its run list.',
  clock: 'was removed: the clock is always the store\'s own (storeClock), and is checked as epoch milliseconds that do not run backwards.',
  workCas: 'was removed: the work handle has no putIfMatch any more; a job\'s owner token is fenced by the store (compareAndSet).',
  serialisesAppends: 'was removed: it excused a test double that cannot order concurrent appends; every store the contract accepts orders them.',
} as const;

/**
 * Register the conformance scenarios of the store's contract: the guarantees the engine builds on (C1–C6), the
 * deletions (D1–D7, with a process killed at every statement of a thread's deletion), then every port the store says
 * it offers. What a store runs before it is called one, in one call.
 *
 * ```ts
 * import { describe, it } from 'vitest';
 * import { storageConformance } from '@gnldev/durable/testing';
 * storageConformance('my store', () => new MyStorage(), { describe, it });
 * ```
 */
export function storageConformance(
  name: string,
  make: () => Storage | Promise<Storage>,
  opts: StorageConformanceOptions,
): void {
  refuseUnknownNames('storageConformance', opts, STORAGE_CONFORMANCE_NAMES, REMOVED_KIT_OPTIONS);
  const { ports = STORAGE_PORTS, reopen } = opts;
  const open = async () => { const s = await make(); await s.init?.(); return s; };
  const limit = opts.timeout;
  // The limit is the kit's own timer, not only an argument to `it`: `node:test` takes its options before the function
  // and mocha reads `this.timeout()`, so a third argument is dropped there.
  const within = async (title: string, run: Promise<void>, closing: () => Promise<void>) => {
    if (limit === undefined) return run;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`storage conformance — ${name}: '${title}' did not finish within ${limit} ms`)), limit); });
    try { await Promise.race([run, late]); } catch (e) { await closing().catch(() => undefined); throw e; } finally { clearTimeout(timer); }
  };
  const extra = (): [number?] => (limit === undefined ? [] : [limit + 1_000]);
  const scenario = (port: StoragePort | 'runs', title: string, body: (s: Storage) => Promise<void>) => {
    if (port !== 'runs' && !ports.includes(port)) return;
    opts.it(title, async () => {
      const s = await open();
      const close = async () => { await s.close?.(); };
      try {
        if (port !== 'runs') {
          const offered = port === 'liveness' ? s.processLiveness : port === 'upgrade' ? s.upgrade : s[port];
          assert.ok(offered, `the store says it offers \`${port}\` and has none (leave it out of \`ports\` if it does not offer it)`);
        }
        await within(title, body(s), close);
      } finally { await close(); }
    }, ...extra());
  };

  opts.describe(`storage conformance — ${name}`, () => {
    // ── THE GUARANTEE LIST: what the engine builds on (store/contract-names.ts STORE_GUARANTEES) ─────────────────
    scenario('runs', 'C1 the store is the store layer\'s, and its connection gives every guarantee of the contract', async (s) => {
      assert.deepEqual(missingGuarantees(s), [], 'the storage is not one the store layer made: build it on the store\'s contract');
      assert.deepEqual(missingGuarantees(s.runs), [], 'its run handle is not the store\'s');
      assert.deepEqual(missingStoreGuarantees(await storeOf(s)), [], 'the store\'s connection lacks a guarantee');
    });
    scenario('runs', 'C2 atomicClaim: of many runs racing one cross-run call, the effect runs exactly once and every run that ends reads its answer', async (s) => {
      const k = kit(s);
      const runs = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => runOn(k, k.root, `r-c${i}`, 'ann', undefined, 'charge', 'k-race')));
      assert.equal(k.effects.n, 1, `the effect ran ${k.effects.n} times`);
      assert.ok(runs.some((r) => r.status === 'fulfilled'), `no run ended: ${runs.map((r) => (r.status === 'rejected' ? String(r.reason) : 'ok')).join('; ')}`);
      for (const [i, r] of runs.entries()) {
        if (r.status === 'fulfilled') assert.deepEqual(r.value, [{ charged: true }], `r-c${i} is answered with the one result`);
      }
    });
    scenario('runs', 'C3 compareAndSet: of many takers racing one ready entry exactly one holds it', async (s) => {
      if (!s.work) return; // the ready set is the work port's (W6 holds it whole)
      const set = `cas${Math.random().toString(36).slice(2, 8)}`;
      await s.work.appendReady(`${set}:a`, {}, 'one', { set, kind: 'k', notBefore: 0, now: 1 });
      const got = await Promise.all(Array.from({ length: 12 }, (_, i) => workTakeReady(s.work!, set, { now: 2, holder: { hold: `h${i}`, ttlMs: 60_000 } })));
      assert.equal(got.filter((g) => g !== undefined).length, 1);
      assert.equal((await workHeldReady(s.work, set)).length, 1);
    });
    scenario('runs', 'C4 atomicBatch: a run\'s birth killed at any statement leaves nothing of it, and the birth again succeeds', async (s) => {
      const k = kit(s);
      const f = faultSeams();
      const twin = await storeWithFaults(await storeOf(s), f.seams);
      try {
        const at = await twinAt(twin, k.root);
        const born = (store: Store, a: object, n: number) => store.admission.admit({ ...a, runId: `r-b${n}`, caller: user('ann'), kind: 'agent', startedBy: 'direct', entityName: 'kit', threadId: `t-b${n}` } as never);
        let n = 1;
        for (; ; n++) {
          f.arm({ operation: 'admission.admit', statement: n, mode: { kind: 'throw' } } satisfies Fault);
          const out = await born(twin, at, n).then(() => undefined, (e: unknown) => e);
          if (out === undefined) break;
          assert.match(String(out), /injected fault/, `statement ${n}: ${String(out)}`);
          assert.equal(await k.root.readRun!(`r-b${n}`).then((e) => e.length, () => 0), 0, `statement ${n}: the run's records stay`);
          assert.deepEqual((await listAll(k.root, { threadId: `t-b${n}` })).map((r) => r.runId), [], `statement ${n}: the run is listed`);
          assert.equal(await threadOf(s, k.root, `t-b${n}`), undefined, `statement ${n}: its thread was created`);
          const again = await scopeOf(k.root, 'storageConformance');
          await born(again.store, again.at, n);
          assert.deepEqual((await listAll(k.root, { threadId: `t-b${n}` })).map((r) => r.runId), [`r-b${n}`], `statement ${n}: the birth again`);
        }
        assert.ok(n > 2, 'a run\'s birth is several statements in one transaction');
      } finally { await twin.close(); }
    });
    scenario('runs', 'C5 exactCounters: increments are exact under a race, and a negative one subtracts', async (s) => {
      await Promise.all(Array.from({ length: 40 }, () => s.runs.incrBy('kit:counter', { n: 1, m: 2 })));
      await s.runs.incrBy('kit:counter', { n: -5 });
      assert.deepEqual(await s.runs.getCounters('kit:counter'), { n: 35, m: 80 });
      assert.equal(await s.runs.getCounters('kit:none'), undefined);
    });
    scenario('runs', 'C6 storeClock: the store has a clock, it reads as epoch milliseconds, and it does not run backwards', async (s) => {
      let last = await s.runs.now();
      assert.ok(Number.isInteger(last) && last > Date.UTC(2020, 0, 1), `now() is epoch milliseconds: ${last}`);
      for (let i = 0; i < 20; i++) {
        const t = await s.runs.now();
        assert.ok(t >= last, `the clock ran backwards: ${t} after ${last}`);
        last = t;
      }
    });

    // ── The dependents model: what a deletion takes ──────────────────────────────────────────────────────
    scenario('runs', 'D1 deleting a thread takes its runs (a sub-agent too) and its thread — and nothing else', async (s) => {
      const k = kit(s);
      const w = await world(k);
      const before = await view(k);
      await purgeThread(k.root, 't-a');
      assertRemoved(before, await view(k), w.root.thread['t-a']!, 'purgeThread(t-a)');
      assert.deepEqual((await listAll(k.root, { threadId: 't-a' })).map((r) => r.runId), []);
    });
    scenario('runs', 'D2 organizations: a root deletion never reaches an organization\'s data, and an organization\'s never the root\'s', async (s) => {
      const k = kit(s);
      const w = await world(k);
      const before = await view(k);
      await purgeThread(k.acme, 't-a');
      assertRemoved(before, await view(k), w.acme.thread['t-a']!, 'acme purgeThread(t-a)');
      const mid = await view(k);
      await purgeRun(k.root, 'r-a5');
      assertRemoved(mid, await view(k), w.root.run['r-a5']!, 'root purgeRun(r-a5)');
    });
    scenario('runs', 'D3 a thread with a run in flight is refused and left whole, until the caller says the run is abandoned', async (s) => {
      const k = kit(s);
      await world(k);
      const slow = gate();
      const running = runOn(k, k.root, 'r-a9', 'ayse', 't-a', 'slow', undefined, slow).catch(() => undefined);
      await slow.entered;
      try {
        const before = await view(k);
        const err = await purgeThread(k.root, 't-a').then(() => undefined, (e: unknown) => e);
        assert.ok(err instanceof ThreadRunsInFlightError, `refused with ThreadRunsInFlightError, got ${String(err)}`);
        assert.deepEqual(err.runIds, ['r-a9']);
        assert.deepEqual(await view(k), before, 'a refused deletion deletes nothing');
        // A canceled run still inside a step: the step finishes after the cancel, so it is in flight too.
        await cancelAgentRun(k.root, 'r-a9');
        const err2 = await purgeThread(k.root, 't-a').then(() => undefined, (e: unknown) => e);
        assert.deepEqual((err2 as ThreadRunsInFlightError | undefined)?.runIds, ['r-a9']);
        await purgeThread(k.root, 't-a', { allowInFlight: true });
        assert.deepEqual((await listAll(k.root, { threadId: 't-a' })).map((r) => r.runId), []);
        assert.equal(await threadOf(s, k.root, 't-a'), undefined);
      } finally { slow.release(); await running; }
    });
    scenario('runs', 'D4 a thread deletion killed at any statement keeps the thread gated by its owner, and the next attempt finishes it', async (s) => {
      const k = kit(s);
      // ONE world (the seven cases, in an organization of its own), shared by every crash point: each point builds only
      // what a thread deletion touches — a thread of its own with its runs (one delegating to a sub-agent, one making a
      // cross-run claim) — beside a neighbour whose thread id and run id EXTEND the deleted ones, in fresh ids. The points
      // are built a few at a time (each its own person, thread and runs) while the crashes run one by one, each as soon as
      // its point is there. The rest of the world is read once before and once after every point: it is untouched.
      const w = withOrg(k.root, 'd4-world');
      await scope(k, w, 'w');
      const world = await scopeView(k, w, 'w');
      const f = faultSeams();
      const twin = await storeWithFaults(await storeOf(s), f.seams);
      const neighbours = new Set<string>();
      try {
        const purge = async (threadId: string) => twin.memory.purgeThread({ ...(await twinAt(twin, w)), threadId, allowInFlight: true } as never);
        const point = (tag: string) => d4Point(k, w, tag, neighbours);
        // How many statements an uninterrupted deletion is, on the store with the faults (none armed); its end state is
        // the one every interrupted one must reach on its retry: exactly the thread and its runs gone.
        const count = await point('cnt');
        const mark = f.statements.length;
        await purge(count.threadId);
        const n = f.statements.slice(mark).filter((x) => x.operation === 'memory.purgeThread').length;
        assert.ok(n > 3, `the deletion is several statements (${n})`);
        assertRemoved(count.before, await count.view(), count.footprint, 'a clean deletion');
        // The points are built while the crashes run: crash point i waits only for ITS point (built in order, a few at a
        // time, through the kit's own store), and the crashes go one by one through the twin, whose statements alone the
        // faults count — a build beside a crash adds none of its statements to the deletion's.
        type Point = Awaited<ReturnType<typeof point>>;
        const ready: Array<{ promise: Promise<Point>; resolve(p: Point): void; reject(e: unknown): void }> = Array.from({ length: n }, () => {
          let resolve!: (p: Point) => void; let reject!: (e: unknown) => void;
          const promise = new Promise<Point>((ok, no) => { resolve = ok; reject = no; });
          promise.catch(() => undefined);
          return { promise, resolve, reject };
        });
        const next = Array.from({ length: n }, (_, i) => i);
        const building = Promise.all(Array.from({ length: D4_BUILDERS }, async () => {
          for (let i = next.shift(); i !== undefined; i = next.shift()) {
            try { ready[i]!.resolve(await point(String(i + 1).padStart(4, '0'))); } catch (e) { ready[i]!.reject(e); next.length = 0; throw e; }
          }
        }));
        building.catch(() => undefined);
        try {
          await crashes();
        } finally {
          // A crash that failed stops the builders taking more points; the ones under way finish before the twin closes.
          next.length = 0;
          await building.catch(() => undefined);
        }
        await building;
        async function crashes(): Promise<void> {
          for (let i = 1; i <= n; i++) {
            let p = await ready[i - 1]!.promise;
            for (let round = 1; ; round++) {
              const tag = round === 1 ? `${i}` : `${i}-${round}`;
              const from = f.statements.length;
              f.arm({ operation: 'memory.purgeThread', statement: i, mode: { kind: 'throw' } });
              await assert.rejects(purge(p.threadId), /injected fault/, `crash point ${tag}`);
              // A deletion whose transaction was retried (contention with a build beside it) counts the statements of
              // the attempt it abandoned too, so the fault met another statement than the i-th: the point is checked as
              // every point is, then crash point i is made again on a fresh point.
              const retried = f.statements.slice(from).some((x) => x.operation === 'memory.purgeThread' && (x.tx?.attempt ?? 1) > 1);
              const onThread = (await listAll(w, { threadId: p.threadId })).map((r) => r.runId);
              // Gated: while any of it is left, the thread is still its owner's, so another person's run on it is refused.
              if (onThread.length > 0) await assert.rejects(runOn(k, w, `r-intruder-${tag}`, 'bob', p.threadId, 'echo'), (e: unknown) => ['ThreadOwnerMismatchError', 'ThreadNotLiveError'].includes((e as Error).name), `crash point ${tag}: ${onThread.slice(0, 3).join(', ')} still there, and another person's run took the thread`);
              await purgeThread(w, p.threadId);
              assertRemoved(p.before, await p.view(), p.footprint, `crash point ${tag}: the retry finishes the deletion`);
              if (!retried) break;
              assert.ok(round < D4_ROUNDS, `crash point ${i}: the deletion's transaction was retried in ${round} rounds, so its ${i}-th statement was never the one killed`);
              p = await point(`${String(i).padStart(4, '0')}-${round + 1}`);
            }
          }
        }
        // The rest of the world: every run and thread of it read as before, and nothing added but the neighbours.
        const after = await scopeView(k, w, 'w');
        const removed = Object.keys(world).filter((key) => !(key in after)).sort();
        const changed = Object.keys(world).filter((key) => key in after && after[key] !== world[key]).sort();
        const added = Object.keys(after).filter((key) => !(key in world)).sort();
        assert.deepEqual({ removed, changed, added }, { removed: [], changed: [], added: [...neighbours].sort() }, 'the rest of the world is untouched by every deletion');
      } finally { await twin.close(); }
    });
    scenario('runs', 'D5 purging a run takes its sub-agent — never a run whose id extends it', async (s) => {
      const k = kit(s);
      const w = await world(k);
      const before = await view(k);
      await purgeRun(k.root, 'r-a1');
      assertRemoved(before, await view(k), w.root.run['r-a1']!, 'purgeRun(r-a1)');
      assert.notEqual((await k.root.readRun!('r-a10')).length, 0);
    });
    scenario('runs', 'D6 erasing a person takes their threads and their runs — nobody else\'s, in no other scope', async (s) => {
      const k = kit(s);
      const w = await world(k);
      const before = await view(k);
      await purgeResource(k.root, 'ayse', { outsideOrganizations: true });
      assertRemoved(before, await view(k), w.root.person['ayse']!, 'purgeResource(ayse)');
    });
    scenario('runs', 'D7 exactly-once outlives a deletion: a cross-run claim made by a deleted run still answers, and cannot be taken again', async (s) => {
      const k = kit(s);
      await world(k);
      const ran = k.effects.n;
      await purgeThread(k.root, 't-a');
      await purgeResource(k.root, 'ayse', { outsideOrganizations: true });
      assert.deepEqual((await listAll(k.root, { resourceId: 'ayse' })).map((r) => r.runId), [], 'the run that made the claim is gone');
      // The claim is the person's (a key that identifies one person's work answers that person only): her new run asks it.
      const answered = await runOn(k, k.root, 'r-q', 'ayse', undefined, 'charge');
      assert.equal(k.effects.n, ran, 'the effect does not run a second time');
      assert.deepEqual(answered, [{ charged: true }], 'the claim still answers with what the deleted run recorded');
    });

    // ── WorkStore: the queue's, the events bus's and the scheduler's log ────────────────────────
    scenario('work', 'W1 append is idempotent by id, and a log lists every record once, in append order', async (s) => {
      const a = await s.work!.append('w1', { n: 1 }, 'id-a');
      assert.equal(await s.work!.append('w1', { n: 99 }, 'id-a'), a, 'the same id is the same record');
      await s.work!.append('w1', { n: 2 }, 'id-b');
      await s.work!.append('w1', { n: 3 });
      assert.deepEqual((await s.work!.list<{ n: number }>('w1')).items.map((r) => r.payload.n), [1, 2, 3]);
    });
    scenario('work', 'W1b read: one record by its id, whatever else the namespace holds; another namespace\'s id, or none, is undefined', async (s) => {
      for (let i = 0; i < 60; i++) await s.work!.append('w1b', { n: i }, `r${i}`);
      await s.work!.append('w1b-other', { n: -1 }, 'x');
      assert.deepEqual((await s.work!.read<{ n: number }>('w1b', 'r57'))?.payload, { n: 57 });
      assert.equal(await s.work!.read('w1b', 'x'), undefined);
      assert.equal(await s.work!.read('w1b', 'nope'), undefined);
    });
    scenario('work', 'W2 ackOnce: of many racing acknowledgements exactly one wins', async (s) => {
      const won = await Promise.all(Array.from({ length: 16 }, () => s.work!.ackOnce('w2:ack')));
      assert.equal(won.filter(Boolean).length, 1);
      assert.equal(await s.work!.ackOnce('w2:ack'), false);
    });
    // ── The ready set (`WorkStore.appendReady`): one take, fair across namespaces, never twice ────────
    const readySet = () => `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const takeAll = async (s: Storage, set: string, now: number) => {
      const out: string[] = [];
      const holder = { hold: `${set}-all`, ttlMs: 60_000 };
      for (let got = await workTakeReady(s.work!, set, { now, holder }); got; got = await workTakeReady(s.work!, set, { now, holder })) out.push(got.id);
      return out;
    };
    scenario('work', 'W4 ready set: a namespace with nothing waiting joins the round under way; each namespace is taken in append order', async (s) => {
      const set = readySet();
      const e = { set, kind: 'k', notBefore: 0, now: 1 };
      for (const id of ['a1', 'a2', 'a3']) await s.work!.appendReady(`${set}:a`, { id }, id, e);
      await s.work!.appendReady(`${set}:b`, { id: 'b1' }, 'b1', e);
      await s.work!.appendReady(`${set}:c`, { id: 'c1' }, 'c1', e);
      await s.work!.appendReady(`${set}:b`, { id: 'b2' }, 'b2', e);
      assert.deepEqual(await takeAll(s, set, 1), ['a1', 'b1', 'c1', 'a2', 'b2', 'a3']);
      assert.deepEqual((await s.work!.read(`${set}:a`, 'a2'))?.payload, { id: 'a2' });
    });
    scenario('work', 'W5 ready set: entries of one namespace appended at once are ranked one after another, never alike', async (s) => {
      const set = readySet();
      const e = { set, kind: 'k', notBefore: 0, now: 1 };
      await Promise.all(Array.from({ length: 12 }, (_, i) => s.work!.appendReady(`${set}:x`, {}, `x${i}`, e)));
      await s.work!.appendReady(`${set}:y`, {}, 'y0', e);
      const order = await takeAll(s, set, 1);
      assert.equal(order.length, 13);
      assert.ok(order.indexOf('y0') <= 1, `y0 was taken ${order.indexOf('y0') + 1}th: ${order.join(' ')}`);
    });
    scenario('work', 'W6 ready set: of many racing takers each entry goes to one; a held, deferred, dropped or skipped entry is not taken', async (s) => {
      const set = readySet();
      const holder = (hold: string) => ({ hold, ttlMs: 100 });
      for (let i = 0; i < 20; i++) await s.work!.appendReady(`${set}:n${i % 4}`, {}, `j${i}`, { set, kind: i === 19 ? 'slow' : 'k', notBefore: 0, now: 1 });
      await s.work!.deferReady(set, 'j0', 50);
      await s.work!.dropReady(set, 'j1');
      const got = await Promise.all(Array.from({ length: 24 }, (_, i) => workTakeReady(s.work!, set, { now: 10, holder: holder(`h${i}`), skipKinds: ['slow'] })));
      const ids = got.filter((g) => g !== undefined).map((g) => g!.id);
      assert.equal(new Set(ids).size, ids.length, `an entry was taken twice: ${ids.join(' ')}`);
      assert.deepEqual([...ids].sort(), Array.from({ length: 17 }, (_, i) => `j${i + 2}`).sort());
      assert.equal(await workTakeReady(s.work!, set, { now: 10, holder: holder('x'), skipKinds: ['slow'] }), undefined);
      assert.equal((await workTakeReady(s.work!, set, { now: 10, holder: holder('y') }))?.id, 'j19');
      assert.equal((await workTakeReady(s.work!, set, { now: 60, holder: holder('z') }))?.id, 'j0');
      // A held entry is not handed out again however late it is asked: only its holder lets it go.
      assert.equal(await workTakeReady(s.work!, set, { now: 1e12, holder: holder('late') }), undefined);
    });
    scenario('work', 'W11 ready set: a held entry carries its holder\'s stamp; only its own hold lets it go, and it keeps its rank', async (s) => {
      const set = readySet();
      const e = { set, kind: 'k', notBefore: 0, now: 1 };
      for (const id of ['a1', 'a2']) await s.work!.appendReady(`${set}:a`, {}, id, e);
      await s.work!.appendReady(`${set}:b`, {}, 'b1', e);
      assert.equal((await workTakeReady(s.work!, set, { now: 7, holder: { hold: 'h1', proc: 'p1', ttlMs: 5 } }))?.id, 'a1');
      assert.deepEqual(await workHeldReady(s.work!, set), [{ id: 'a1', hold: 'h1', proc: 'p1', at: 7, ttlMs: 5 }]);
      await s.work!.deferReady(set, 'a1', 7, 'not-h1');
      assert.equal((await workHeldReady(s.work!, set)).length, 1, 'another hold does not let it go');
      assert.equal((await workTakeReady(s.work!, set, { now: 8, holder: { hold: 'h2', ttlMs: 5 } }))?.id, 'b1');
      assert.deepEqual((await workHeldReady(s.work!, set)).map((h) => [h.id, h.hold, h.proc]).sort(), [['a1', 'h1', 'p1'], ['b1', 'h2', undefined]]);
      await s.work!.deferReady(set, 'a1', 8, 'h1');
      assert.deepEqual((await workHeldReady(s.work!, set)).map((h) => h.id), ['b1']);
      // Let go, it is taken in its own rank's turn again: before a2.
      assert.equal((await workTakeReady(s.work!, set, { now: 9, holder: { hold: 'h3', ttlMs: 5 } }))?.id, 'a1');
      assert.equal((await workTakeReady(s.work!, set, { now: 9, holder: { hold: 'h4', ttlMs: 5 } }))?.id, 'a2');
    });
    scenario('work', 'W7 ready set: appendReady is idempotent; an erased id takes its entries with it', async (s) => {
      const set = readySet();
      const e = { set, kind: 'k', notBefore: 0, now: 1 };
      const nsA = `${set}:a`;
      const nsB = `${set}:b`;
      await s.work!.appendReady(nsA, { v: 1 }, 'p:1', e);
      await s.work!.appendReady(nsA, { v: 2 }, 'p:1', e);
      await s.work!.appendReady(nsA, {}, 'q:1', e);
      await s.work!.appendReady(nsB, {}, 'b:1', e);
      assert.deepEqual((await s.work!.read(nsA, 'p:1'))?.payload, { v: 1 });
      if (s.work!.deleteIdPrefix) await s.work!.deleteIdPrefix!('p:');
      const left = await takeAll(s, set, 1);
      // By THE RANK RULE: p:1 and b:1 rank 1 (each its namespace's first), q:1 rank 2 — so b:1 is taken before q:1.
      assert.deepEqual(left, [...(s.work!.deleteIdPrefix ? [] : ['p:1']), 'b:1', 'q:1']);
    });
    scenario('work', 'W8 ready set: 100 entries of one namespace appended at once are ranked one step apart from the first', async (s) => {
      const set = readySet();
      const e = { set, kind: 'k', notBefore: 0, now: 1 };
      await Promise.all(Array.from({ length: 100 }, (_, i) => s.work!.appendReady(`${set}:x`, {}, `x${i}`, e)));
      await s.work!.appendReady(`${set}:y`, {}, 'y1', e);
      await s.work!.appendReady(`${set}:y`, {}, 'y2', e);
      const order = await takeAll(s, set, 1);
      assert.equal(order.length, 102);
      // y1 joins at the first rank (after the x there, appended first), y2 one step later (after the x there).
      assert.deepEqual([order.indexOf('y1'), order.indexOf('y2')], [1, 3], order.slice(0, 6).join(' '));
    });
    scenario('work', 'W9 ready set: when a namespace\'s highest entry leaves (dropped or erased), its next entry is ranked after the highest one left', async (s) => {
      const set = readySet();
      const e = { set, kind: 'k', notBefore: 0, now: 1 };
      for (const id of ['a1', 'a2', 'a3']) await s.work!.appendReady(`${set}:a`, {}, id, e);
      for (const id of ['c1', 'c2', 'c3', 'c4']) await s.work!.appendReady(`${set}:c`, {}, id, e);
      await s.work!.dropReady(set, 'a3');
      await s.work!.appendReady(`${set}:a`, {}, 'a4', e);
      assert.deepEqual(await takeAll(s, set, 1), ['a1', 'c1', 'a2', 'c2', 'c3', 'a4', 'c4']);
      if (!s.work!.deleteIdPrefix) return;
      const set2 = readySet();
      const e2 = { ...e, set: set2 };
      const id = (x: string) => `${set2}-${x}`;
      for (const x of ['a1', 'a2', 'z3']) await s.work!.appendReady(`${set2}:a`, {}, id(x), e2);
      for (const x of ['c1', 'c2', 'c3', 'c4']) await s.work!.appendReady(`${set2}:c`, {}, id(x), e2);
      await s.work!.deleteIdPrefix!(id('z'));
      await s.work!.appendReady(`${set2}:a`, {}, id('a4'), e2);
      assert.deepEqual(await takeAll(s, set2, 1), ['a1', 'c1', 'a2', 'c2', 'c3', 'a4', 'c4'].map(id));
    });
    scenario('work', 'W10 ready set: a namespace whose every entry left joins the round under way again', async (s) => {
      const set = readySet();
      const e = { set, kind: 'k', notBefore: 0, now: 1 };
      for (const id of ['a1', 'a2', 'a3']) await s.work!.appendReady(`${set}:a`, {}, id, e);
      for (const id of ['c1', 'c2', 'c3', 'c4']) await s.work!.appendReady(`${set}:c`, {}, id, e);
      for (const id of ['a3', 'a1', 'a2']) await s.work!.dropReady(set, id);
      await s.work!.appendReady(`${set}:a`, {}, 'a5', e);
      assert.deepEqual(await takeAll(s, set, 1), ['c1', 'a5', 'c2', 'c3', 'c4']);
    });
    // ── appendMany: many records and their entries in one write, each namespace ranked in one turn ─────
    scenario('work', 'W12 appendMany: each namespace\'s entries in call order, one step apart, ranked as appendReady one after another would rank them', async (s) => {
      const set = readySet();
      const e = { set, kind: 'k', notBefore: 0, now: 1 };
      await s.work!.appendReady(`${set}:a`, { id: 'a1' }, 'a1', e);
      await s.work!.appendMany([
        { ns: `${set}:b`, payload: { id: 'b1' }, id: 'b1', entry: e },
        { ns: `${set}:b`, payload: { id: 'b2' }, id: 'b2', entry: e },
        { ns: `${set}:plain`, payload: { id: 'p1' }, id: 'p1' },
        { ns: `${set}:b`, payload: { id: 'b3' }, id: 'b3', entry: e },
        { ns: `${set}:c`, payload: { id: 'c1' }, id: 'c1', entry: e },
        { ns: `${set}:a`, payload: { id: 'a2' }, id: 'a2', entry: e },
      ]);
      assert.deepEqual(await takeAll(s, set, 1), ['a1', 'b1', 'c1', 'b2', 'a2', 'b3']);
      assert.deepEqual((await s.work!.list<{ id: string }>(`${set}:b`)).items.map((r) => r.payload.id), ['b1', 'b2', 'b3']);
      assert.deepEqual((await s.work!.read(`${set}:plain`, 'p1'))?.payload, { id: 'p1' }, 'a record with no entry is appended to its log, and is in no set');
    });
    scenario('work', 'W13 appendMany is idempotent: a record or entry already there stays, an id repeated in the call counts once and takes no rank', async (s) => {
      const set = readySet();
      const e = { set, kind: 'k', notBefore: 0, now: 1 };
      const a = `${set}:a`;
      await s.work!.appendReady(a, { v: 1 }, 'p1', e);
      await s.work!.appendMany([
        { ns: a, payload: { v: 2 }, id: 'p1', entry: e },
        { ns: a, payload: { v: 1 }, id: 'q1', entry: e },
        { ns: a, payload: { v: 3 }, id: 'q1', entry: e },
        { ns: a, payload: { v: 1 }, id: 'q2', entry: e },
      ]);
      for (const id of ['b1', 'b2', 'b3']) await s.work!.appendReady(`${set}:b`, {}, id, e);
      assert.deepEqual(await takeAll(s, set, 1), ['p1', 'b1', 'q1', 'b2', 'q2', 'b3']);
      assert.deepEqual((await s.work!.list<{ v: number }>(a)).items.map((r) => [r.id, r.payload.v]), [['p1', 1], ['q1', 1], ['q2', 1]]);
    });
    scenario('work', 'W14 appendMany: calls on one namespace at once are ranked one after another, never alike', async (s) => {
      const set = readySet();
      const e = { set, kind: 'k', notBefore: 0, now: 1 };
      await Promise.all(Array.from({ length: 4 }, (_, b) => s.work!.appendMany(Array.from({ length: 25 }, (_, i) => ({ ns: `${set}:x`, payload: {}, id: `x${b}-${i}`, entry: e })))));
      for (const id of ['y1', 'y2', 'y3']) await s.work!.appendReady(`${set}:y`, {}, id, e);
      const order = await takeAll(s, set, 1);
      assert.equal(order.length, 103);
      assert.deepEqual(['y1', 'y2', 'y3'].map((y) => order.indexOf(y)), [1, 3, 5], order.slice(0, 8).join(' '));
    });
    scenario('work', 'W15 appendMany: an empty call writes nothing; a call naming two sets or two times is refused before anything is written; an erased top is followed', async (s) => {
      const set = readySet();
      const e = { set, kind: 'k', notBefore: 0, now: 1 };
      await s.work!.appendMany([]);
      await assert.rejects(s.work!.appendMany([
        { ns: `${set}:a`, payload: {}, id: 'm1', entry: e },
        { ns: `${set}:a`, payload: {}, id: 'm2', entry: { ...e, set: `${set}-other` } },
      ]), TypeError);
      await assert.rejects(s.work!.appendMany([
        { ns: `${set}:a`, payload: {}, id: 'm1', entry: e },
        { ns: `${set}:a`, payload: {}, id: 'm2', entry: { ...e, now: 2 } },
      ]), TypeError);
      assert.equal(await s.work!.read(`${set}:a`, 'm1'), undefined);
      assert.deepEqual(await takeAll(s, set, 1), []);
      // As W9: when the namespace's highest entry leaves, its next entry follows the highest one left.
      await s.work!.appendMany(['a1', 'a2', 'a3'].map((id) => ({ ns: `${set}:a`, payload: {}, id, entry: e })));
      await s.work!.appendMany(['c1', 'c2', 'c3', 'c4'].map((id) => ({ ns: `${set}:c`, payload: {}, id, entry: e })));
      await s.work!.dropReady(set, 'a3');
      await s.work!.appendMany([{ ns: `${set}:a`, payload: {}, id: 'a4', entry: e }]);
      assert.deepEqual(await takeAll(s, set, 1), ['a1', 'c1', 'a2', 'c2', 'c3', 'a4', 'c4']);
    });
    // ── The create's report (`WorkStore.appendReady` / `appendMany`): did the id exist before this write? ─────
    // A store that does not report (outside this repository, written before the report) is not failed: it is
    // read as "may have existed" and whoever needs the fact pays a read. One information line says so.
    const notReporting = (what: string) => console.info(`storage conformance — ${name}: the work store does not report whether a created id existed (${what}); callers will read to find out. See WorkStore.appendReady.`);
    scenario('work', 'WR1 create reports existence: a new id did not exist, the same id again did, and the first payload stays', async (s) => {
      const set = readySet();
      const e = { set, kind: 'k', notBefore: 0, now: 1 };
      const ns = `${set}:a`;
      const first = oneExisted(await s.work!.appendReady(ns, { v: 1 }, 'c1', e));
      if (first === undefined) { notReporting('appendReady'); return; }
      assert.equal(first, false, 'a new id did not exist');
      assert.equal(oneExisted(await s.work!.appendReady(ns, { v: 2 }, 'c1', e)), true, 'the same id again did');
      assert.deepEqual((await s.work!.read(ns, 'c1'))?.payload, { v: 1 });
    });
    scenario('work', 'WR2 create reports existence: of many creates of one new id at once, exactly one says it did not exist', async (s) => {
      const set = readySet();
      const e = { set, kind: 'k', notBefore: 0, now: 1 };
      const other = reopen ? await reopen(s) : s;
      try {
        const answers = (await Promise.all(Array.from({ length: 6 }, (_, i) => (i % 2 ? other : s).work!.appendReady(`${set}:a`, { i }, 'race', e)))).map(oneExisted);
        if (answers.every((x) => x === undefined)) { notReporting('concurrent appendReady'); return; }
        assert.equal(answers.filter((x) => x === false).length, 1, `exactly one create made the id (answers: ${JSON.stringify(answers)})`);
      } finally { if (other !== s) await other.close?.(); }
    });
    scenario('work', 'WR3 appendMany reports per record: new, already there, and an id the call repeats are told apart', async (s) => {
      const set = readySet();
      const e = { set, kind: 'k', notBefore: 0, now: 1 };
      const ns = `${set}:a`;
      await s.work!.appendReady(ns, { v: 1 }, 'old', e);
      const records: WorkRecord[] = [
        { ns, payload: { v: 'n' }, id: 'new-1', entry: e },
        { ns, payload: { v: 'o' }, id: 'old', entry: e },
        { ns, payload: { v: 'n2' }, id: 'new-1', entry: e },
      ];
      const answers = manyExisted(await s.work!.appendMany(records), records);
      if (answers.every((x) => x === undefined)) { notReporting('appendMany'); return; }
      assert.deepEqual(answers, [false, true, true], 'new → false; already stored → true; the call\'s own repeat → true');
      assert.deepEqual((await s.work!.read(ns, 'old'))?.payload, { v: 1 });
    });
    scenario('work', 'W16 listNamespaces: the namespaces of a prefix that hold a record, in byte order, paged by name; a new one after the cursor appears, none is passed or repeated', async (s) => {
      const w = s.work!;
      assert.equal(typeof w.listNamespaces, 'function', 'every bundled store lists the namespaces of a prefix');
      const p = `${readySet()}n`;
      await w.append(`${p}x`, {}, 'o1'); // outside the prefix `${p}:`
      for (const ns of ['b', 'a', 'B', 'a:z', 'c']) await w.append(`${p}:${ns}`, {}, `i-${ns}`);
      await w.append(`${p}:a`, {}, 'i-a2');
      const all = async (limit: number, during?: (i: number) => Promise<void>) => {
        const out: string[] = [];
        let cursor: string | undefined;
        for (let i = 0; ; i++) {
          const page = await w.listNamespaces!(`${p}:`, { limit, ...(cursor !== undefined ? { cursor } : {}) });
          assert.ok(page.items.length <= limit);
          out.push(...page.items);
          await during?.(i);
          if (!page.nextCursor) return out;
          cursor = page.nextCursor;
        }
      };
      const want = ['B', 'a', 'a:z', 'b', 'c'].map((x) => `${p}:${x}`); // byte order: 'B' (0x42) before 'a'
      assert.deepEqual(await all(50), want);
      assert.deepEqual(await all(2), want);
      assert.deepEqual(await all(1), want);
      // Added while paging: after the cursor it appears, before it it does not; nothing repeats.
      const seen = await all(2, async (i) => { if (i === 0) { await w.append(`${p}:A`, {}, 'n1'); await w.append(`${p}:d`, {}, 'n2'); } });
      assert.deepEqual(seen, [...want, `${p}:d`]);
      assert.deepEqual((await w.listNamespaces!(`${p}:zz`)).items, []);
      // A namespace whose records were all deleted holds none.
      await w.deleteIdPrefix?.('i-c');
      if (w.deleteIdPrefix) assert.equal((await all(50)).includes(`${p}:c`), false);
    });

    // ── VectorStore: the vector kit itself (vector-conformance.ts), one copy of its rules ──────────
    if (ports.includes('vectors')) {
      vectorStoreConformance(name, async () => {
        const s = await open();
        assert.ok(s.vectors, 'the store says it offers `vectors` and has none (leave it out of `ports` if it does not offer it)');
        return { vectors: s.vectors, close: () => s.close?.() };
      }, { describe: opts.describe, it: opts.it, ...(limit === undefined ? {} : { timeout: limit + 1_000 }) });
    }

    // ── MemoryStore ─────────────────────────────────────────────────────────────────────────────
    scenario('memory', 'M1 threads: an upsert replaces, a listing filters by person, newest first', async (s) => {
      // A thread's times are the store's clock (STORE_NOW()), not the record's `createdAt`/`updatedAt`: newest
      // first is the order the store wrote them in, so t2 is written measurably after t1.
      await s.memory!.upsertThread({ id: 't1', resourceId: 'u1', createdAt: 100, updatedAt: 100 });
      await new Promise((r) => setTimeout(r, 20));
      await s.memory!.upsertThread({ id: 't2', resourceId: 'u1', createdAt: 300, updatedAt: 300 });
      await s.memory!.upsertThread({ id: 't3', resourceId: 'u2', createdAt: 200, updatedAt: 200 });
      assert.deepEqual((await s.memory!.listThreads({ resourceId: 'u1' })).items.map((t) => t.id), ['t2', 't1']);
    });
    scenario('memory', 'M2 two writers appending different messages to one thread at once both keep theirs', async (s) => {
      const m = (text: string) => ({ role: 'user' as const, text, ts: 1, message: { role: 'user', content: text } });
      await s.memory!.upsertThread({ id: 'm2', resourceId: 'u1', createdAt: 1, updatedAt: 1 });
      await Promise.all([s.memory!.appendMessages('m2', [m('a')] as never), s.memory!.appendMessages('m2', [m('b')] as never)]);
      assert.deepEqual((await s.memory!.getMessages('m2')).items.map((x: { text?: string }) => x.text).sort(), ['a', 'b']);
    });

    // ── Process liveness ────────────────────────────────────────────────────────────────────────
    scenario('liveness', 'P1 liveness: this process is alive while it holds its liveness, and dead to another once it closes', async (s) => {
      const mine = await s.processLiveness!();
      assert.equal(await mine.confirm(), true);
      assert.equal(await mine.isAlive(mine.id), true);
      if (mine.processOnly || !reopen) return; // one process reaches this store, or no second handle was given
      const other = await reopen(s);
      try {
        const theirs = await other.processLiveness!();
        assert.equal(await theirs.isAlive(mine.id), true, 'another process sees a held liveness as alive');
        await mine.close();
        assert.notEqual(await theirs.isAlive(mine.id), true, 'a closed liveness is not alive to another process');
      } finally { await other.close?.(); }
    });

    // ── Upgrade ─────────────────────────────────────────────────────────────────────────────────
    scenario('upgrade', 'U1 upgrade: a dry run writes nothing, and a second upgrade finds nothing pending', async (s) => {
      const dry = await s.upgrade!({ dryRun: true });
      assert.equal(dry.dryRun, true);
      assert.ok(dry.steps.every((x) => x.ran === false), 'a dry run runs nothing');
      await s.upgrade!();
      const second = await s.upgrade!();
      assert.ok(second.steps.every((x) => x.ran === false), `a second upgrade ran: ${second.steps.filter((x) => x.ran).map((x) => x.name).join(', ')}`);
    });
  });
}

// ── Helpers ────────────────────────────────────────────────────────────────────────────────────────

type ScopeJournal = Journal & Partial<JournalReader>;

interface Kit {
  readonly storage: Storage;
  /** The root scope's journal, and organization `acme`'s. */
  readonly root: ScopeJournal;
  readonly acme: ScopeJournal;
  /** How many times the cross-run tool's effect ran. */
  readonly effects: { n: number };
}

function kit(storage: Storage): Kit {
  const root = toJournal(storage) as ScopeJournal;
  return { storage, root, acme: withOrg(root, 'acme'), effects: { n: 0 } };
}

/** The opened store a storage's port belongs to. */
async function storeOf(s: Storage): Promise<Store> {
  return openedStore(portOfGiven(s, 'storageConformance').store);
}

/** A journal's scope, as an operation of `twin` (a store with the fault injection over the same data) names it. */
async function twinAt(twin: Store, j: ScopeJournal): Promise<{ via: unknown; orgId?: string }> {
  const port = portOfGiven(j, 'storageConformance');
  const via = registerMade({}, boundPort(twin, port.restriction, port.swallows), { kind: 'view', maker: 'engine' });
  return writeOrg(port.restriction).kind === 'bound' ? { via } : { via, orgId: '' };
}

/** The thread's record in the journal's scope, read from the store, or undefined. */
async function threadOf(_s: Storage, j: ScopeJournal, threadId: string): Promise<unknown> {
  const sc = await scopeOf(j, 'storageConformance');
  return (await sc.store.memory.getThread({ ...sc.at, threadId } as never)) ?? undefined;
}

/** A tool whose body waits until it is released: a run in flight, held inside its step. */
function gate(): { entered: Promise<void>; release(): void; wait(): Promise<void> } {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((r) => { enter = r; });
  const released = new Promise<void>((r) => { release = r; });
  return { entered, release, wait: () => { enter(); return released; } };
}

/**
 * One run, written by the engine on the store: `echo` answers, `agent` delegates to a sub-agent, `charge` calls a
 * cross-run tool (its effect counted in `k.effects`; `orderId` its argument), `slow` waits inside its tool.
 */
async function runOn(k: Kit, j: ScopeJournal, runId: string, who: string, threadId: string | undefined, kind: 'echo' | 'agent' | 'charge' | 'slow', orderId = 'k-1', held?: ReturnType<typeof gate>): Promise<unknown[]> {
  const schema = jsonSchema<Record<string, unknown>>({ type: 'object', properties: { orderId: { type: 'string' } } });
  const tools: ToolSet = kind === 'agent' ? { agent_w: createAgentTool({ journal: j, model: echoModel() }) }
    : kind === 'charge' ? { charge: Object.assign(tool({ description: 'charge', inputSchema: schema, execute: async () => { k.effects.n++; return { charged: true }; } }), { idempotencyWindow: 'cross-run' as const }) }
    : kind === 'slow' ? { slow: tool({ description: 'slow', inputSchema: schema, execute: async () => { await held!.wait(); return { slow: true }; } }) }
    : {};
  const model = kind === 'echo' ? echoModel() : toolCallingModel({ toolName: kind === 'agent' ? 'agent_w' : kind, input: kind === 'agent' ? { task: 'work' } : { orderId } });
  const res = await runDurable({ runId, journal: j, model, tools, prompt: `${who} asked`, resourceId: who, ...(threadId ? { threadId } : {}), memory: false, stopWhen: stepCountIs(4) });
  // What the run's tool calls answered, as the model was handed them.
  return (res as { steps?: Array<{ toolResults?: Array<{ output?: unknown }> }> }).steps?.flatMap((st) => (st.toolResults ?? []).map((r) => r.output)) ?? [];
}

/** Every run a filter lists, walked page by page (three to a page), each once. The root's listing is its own runs. */
async function listAll(j: ScopeJournal, q: RunListQuery): Promise<RunSummary[]> {
  assert.equal(typeof j.listRunsPaged, 'function', 'listRunsPaged is how a thread\'s and a person\'s runs are found (JournalReader)');
  const out: RunSummary[] = [];
  let cursor: string | undefined;
  for (let guard = 0; ; guard++) {
    assert.ok(guard < 10_000, 'the cursor walk ends');
    const page = await j.listRunsPaged!({ ...q, limit: 3, ...(cursor ? { cursor } : {}) });
    assert.ok(page.items.length <= 3, 'a page holds at most 3');
    out.push(...page.items);
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  assert.equal(new Set(out.map((r) => r.runId)).size, out.length, 'no run twice across pages');
  return out.filter((r) => !r.runId.startsWith('org:'));
}

interface ScopeFootprints {
  /** What deleting each thread must take, as view keys. */
  thread: Record<string, Set<string>>;
  /** What purging each run (with its children) must take. */
  run: Record<string, Set<string>>;
  /** What erasing each person must take: their threads and their runs. */
  person: Record<string, Set<string>>;
}

const THREADS = ['t-a', 't-a:x', 't-b'] as const;

/**
 * One world, written by real runs, in the root scope and again (same ids) in organization `acme`. Every run and
 * thread is recorded against what owns it, so a deletion's expected effect is read off the world rather than retyped
 * in each scenario.
 *
 *   ayse, thread t-a:   r-a1 (delegates to a sub-agent); r-a2 (makes a cross-run claim)
 *   ayse, thread t-a:x: r-ax — a thread whose id EXTENDS t-a
 *   ayse, no thread:    r-a5 and its sub-agent
 *   bob, thread t-b:    r-a10 — a run whose id EXTENDS r-a1 — and r-b1
 *   ayse2:              r-z — a person whose id extends ayse's
 */
async function world(k: Kit): Promise<{ root: ScopeFootprints; acme: ScopeFootprints }> {
  const root = await scope(k, k.root, 'root');
  const acme = await scope(k, k.acme, 'acme');
  return { root, acme };
}

async function scope(k: Kit, j: ScopeJournal, label = '*'): Promise<ScopeFootprints> {
  const fp: ScopeFootprints = { thread: {}, run: {}, person: {} };
  const add = (set: Record<string, Set<string>>, owner: string, key: string) => (set[owner] ??= new Set()).add(`${label}|${key}`);
  const children = async (parent: string) => (await listAll(j, {})).filter((r) => r.parentRunId === parent).map((r) => r.runId);
  const made = async (runId: string, who: string, threadId: string | undefined, kind: 'echo' | 'agent' | 'charge') => {
    await runOn(k, j, runId, who, threadId, kind);
    const kids = kind === 'agent' ? await children(runId) : [];
    if (kind === 'agent') assert.equal(kids.length, 1, `${runId} has its one sub-agent`);
    for (const id of [runId, ...kids]) {
      add(fp.run, runId, `run|${id}`);
      add(fp.person, who, `run|${id}`);
      if (threadId) add(fp.thread, threadId, `run|${id}`);
    }
  };
  await made('r-a1', 'ayse', 't-a', 'agent');
  await made('r-a2', 'ayse', 't-a', 'charge');
  await made('r-ax', 'ayse', 't-a:x', 'echo');
  await made('r-a5', 'ayse', undefined, 'agent');
  await made('r-a10', 'bob', 't-b', 'echo');
  await made('r-b1', 'bob', 't-b', 'echo');
  await made('r-z', 'ayse2', undefined, 'echo');
  for (const [t, who] of [['t-a', 'ayse'], ['t-a:x', 'ayse'], ['t-b', 'bob']] as const) {
    add(fp.thread, t, `thread|${t}`);
    add(fp.person, who, `thread|${t}`);
  }
  return fp;
}

/**
 * D4's crash point `tag`: what a thread deletion touches, built in the shared world `w` in ids of its own — person
 * `d4p-<tag>`'s thread `t-<tag>` with a run delegating to a sub-agent and a run making a cross-run claim — and its
 * neighbour, thread `t-<tag>:x` holding run `r-<tag>-10` (both ids EXTEND the deleted ones). `view()` reads the person's
 * runs (with their records) and both threads; `footprint` is what deleting `t-<tag>` must take. The neighbour's run key
 * is added to `neighbours`.
 */
async function d4Point(k: Kit, w: ScopeJournal, tag: string, neighbours: Set<string>): Promise<{ threadId: string; footprint: Set<string>; before: Record<string, string>; view(): Promise<Record<string, string>> }> {
  const who = `d4p-${tag}`;
  const threadId = `t-${tag}`;
  const footprint = new Set<string>([`w|thread|${threadId}`]);
  await runOn(k, w, `r-${tag}-1`, who, threadId, 'agent');
  await runOn(k, w, `r-${tag}-2`, who, threadId, 'charge', `k-${tag}`);
  await runOn(k, w, `r-${tag}-10`, who, `${threadId}:x`, 'echo');
  const runs = await listAll(w, { resourceId: who });
  const kids = runs.filter((r) => r.parentRunId === `r-${tag}-1`).map((r) => r.runId);
  assert.equal(kids.length, 1, `r-${tag}-1 has its one sub-agent`);
  for (const id of [`r-${tag}-1`, ...kids, `r-${tag}-2`]) footprint.add(`w|run|${id}`);
  neighbours.add(`w|run|r-${tag}-10`);
  const view = async (): Promise<Record<string, string>> => {
    const out: Record<string, string> = {};
    for (const r of await listAll(w, { resourceId: who })) out[`w|run|${r.runId}`.replace(MINTED, 'gnl-*')] = norm({ summary: r, records: await w.readRun!(r.runId) });
    for (const t of [threadId, `${threadId}:x`]) {
      const rec = await threadOf(k.storage, w, t);
      if (rec !== undefined) out[`w|thread|${t}`] = norm(rec);
    }
    return out;
  };
  return { threadId, footprint, before: await view(), view };
}

/** Fields that read a clock, and ids the engine mints at random: left out of a view, so two scopes compare. */
const CLOCK_FIELDS = new Set(['createdAt', 'updatedAt', 'ts', 'at', 'startedAt', 'endedAt', 'lastActivityAt', 'durationMs']);
const MINTED = /gnl-[a-z0-9]+-\d+-\d+/g;
/** How many of D4's crash points are built at once (each its own person, thread and runs). */
const D4_BUILDERS = 6;
/** How many times one crash point is made when a contention retry moved its fault off its statement. */
const D4_ROUNDS = 5;
const norm = (v: unknown): string => JSON.stringify(v, (key, x) => (CLOCK_FIELDS.has(key) ? undefined : typeof x === 'string' ? x.replace(MINTED, 'gnl-*') : x));

/** A scope's runs (each with its summary and records) and threads, as text, by `<label>|run|<id>` / `<label>|thread|<id>`. */
async function scopeView(k: Kit, j: ScopeJournal, label: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const r of await listAll(j, {})) out[`${label}|run|${r.runId}`.replace(MINTED, 'gnl-*')] = norm({ summary: r, records: await j.readRun!(r.runId) });
  for (const t of THREADS) {
    const rec = await threadOf(k.storage, j, t);
    if (rec !== undefined) out[`${label}|thread|${t}`] = norm(rec);
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** The root's and organization `acme`'s scope views together. */
async function view(k: Kit): Promise<Record<string, string>> {
  return { ...(await scopeView(k, k.root, 'root')), ...(await scopeView(k, k.acme, 'acme')) };
}

/** Exactly `footprint` went; every other run and thread is still there, read the same, and the deletion added nothing. */
function assertRemoved(before: Record<string, string>, after: Record<string, string>, footprint: Set<string>, what: string): void {
  const fp = new Set([...footprint].map((key) => key.replace(MINTED, 'gnl-*')));
  const removed = Object.keys(before).filter((key) => !(key in after)).sort();
  const added = Object.keys(after).filter((key) => !(key in before)).sort();
  const changed = Object.keys(after).filter((key) => key in before && after[key] !== before[key]).sort();
  assert.deepEqual({ removed, added, changed }, { removed: [...fp].filter((key) => key in before).sort(), added: [], changed: [] }, `${what}: exactly its footprint`);
  assert.ok(fp.size > 0 && [...fp].every((key) => key in before), `${what}: the world held its whole footprint`);
}

// A vector store on its own (a hosted vector database, or one of @gnldev/rag's): vector-conformance.ts.
export { vectorStoreConformance, type VectorStoreConformanceOptions, type VectorStoreUnderTest } from './vector-conformance.js';
