// The completion notice of a detached run (`DetachedRuns` `onComplete`) names ONE ENDING: `<scope>/<runId>@<when it ended>`.
//   - Two endings of a run (failed, run again, ended again) are two ids: a receiver that drops an id it has seen hears both.
//   - One ending delivered more than once (its process gone between the delivery and its mark, a receiver that failed) has the
//     same id every time, whichever process delivers it.
//   - A run started again while a notice of its first ending is being delivered: that notice, finishing late, does not mark the
//     next ending as told, whether the run has ended again by then or not.
//
// ORDER, NOT TIMING: a notice is held in its receiver by a latch; the end of an execution is the store's
// answer to its last call (`closed`, below); `sweep()` answers once the endings it took are delivered.
import { describe, it, expect, afterEach, beforeAll, vi } from 'vitest';
import { DetachedRuns, streamDurable, withOrg, type Journal, type ProcessLiveness, type Storage } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { displayMillis } from '../src/store/time.js';
import { engineOf, type Store } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import type { MongoEngine } from '../src/store/mongo-engine.js';
import { releaseHold } from '../src/liveness.js';
import { hookCalls } from './fixtures/hook-writes.js';
import { streamingModel } from './detached/models.js';
import { STORES } from './cancel-test-stores.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

const latch = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
interface Notice { by: string; id: string; state: string; endedAt: unknown }

/** When the row says the run ended (milliseconds), null when it says nothing. */
async function endedAtOf(journal: Journal, runId: string): Promise<number | null> {
  const s = await scopeOf(journal, 'notice-test');
  const at = (await s.store.endings.readCompletion({ ...s.at, runId }))!.endedAt;
  return at === null ? null : displayMillis(at);
}

async function rig(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = storage.runs as unknown as Journal;
  const scope = await scopeOf(journal, 'notice-test');
  const store = scope.store as unknown as Store;
  const org = (scope.at as { orgId?: string }).orgId ?? '';
  const st = { fail: true };
  const inner = streamingModel({ words: ['ok'], gapMs: 0 });
  const model = { ...inner, doStream: async (o: unknown) => { if (st.fail) throw new Error('down'); return inner.doStream(o); } };
  const launchOn = (j: Journal, runId: string) => (signal: AbortSignal) => streamDurable({ runId, journal: j, model, prompt: 'x', abortSignal: signal, maxRetries: 0 } as never) as never;

  // Every execution that is over: its last call lets its hold on the record go, after the notice and its mark (or its give-back).
  const waiting: Array<{ n: number; open: () => void }> = [];
  const over = { n: 0 };
  await hookCalls(journal, async (c, next) => {
    const out = await next();
    if (c.name === 'steps.settleExecution' && c.input?.to === 'released') {
      over.n++;
      for (const w of waiting) if (over.n >= w.n) w.open();
    }
    return out;
  }, { scopeOf });
  /** Resolves once one more execution is over; asked for BEFORE what starts it. */
  const closed = () => { const l = latch(); waiting.push({ n: over.n + 1, open: l.open }); return l.p; };

  const alive = new Set<string>();
  const notices: Notice[] = [];
  let processes = 0;
  /** A process on the shared store; `receive` is its receiver, called once the notice has been noted. */
  const process_ = (name: string, receive: (n: { id: string }) => Promise<void> = async () => undefined, journalFor?: (s: string | undefined) => Journal) => {
    alive.add(name);
    const liveness: ProcessLiveness = { id: name, ...(processes++ ? { processOnly: true } : {}), isAlive: async (o) => alive.has(o), confirm: async () => alive.has(name), close: async () => { alive.delete(name); } };
    const runs = new DetachedRuns({
      journal, liveness, sweepMs: 0, ...(journalFor ? { journalFor: journalFor as never } : {}),
      resume: (rec: { runId: string; scope?: string }) => launchOn(journalFor ? journalFor(rec.scope) : journal, rec.runId),
      onComplete: async (c) => { notices.push({ by: name, id: c.id, state: c.state, endedAt: await endedAtOf(journalFor ? journalFor(c.scope) : journal, c.runId) }); await receive(c); },
    });
    cleanups.push(() => runs.close());
    /** The process is gone, its holds with it (one process here keeps every hold of this test). */
    const die = async () => {
      alive.delete(name);
      for (const r of await store.reads.readExecutions({ via: scope.at.via })) if (r.holderProcessId === name) releaseHold(r.holderHoldId, journal);
    };
    /** One attempt of run `x` started here, its ending delivered and closed. */
    const attempt = async (fail: boolean) => { st.fail = fail; const c = closed(); await runs.start({ runId: 'x', launch: launchOn(journal, 'x') }); await c; };
    return { runs, die, attempt };
  };
  /** A process that never comes back from its receiver: it is gone between the delivery and its mark. */
  const diesDelivering = (name: string) => {
    const at = latch(); const back = latch();
    const made = process_(name, async () => { at.open(); await back.p; });
    cleanups.push(async () => back.open()); // first of all, or its close would wait for the receiver
    return { ...made, delivering: at.p, comesBack: back.open };
  };
  const setNull = async (col: string) => {
    const e = engineOf(store);
    if (e.family === 'sql') { const q = e as SqlEngine; await q.query(`UPDATE ${q.dialect.table('runs')} SET ${col} = NULL WHERE org_id = $1 AND run_id = 'x'`, [org]); } else await (e as MongoEngine).coll('runs').updateOne({ org_id: org, run_id: 'x' }, { $set: { [col]: null } });
  };
  const completion = async () => (await store.endings.readCompletion({ orgId: org, runId: 'x' }))!;
  return { journal, store, org, st, notices, process_, diesDelivering, launchOn, closed, setNull, completion };
}

