// A call the duplicate policy skips (`skip`: the same work was already done in the conversation) is recorded `skipped`:
// nobody refused it. Everything a reader does with it is what it did when it was recorded `denied`: the body does not run,
// then or on any replay; the model is told the same words each time; it is no effect to undo, no question to answer, no
// count against a limit, no link of a loop chain. A person's refusal is still `denied`. Both forms of a call are here: one
// that is its own call, and one that shares a window with every call of the same arguments (`idempotency: 'args'`).
//
// A record 0.19 left (`denied` beside the skip notice) is made from this version's by the one value, and read beside it.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { createGnl, toJournal, compensateRun, effectsRanIn, pendingWork, RunDrainedError, type Storage } from '../src/index.js';
import { taskOutcome } from '../src/deferred.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf, type Store } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import type { MongoEngine } from '../src/store/mongo-engine.js';
import { createMockModel, finalTextResult, toolCallResult } from './mock.js';
import { STORES } from './cancel-test-stores.js';
import { rowsOfRun } from './flagged-run.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
afterAll(() => { vi.restoreAllMocks(); });
const caught = (p: Promise<unknown>) => p.then((v) => v, (e: unknown) => e);

type Form = 'call' | 'windowed';
async function rig(make: () => Promise<Storage>, form: Form) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as any;
  const scope = await scopeOf(journal, 'skipped-calls');
  const store = scope.store as unknown as Store;
  const org = (scope.at as { orgId?: string }).orgId ?? '';
  const bodies: string[] = [];
  /** What the model was given for its calls, at each of its turns after a call. */
  const told: unknown[][] = [];
  const st: { calls: string[]; next?: () => void } = { calls: ['x'] };
  const model = createMockModel(async ({ prompt }: any) => {
    const results = prompt.filter((m: any) => m.role === 'tool').flatMap((m: any) => m.content).map((c: any) => c.output.value);
    if (results.length) told.push(results);
    if (results.length < st.calls.length) return toolCallResult('mail', `c${results.length + 1}`, { to: st.calls[results.length] });
    st.next?.();
    return finalTextResult('ok');
  });
  const mail = {
    description: 'mail', sideEffect: true, effectClass: 'notification', recover: async () => ({ done: false as const }),
    compensate: async () => 'undone', execute: async (a: { to: string }) => { bodies.push(a.to); return { sent: a.to }; },
    ...(form === 'windowed' ? { idempotency: 'args' } : {}),
  };
  const gnl = createGnl({ storage, memory: false, preset: 'headless', agents: { m: { model, tools: { mail } }, asks: { model, tools: { mail: { ...mail, confirm: true } } } } } as never) as any;
  const run = (runId: string, more: object = {}, agent = 'm') => gnl.run(agent, { runId, prompt: 'p', threadId: 't', resourceId: 'u', ...more });
  const calls = async (runId: string) => ((await storage.runs.readRun(runId)) as Array<{ kind: string; key: string; value: any }>).filter((e) => e.kind === 'tool');
  const statuses = async (runId: string) => (await calls(runId)).map((e) => e.value.status);
  /** The calls of run `runId` as 0.19 recorded a skip. */
  const as019 = async (runId: string) => {
    const e = engineOf(store);
    if (e.family === 'sql') { const d = (e as SqlEngine).dialect; await (e as SqlEngine).query(`UPDATE ${d.table('tool_calls')} SET ${d.id('state')} = 'denied' WHERE org_id = $1 AND run_id = $2 AND ${d.id('state')} = 'skipped'`, [org, runId]); }
    else await (e as MongoEngine).coll('tool_calls').updateMany({ org_id: org, run_id: runId, state: 'skipped' }, { $set: { state: 'denied' } });
    expect(new Set(await statuses(runId))).toEqual(new Set(['denied']));
  };
  // The work is done once: every later call of the same arguments in this conversation is a duplicate.
  expect((await run('first')).text).toBe('ok');
  expect(bodies).toEqual(['x']);
  told.length = 0;
  return { storage, journal, store, org, bodies, told, st, run, calls, statuses, as019 };
}
type Rig = Awaited<ReturnType<typeof rig>>;
const NOTICE = { __gnl_skipped: true, notice: expect.stringMatching(/^The tool 'mail' was NOT executed: the identical action already completed earlier in thread 't'/), detail: expect.objectContaining({ toolName: 'mail' }) };

