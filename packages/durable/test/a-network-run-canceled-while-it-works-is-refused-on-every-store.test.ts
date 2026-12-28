// A network run canceled WHILE IT WORKS answers `RunCanceledError`, as an agent's and a workflow's door do, and starts
// nothing more: no router call, no member, no `onFinal` after the cancel. The loop used to read no cancel of its own, so a
// cancel that landed while the router or a member worked let it go on, and the door answered a text over a run whose row
// said `canceled`. At every point the row and the answer agree, and asked again the run is refused with nothing written.
//
// ORDER, NOT TIMING: the cancel is made from inside the router, the member or the observer, so its place is the test's.
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { createGnl, toJournal, runNetwork, cancelAgentRun, type Storage } from '../src/index.js';
import { RunCanceledError } from '../src/cancel.js';
import { createMockModel, finalTextResult, toolCallResult } from './mock.js';
import { STORES } from './cancel-test-stores.js';
import { everything, runRow } from './flagged-run.js';
import { scopeOf } from '../src/store-scope.js';
import { setRunState } from './store/admission/fixture.js';

const ROUTE = { action: 'route', agent: 'a', task: 'go' };
const FINAL = { action: 'final', answer: 'done' };
const caught = (p: Promise<unknown>) => p.then((v) => ({ answered: v }), (e: unknown) => e);

/** Where the cancel lands, and everything the run did before it: nothing may come after `CANCEL`. */
const POINTS = [
  ['before the first router call', 'routeStart:0', []],
  ['during a router call that answers final', 'router:final', ['router']],
  ['during a router call that hands work to a member', 'router:route', ['router']],
  ['during a router call that fails', 'router:throw', ['router']],
  ['during a router call that answers no decision, before it is asked once more', 'router:garbage', ['router']],
  ['after the decision, before the member starts', 'agentStart', ['router']],
  ['during the member', 'member', ['router', 'member']],
  ['during a member that then waits on a person', 'member:waits', ['router', 'member']],
  ['during a member that then fails', 'member:throw', ['router', 'member']],
  ['after the member, before the next router call', 'routeStart:1', ['router', 'member']],
  ['before the final answer the iteration limit forces', 'forced:before', ['router', 'member']],
  ['during the final answer the iteration limit forces', 'forced:during', ['router', 'member', 'router']],
] as const;
type Point = (typeof POINTS)[number][1] | 'never';

async function rig(make: () => Promise<Storage>, at: Point) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as never;
  const log: string[] = [];
  const cancel = async (when: boolean) => {
    if (!when) return;
    expect(await cancelAgentRun(journal, 'x', { reason: 'live' })).toEqual({ canceled: true });
    log.push('CANCEL');
  };
  let turn = 0;
  const router = createMockModel(async () => {
    const t = turn++;
    log.push('router');
    await cancel((t === 0 && at.startsWith('router:')) || (t === 1 && at === 'forced:during'));
    if (at === 'router:throw') throw new Error('provider down');
    if (at === 'router:garbage') return finalTextResult('no decision');
    return finalTextResult(JSON.stringify(at === 'router:final' || t > 0 ? FINAL : ROUTE));
  });
  const forced = at.startsWith('forced:');
  const go = () => runNetwork({
    runId: 'x', journal, task: 't', routerModel: router, maxIterations: forced ? 1 : 6,
    observer: {
      onRouteStart: (i: number) => cancel(at === `routeStart:${i}` || (at === 'forced:before' && i === 1)),
      onAgentStart: () => cancel(at === 'agentStart'),
      onFinal: () => { log.push('onFinal'); },
    },
    agents: { a: { description: 'a', run: async () => {
      log.push('member');
      await cancel(at.startsWith('member'));
      if (at === 'member:throw') throw new Error('declined');
      return at === 'member:waits' ? { text: '', interrupts: [{ toolCallId: 'c' }] } : { text: 'r' };
    } } },
  } as never);
  return { storage, journal, log, go };
}