/** The id is the run's and the moment on its row: UTC, six digits of a second. */
const names = (n: Notice, scope = '', runId = 'x') => {
  const m = new RegExp(`^${scope}/${runId}@(\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3})\\d{3}Z$`).exec(n.id);
  expect(m, n.id).not.toBeNull();
  expect(Date.parse(`${m![1]}Z`)).toBe(n.endedAt);
};
const told = (ns: Notice[]) => ns.map((n) => `${n.by} ${n.state}`);

describe.each(STORES)('one id per ending of a detached run — %s', (_name, make) => {
  it.each([['completed', false], ['failed', true]] as const)('failed, run again, %s: two notices, two ids, each its own ending\'s', async (state, fail) => {
    const r = await rig(make);
    const P = r.process_('P');
    await P.attempt(true);
    await P.attempt(fail);
    expect(told(r.notices)).toEqual(['P failed', `P ${state}`]);
    for (const n of r.notices) names(n);
    expect(new Set(r.notices.map((n) => n.id)).size).toBe(2);
    expect(await P.runs.sweep()).toBe(0);
    expect(r.notices).toHaveLength(2);
    expect(await r.completion()).toMatchObject({ execStatus: null, outcome: state, deliveredAtMs: expect.any(Number) });
  });

  it.each(['completed', 'failed'] as const)('%s, its process gone between the delivery and the mark, twice: another delivers it with the same id, and it is told no more', async (state) => {
    const r = await rig(make);
    r.st.fail = state === 'failed';
    const P = r.diesDelivering('P');
    await P.runs.start({ runId: 'x', launch: r.launchOn(r.journal, 'x') });
    await P.delivering;
    expect(await r.completion()).toMatchObject({ execStatus: 'ending', outcome: state, deliveredAtMs: null });
    await P.die();
    const Q = r.diesDelivering('Q');
    void Q.runs.sweep();
    await Q.delivering;
    await Q.die();
    const S = r.process_('S');
    expect(await S.runs.sweep()).toBe(1);
    expect(told(r.notices)).toEqual([`P ${state}`, `Q ${state}`, `S ${state}`]);
    names(r.notices[0]!);
    expect(new Set(r.notices.map((n) => n.id)).size).toBe(1);
    expect(await S.runs.sweep()).toBe(0);
    expect(r.notices).toHaveLength(3);
    expect(await r.completion()).toMatchObject({ execStatus: null, deliveredAtMs: expect.any(Number) });
  });

  it('the receiver fails: the ending is given back, and the process that takes it over delivers it with the same id', async () => {
    const r = await rig(make);
    const P = r.process_('P', async () => { throw new Error('the receiver is down'); });
    await P.attempt(true);
    expect(await r.completion()).toMatchObject({ execStatus: 'ending', holderHoldId: null, deliveredAtMs: null });
    const Q = r.process_('Q');
    expect(await Q.runs.sweep()).toBe(1);
    expect(told(r.notices)).toEqual(['P failed', 'Q failed']);
    names(r.notices[0]!);
    expect(r.notices[1]!.id).toBe(r.notices[0]!.id);
    // Run again after that: a new ending, a new id.
    await Q.attempt(false);
    expect(told(r.notices)).toEqual(['P failed', 'Q failed', 'Q completed']);
    names(r.notices[2]!);
    expect(r.notices[2]!.id).not.toBe(r.notices[0]!.id);
  });

  it('an ending an older version recorded with no moment: the id is the run\'s alone, the same in each delivery', async () => {
    const r = await rig(make);
    const P = r.process_('P', async () => { throw new Error('the receiver is down'); });
    await P.attempt(true);
    await r.setNull('ended_at');
    const Q = r.diesDelivering('Q');
    void Q.runs.sweep();
    await Q.delivering;
    await Q.die();
    const S = r.process_('S');
    expect(await S.runs.sweep()).toBe(1);
    expect(r.notices.slice(1).map((n) => n.id)).toEqual(['/x', '/x']);
    expect(await S.runs.sweep()).toBe(0);
    expect(await r.completion()).toMatchObject({ execStatus: null, deliveredAtMs: expect.any(Number) });
  });

  it('a scope\'s run: the id carries the scope', async () => {
    const r = await rig(make);
    const of = (s: string | undefined) => (s === undefined ? r.journal : withOrg(r.journal as never, s)) as unknown as Journal;
    const P = r.process_('P', undefined, of);
    r.st.fail = false;
    const c = r.closed();
    await P.runs.start({ runId: 'x', scope: 'acme', launch: r.launchOn(of('acme'), 'x') });
    await c;
    expect(told(r.notices)).toEqual(['P completed']);
    names(r.notices[0]!, 'acme');
  });

  describe('the run is started again while the notice of its first ending is being delivered', () => {
    it.each([
      ['it ends again after that delivery is over', false],
      ['it ends again before that delivery is over', true],
    ] as const)('%s: its own ending is told too, under its own id', async (_how, endsFirst) => {
      const r = await rig(make);
      const P = r.diesDelivering('P'); // held in its receiver; here it comes back
      await P.runs.start({ runId: 'x', launch: r.launchOn(r.journal, 'x') });
      await P.delivering;
      // Another caller's detached attempt over the failed run, executing under Q's hold.
      const again = await r.store.admission.admit({ orgId: r.org, runId: 'x', caller: { kind: 'unknown' } as never, kind: 'agent', startedBy: 'direct', executor: { processId: 'Q', holdId: 'hq', eventsFromSeq: 0 } });
      expect(await r.completion()).toMatchObject({ execStatus: 'running', holderHoldId: 'hq', outcome: 'running', endedAt: null, deliveredAtMs: null });
      const end = async () => expect(await r.store.endings.completeRun({ orgId: r.org, runId: 'x', attemptEpoch: again.attemptEpoch })).toMatchObject({ outcome: 'completed', owed: true });
      if (endsFirst) await end();
      const over = r.closed();
      P.comesBack();
      await over;
      expect(await r.completion()).toMatchObject({ holderHoldId: 'hq', deliveredAtMs: null });
      if (!endsFirst) await end();
      // Q is gone owing its notice (it is alive nowhere here): the next sweep tells it.
      const S = r.process_('S');
      expect(await S.runs.sweep()).toBe(1);
      expect(told(r.notices)).toEqual(['P failed', 'S completed']);
      for (const n of r.notices) names(n);
      expect(r.notices[1]!.id).not.toBe(r.notices[0]!.id);
      expect(await S.runs.sweep()).toBe(0);
      expect(r.notices).toHaveLength(2);
      expect(await r.completion()).toMatchObject({ execStatus: null, deliveredAtMs: expect.any(Number) });
    });
  });
});