describe.each(STORES)('a duplicate the policy skips — %s', (_name, make) => {
  describe.each(['call', 'windowed'] as const)('a call of the %s form', (form) => {
    it('is recorded skipped, in the run\'s record and in its row; it ran nothing and holds nothing', async () => {
      const r = await rig(make, form);
      expect((await r.run('dup')).text).toBe('ok');
      expect(r.bodies).toEqual(['x']);
      expect(r.told).toEqual([[NOTICE]]);
      expect(await r.statuses('dup')).toEqual(['skipped']);
      const rows = await rowsOfRun(r.journal, 'dup');
      expect(rows.filter((l) => l.startsWith('tool_calls|')).map((l) => /(?:^|¦ |\|)state=(\w+)/.exec(l)![1])).toEqual(['skipped']);
      expect(await r.statuses('first')).toEqual(['succeeded']);
    });

    /** How the run ended the first time, and what the second call of it brings. */
    const AGAIN: Array<[string, () => void, object]> = [
      ['its run failed after it, and is run again', () => { throw new Error('model down'); }, {}],
      ['its run was left unfinished after it (a drain), and goes on', () => { throw new RunDrainedError('dup'); }, {}],
      ['its run failed after it, and is run again with a yes for the call', () => { throw new Error('model down'); }, { approvals: { c1: true } }],
      ['its run failed after it, and is run again with a no for the call', () => { throw new Error('model down'); }, { approvals: { c1: false } }],
    ];
    it.each(AGAIN)('%s: the body does not run, the model is told the same, the call is never executed; so it is for a record 0.19 left', async (_how, stop, more) => {
      const outcomes = [];
      for (const left of ['this version', '0.19'] as const) {
        const r = await rig(make, form);
        r.st.next = stop;
        expect(await caught(r.run('dup'))).toBeInstanceOf(Error);
        expect(r.told).toEqual([[NOTICE]]);
        const before = r.told.splice(0)[0];
        if (left === '0.19') await r.as019('dup');
        const status = await r.statuses('dup');
        r.st.next = undefined;
        const again = await r.run('dup', more);
        expect(again.text).toBe('ok');
        expect(again.interrupts ?? []).toEqual([]);
        expect(r.told).toEqual([before]);
        expect(r.bodies).toEqual(['x']);
        // A windowed call's own row mirrors its window, and a replay writes the mirror again: under its name of today.
        expect(await r.statuses('dup'), 'the record after the replay').toEqual(form === 'windowed' ? ['skipped'] : status);
        // …and once it completed, the same answer again, with no turn of the model.
        r.told.length = 0;
        expect((await r.run('dup')).text).toBe('ok');
        expect(r.told).toEqual([]);
        outcomes.push({ before, bodies: r.bodies, text: again.text });
      }
      expect(outcomes[1]).toEqual(outcomes[0]);
    });

    it('counts against nothing: more skips than the call limit in one run, and the different call after them runs', async () => {
      const r = await rig(make, form);
      r.st.calls = ['x', 'x', 'y'];
      expect((await r.run('dup', { limits: { maxToolCalls: 1 } })).text).toBe('ok');
      expect(r.told.at(-1)).toEqual([NOTICE, NOTICE, { sent: 'y' }]);
      expect(r.bodies).toEqual(['x', 'y']);
      expect(await r.statuses('dup')).toEqual(['skipped', 'skipped', 'succeeded']);
    });

    it('is no effect and no question: nothing to undo, nothing pending; a background task that ends so was not executed', async () => {
      const r = await rig(make, form);
      await r.run('dup');
      expect(await effectsRanIn(r.journal, 'dup')).toBe(false);
      expect(await effectsRanIn(r.journal, 'first')).toBe(true);
      const undone = await compensateRun('dup', { journal: r.journal, dryRun: true } as never) as { entries: unknown[] };
      expect(undone.entries).toEqual([]);
      const p = await pendingWork(r.journal);
      expect([p.inDoubt, p.awaitingApproval]).toEqual([[], []]);
      const callId = (await r.calls('dup'))[0]!.key.split(':tool:')[1]!;
      expect(await taskOutcome(r.journal, 'dup', callId)).toEqual({ state: 'denied', output: NOTICE });
      expect(await taskOutcome(r.journal, 'first', (await r.calls('first'))[0]!.key.split(':tool:')[1]!)).toEqual({ state: 'completed', output: { sent: 'x' } });
    });

    it('a person\'s refusal is still denied, and the model hears that a person refused', async () => {
      const r = await rig(make, form);
      r.st.calls = ['z'];
      const asked = await r.run('no', {}, 'asks');
      expect(asked.interrupts).toHaveLength(1);
      const answered = await r.run('no', { approvals: { [asked.interrupts[0].toolCallId]: false } }, 'asks');
      expect(answered.text).toBe('ok');
      expect(r.told).toEqual([[{ __denied: true, reason: expect.stringMatching(/A human REFUSED this call/) }]]);
      expect(await r.statuses('no')).toEqual(['denied']);
      expect(r.bodies).toEqual(['x']);
    });
  });
});