describe.each(STORES)('a network run canceled while it works — %s', (_name, make) => {
  it.each(POINTS)('%s: refused as canceled, nothing starts after it, the row says canceled', async (_what, at, before) => {
    const r = await rig(make, at);
    const got = await caught(r.go());
    expect(r.log).toEqual([...before, 'CANCEL']);
    expect(got).toBeInstanceOf(RunCanceledError);
    expect(got).toMatchObject({ code: 'run_canceled', runId: 'x', reason: 'live' });
    expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'canceled', status: 'canceled', canceled_by: 'caller', cancel_reason: { json: 'live' }, ended_at: expect.any(Number) });

    // Asked again: the same refusal, and not one row changes.
    const rows = await everything(r.journal);
    r.log.length = 0;
    expect(await caught(r.go())).toMatchObject({ name: 'RunCanceledError', runId: 'x', reason: 'live' });
    expect(r.log).toEqual([]);
    expect(await everything(r.journal)).toEqual(rows);
  });

  it('never canceled: it answers, its row completed; canceled too late, it still answers its recorded result', async () => {
    const r = await rig(make, 'never');
    expect(await r.go()).toMatchObject({ text: 'done' });
    expect(r.log).toEqual(['router', 'member', 'router', 'onFinal']);
    expect(await cancelAgentRun(r.journal, 'x', { reason: 'late' })).toEqual({ canceled: false, ended: 'completed' });
    expect(await r.go()).toMatchObject({ text: 'done' });
    expect(r.log).toEqual(['router', 'member', 'router', 'onFinal', 'onFinal']);
    expect(await runRow(r.journal, 'x')).toMatchObject({ outcome: 'completed', canceled_at: null });
  });

  // The answer is told to `onFinal` only of a run that is not canceled: `onRouteDecision` of that answer runs just before.
  it.each([
    ['the router\'s answer', 6, false],
    ['the answer the iteration limit forces', 1, false],
    ['a frozen answer, by an attempt entered after one that stopped before its ending', 6, true],
  ] as const)('canceled while %s is told: refused, and `onFinal` is not called; not canceled, it is called once with it', async (_what, maxIterations, frozen) => {
    for (const canceled of [true, false]) {
      const storage = await make();
      const journal = toJournal(storage.runs as never) as never;
      const told: string[] = [];
      let turn = 0;
      let armed = false;
      const router = createMockModel(async () => finalTextResult(JSON.stringify(turn++ === 0 ? ROUTE : FINAL)));
      const go = () => runNetwork({
        runId: 'x', journal, task: 't', routerModel: router, maxIterations,
        observer: {
          onRouteDecision: async (_i: number, d: { action: string }, cached: boolean) => {
            told.push(`${d.action}${cached ? ' (frozen)' : ''}`);
            if (d.action !== 'final' || !armed) return;
            expect(await cancelAgentRun(journal, 'x', { reason: 'live' })).toEqual({ canceled: true });
            told.push('CANCEL');
          },
          onFinal: (answer: string) => { told.push(`onFinal ${answer}`); },
        },
        agents: { a: { description: 'a', run: async () => ({ text: 'r' }) } },
      } as never);
      if (frozen) {
        await go();
        const s = await scopeOf(journal, 'network-on-final');
        await setRunState(s.store as never, (s.at as { orgId?: string }).orgId ?? '', 'x', { outcome: 'running' });
        told.length = 0;
      }
      armed = canceled;
      const got = await caught(go());
      const decided = frozen ? ['route (frozen)', 'final (frozen)'] : ['route', 'final'];
      if (canceled) {
        expect(told).toEqual([...decided, 'CANCEL']);
        expect(got).toMatchObject({ name: 'RunCanceledError', code: 'run_canceled', runId: 'x', reason: 'live' });
        expect(await runRow(journal, 'x')).toMatchObject({ outcome: 'canceled' });
      } else {
        expect(told).toEqual([...decided, 'onFinal done']);
        expect(got).toMatchObject({ answered: { text: 'done' } });
        expect(await runRow(journal, 'x')).toMatchObject({ outcome: 'completed', canceled_at: null });
      }
    }
  });

  // A route decision hands work to a member: `onRouteDecision` runs just before `onAgentStart`. A run canceled in it is
  // refused before the member is told it starts, whether the decision is new or frozen from an attempt that stopped.
  it.each([['a fresh route decision', false], ['a frozen route decision, by an attempt entered after one whose member failed', true]] as const)('canceled while %s is told: refused, `onAgentStart` is not called and no member runs; not canceled, it is called once', async (_what, frozen) => {
    for (const canceled of [true, false]) {
      const storage = await make();
      const journal = toJournal(storage.runs as never) as never;
      const told: string[] = [];
      let turn = 0;
      let armed = false;
      let broken = frozen;
      let ran = 0;
      const router = createMockModel(async () => finalTextResult(JSON.stringify(turn++ === 0 ? ROUTE : FINAL)));
      const go = () => runNetwork({
        runId: 'x', journal, task: 't', routerModel: router,
        observer: {
          onRouteDecision: async (_i: number, d: { action: string }, cached: boolean) => {
            told.push(`${d.action}${cached ? ' (frozen)' : ''}`);
            if (d.action !== 'route' || !armed) return;
            expect(await cancelAgentRun(journal, 'x', { reason: 'live' })).toEqual({ canceled: true });
            told.push('CANCEL');
          },
          onAgentStart: () => { told.push('onAgentStart'); },
        },
        agents: { a: { description: 'a', run: async () => { ran++; if (broken) throw new Error('member down'); return { text: 'r' }; } } },
      } as never);
      if (frozen) {
        await caught(go());
        broken = false;
        told.length = 0;
        ran = 0;
      }
      armed = canceled;
      const got = await caught(go());
      const decided = frozen ? 'route (frozen)' : 'route';
      if (canceled) {
        expect(told).toEqual([decided, 'CANCEL']);
        expect(ran).toBe(0);
        expect(got).toMatchObject({ name: 'RunCanceledError', code: 'run_canceled', runId: 'x', reason: 'live' });
        expect(await runRow(journal, 'x')).toMatchObject({ outcome: 'canceled' });
      } else {
        expect(told.filter((t) => t === 'onAgentStart')).toEqual(['onAgentStart']);
        expect(told[0]).toBe(decided);
        expect(ran).toBe(1);
        expect(got).toMatchObject({ answered: { text: 'done' } });
      }
    }
  });

  it.each(['router', 'member'] as const)('gnl.runNetwork, canceled during its %s: refused; the router is not asked again; the member\'s own run ends canceled with it', async (where) => {
    const storage = await make();
    const journal = toJournal(storage.runs as never) as never;
    const ran: string[] = [];
    const cancel = async () => { expect(await cancelAgentRun(journal, 'x', { reason: 'live' })).toEqual({ canceled: true }); };
    const router = createMockModel(async () => { ran.push('router'); if (where === 'router') await cancel(); return finalTextResult(JSON.stringify(ran.includes('member') ? FINAL : ROUTE)); });
    const member = createMockModel(async () => { ran.push('member'); await cancel(); return finalTextResult('r'); });
    const gnl = createGnl({ storage, agents: { a: { model: member } }, networks: { n: { router, agents: ['a'] } } } as never) as any;
    const got = await caught(gnl.runNetwork('n', { runId: 'x', task: 't' }));
    expect(got).toBeInstanceOf(RunCanceledError);
    expect(got).toMatchObject({ code: 'run_canceled', runId: 'x', reason: 'live' });
    expect(ran).toEqual(where === 'router' ? ['router'] : ['router', 'member']);
    const list = (await storage.runs.listRuns({ limit: 50 } as never)).items as Array<{ runId: string; status: string }>;
    expect(list.map((x) => x.status)).toEqual(where === 'router' ? ['canceled'] : ['canceled', 'canceled']);
  });

  it('a member whose OWN run was canceled, and not the network\'s: the network ends failed, not running', async () => {
    const storage = await make();
    const journal = toJournal(storage.runs as never) as never;
    const router = createMockModel(async () => finalTextResult(JSON.stringify(ROUTE)));
    // The member's own cancel lands in its tool: its next step finds it, and it never answers the network.
    const look = { description: 'look', inputSchema: z.object({}), idempotent: true, execute: async () => {
      const list = (await storage.runs.listRuns({ limit: 50 } as never)).items as Array<{ runId: string }>;
      expect(await cancelAgentRun(journal, list.find((x) => x.runId !== 'x')!.runId, { reason: 'the member only' })).toEqual({ canceled: true });
      return 'seen';
    } };
    const member = createMockModel(async ({ prompt }: any) => (prompt.some((m: any) => m.role === 'tool') ? finalTextResult('r') : toolCallResult('look', 'call_0', {})));
    const gnl = createGnl({ storage, agents: { a: { model: member, tools: { look } } }, networks: { n: { router, agents: ['a'] } } } as never) as any;
    const got = await caught(gnl.runNetwork('n', { runId: 'x', task: 't' })) as { name: string; runId: string };
    expect(got).toMatchObject({ name: 'RunCanceledError', reason: 'the member only' });
    expect(got.runId).not.toBe('x');
    expect(await runRow(journal, 'x')).toMatchObject({ outcome: 'failed', status: 'failed', canceled_at: null });
  });
});
