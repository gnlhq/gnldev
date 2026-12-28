// A run that failed or waited under `gnl.run` and was ended by a direct call (`resumeRun`, `runDurable`, `streamDurable`),
// which writes no event: the RECORD says how it ended, and `gnl.follow`, `gnl.run`, `gnl.stream` and GET /runs/:id/events tell
// that, not the event log's earlier failure or question. What the log lacks is written to it once, however many read it.
//
// ORDER, NOT TIMING: a direct call "works" while its model waits on a gate; a follower "waits" once it has asked the run's
// record several times after that; the one-minute limit is driven by a clock that jumps, never waited for.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { BasicMemory, cancelAgentRun, createGnl, readRunEvents, readRunOutcome, resumeRun, runDurable, STAFF, streamDurable, toJournal, type Storage } from '@gnldev/durable';
import { createRestApi } from '../src/index.js';
import { STORES } from '../../durable/test/cancel-test-stores-dist.js';
import { lookTool, scriptedModel, type Turn } from '../../durable/test/scripted-model.js';
import { scopeOf } from '../../durable/dist/store-scope.js';
import { call } from './call.js';

beforeAll(() => { for (const k of ['warn', 'error', 'log'] as const) vi.spyOn(console, k).mockImplementation(() => {}); });
afterEach(() => { vi.mocked(Date.now).mockRestore?.(); });
afterAll(() => { vi.restoreAllMocks(); });

const DIRECT = ['resumeRun', 'runDurable', 'streamDurable'] as const;
type Direct = (typeof DIRECT)[number];
const gateOf = () => { let open!: () => void; const opened = new Promise<void>((r) => { open = r; }); return { open, opened }; };
const failure = (e: any) => ({ error: String(e?.message), ...(e?.code ? { code: e.code } : {}) });

async function rig(make: () => Promise<Storage>, o: { asks?: boolean } = {}) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as any;
  /** What the model does now; by default it calls the tool once and answers. */
  const st: { turn?: () => Turn; gate?: Promise<void>; atGate?: () => void } = {};
  const prompts: unknown[] = [];
  const scripted = scriptedModel((n) => st.turn?.() ?? (n === 0 ? { say: 'looking', call: true } : { say: 'THE ANSWER' }), prompts as never);
  const held = (f: (x: any) => Promise<any>) => async (x: any) => { if (st.gate) { st.atGate?.(); await st.gate; } return f(x); };
  const model = { ...scripted, doGenerate: held(scripted.doGenerate), doStream: held(scripted.doStream) };
  const bodies: number[] = [];
  const tools = lookTool((n) => { bodies.push(n); });
  const guard = o.asks ? { guard: () => ({ action: 'require-approval', reason: 'a person decides' }) } : {};
  const config = { storage, memory: new BasicMemory(storage.runs as never), detached: { sweepMs: 0, pollMs: 1 }, agents: { a: { model, tools, maxSteps: 6, ...guard } } } as never;
  const gnl = createGnl(config) as any;
  const api = createRestApi(config, { allowOpenAccess: true, protectionsBanner: false } as never);
  const ask = { runId: 'x', prompt: 'question', threadId: 't' };
  const first = () => gnl.run('a', ask).then((r: any) => (r.interrupts.length ? 'waits' : r.text), failure);
  /** The run once more through a door that writes no event. */
  const direct = async (door: Direct, more: object = {}): Promise<unknown> => {
    const args = { runId: 'x', journal, model, tools, caller: STAFF, maxSteps: 6, ...guard, ...more };
    try {
      if (door === 'resumeRun') return (await resumeRun('x', { journal, model, tools, caller: STAFF, maxSteps: 6, ...guard, ...more } as never)).text;
      if (door === 'runDurable') return (await runDurable({ ...args, prompt: 'question' } as never)).text;
      const s = await streamDurable({ ...args, prompt: 'question' } as never);
      return await s.text;
    } catch (e) { return failure(e); }
  };
  /** Every event-reading door: its answer or its error. */
  const READERS: Record<string, () => Promise<unknown>> = {
    'gnl.follow': async () => (await gnl.follow('x')).text,
    'gnl.run': async () => (await gnl.run('a', ask)).text,
    'gnl.stream': async () => (await gnl.stream('a', ask)).text,
    'GET /runs/:id/events': async () => {
      const text = await (await call(api, '/runs/x/events')).text();
      const events = text.split('\n\n').flatMap((f) => { const event = /^event: ?(.*)$/m.exec(f)?.[1]; return event ? [{ event, data: JSON.parse(/^data: ?(.*)$/m.exec(f)?.[1] ?? 'null') }] : []; });
      const end = events.at(-1)!;
      if (end.event === 'error') throw Object.assign(new Error(end.data.error), { code: end.data.code });
      expect(end.event).toBe('done');
      // The answer is the text of the run's last step.
      return events.slice(events.map((e) => e.event).lastIndexOf('step-start') + 1).filter((e) => e.event === 'text-delta').map((e) => e.data.text ?? e.data).join('');
    },
  };
  const read = (door: string) => READERS[door]!().catch(failure);
  const states = async () => (await readRunEvents(journal, 'x', 0)).filter((e) => e.kind === 'status').map((e) => (e.data as { state: string }).state);
  const endings = (scopeOf as any)(journal, 'finished-elsewhere').then((s: any) => s.store.endings);
  /** Resolves once the run's record was asked `n` more times: a follower that asks again and again waits. */
  const asked = async (n: number): Promise<void> => {
    const e = await endings;
    const real = e.readCompletion;
    await new Promise<void>((done) => { e.readCompletion = function (this: unknown, ...a: unknown[]) { if (--n <= 0) done(); return real.apply(e, a); }; });
    e.readCompletion = real;
  };
  return { storage, journal, st, prompts, bodies, gnl, api, first, direct, read, states, asked };
}
const READ = ['gnl.follow', 'gnl.run', 'gnl.stream', 'GET /runs/:id/events'] as const;
const down = (): Turn => ({ fails: Object.assign(new Error('model is down'), { name: 'DownError' }) });

describe.each(STORES)('a run ended by a door that writes no event — %s', (_name, make) => {
  describe.each(DIRECT)('%s', (door) => {
    it.each(READ)('finished a run that had failed: %s tells the answer', async (reader) => {
      const r = await rig(make);
      r.st.turn = down;
      expect(await r.first()).toMatchObject({ error: 'model is down' });
      r.st.turn = undefined;
      expect(await r.direct(door)).toBe('THE ANSWER');
      const calls = r.prompts.length;
      expect(await r.read(reader)).toBe('THE ANSWER');
      expect(r.prompts).toHaveLength(calls); // read, not run again
      expect((await readRunOutcome(r.journal, 'x'))?.status).toBe('completed');
    });

    it.each(READ)('finished a run that waited for a person: %s tells the answer, not the question', async (reader) => {
      const r = await rig(make, { asks: true });
      expect(await r.first()).toBe('waits');
      const id = (await (await r.gnl.follow('x')).ended).interrupts[0].toolCallId;
      expect(await r.direct(door, { approvals: { [id]: true } })).toBe('THE ANSWER');
      expect(await r.read(reader)).toBe('THE ANSWER');
      expect(r.bodies).toHaveLength(1);
    });
  });

  it('several followers at once, then a late one: the same answer and the same steps, and the missing part is in the log once', async () => {
    const r = await rig(make);
    r.st.turn = down;
    await r.first();
    r.st.turn = undefined;
    await r.direct('resumeRun');
    const told = async () => { const f = await r.gnl.follow('x'); return { text: await f.text, steps: (await f.steps).map((s: any) => [s.text, s.toolCalls.length, s.toolResults.map((t: any) => t.output)]), reason: await f.finishReason }; };
    const together = await Promise.all([told(), told(), told(), told()]);
    expect(together[0]).toEqual({ text: 'THE ANSWER', steps: [['looking', 1, ['seen']], ['THE ANSWER', 0, []]], reason: 'stop' });
    for (const t of together) expect(t).toEqual(together[0]);
    const events = await readRunEvents(r.journal, 'x', 0);
    expect(await told()).toEqual(together[0]);
    expect(await readRunEvents(r.journal, 'x', 0)).toEqual(events);
    expect(events.filter((e) => e.kind === 'text').map((e) => (e.data as { text: string }).text)).toEqual(['looking', 'THE ANSWER']);
    expect((await r.states()).filter((s) => s === 'completed')).toHaveLength(1);
    expect(events.map((e) => e.seq)).toEqual(events.map((_e, i) => i + 1));
  });

  it.each(DIRECT)('a follower that came while %s worked waits for its ending, and a late one is told the same', async (door) => {
    const r = await rig(make);
    r.st.turn = down;
    await r.first();
    r.st.turn = undefined;
    const g = gateOf();
    const works = new Promise<void>((res) => { r.st.atGate = res; });
    r.st.gate = g.opened;
    const working = r.direct(door);
    await works;
    let over = false;
    const live = r.read('gnl.follow').finally(() => { over = true; });
    await r.asked(6);
    expect(over).toBe(false);
    r.st.gate = undefined;
    g.open();
    expect(await working).toBe('THE ANSWER');
    expect(await live).toBe('THE ANSWER');
    expect(await r.read('gnl.follow')).toBe('THE ANSWER');
  });

  it("a follower waits a minute at most: then `run_busy`, which is not written down; the run's ending is told to the next one", async () => {
    const r = await rig(make);
    r.st.turn = down;
    await r.first();
    r.st.turn = undefined;
    const g = gateOf();
    const works = new Promise<void>((res) => { r.st.atGate = res; });
    r.st.gate = g.opened;
    const working = r.direct('resumeRun');
    await works;
    const before = await readRunEvents(r.journal, 'x', 0);
    const now = Date.now.bind(Date);
    let ahead = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + (ahead += 2_100)); // every look at the clock is an idle check later
    const told = await r.read('gnl.follow');
    expect(told).toMatchObject({ code: 'run_busy', error: expect.stringContaining('has no ending yet') });
    vi.mocked(Date.now).mockRestore();
    expect(await readRunEvents(r.journal, 'x', 0)).toEqual(before);
    r.st.gate = undefined;
    g.open();
    expect(await working).toBe('THE ANSWER');
    expect(await r.read('gnl.follow')).toBe('THE ANSWER');
  });

  it.each(DIRECT)('%s failed otherwise: a follower is told the later failure, not the one in the log', async (door) => {
    const r = await rig(make);
    r.st.turn = down;
    await r.first();
    r.st.turn = () => ({ fails: Object.assign(new Error('the second failure'), { name: 'DownError' }) });
    expect(await r.direct(door)).toMatchObject({ error: 'the second failure' });
    for (const reader of ['gnl.follow', 'GET /runs/:id/events']) expect(await r.read(reader), reader).toMatchObject({ error: 'the second failure' });
  });

  it('canceled while it waited: every door tells the cancel, not the question', async () => {
    const r = await rig(make, { asks: true });
    await r.first();
    expect(await cancelAgentRun(r.journal, 'x', { reason: 'stop' })).toMatchObject({ canceled: true });
    for (const reader of READ) expect(await r.read(reader), reader).toMatchObject({ code: 'run_canceled' });
  });

  it('a direct call that was canceled after a failure: a follower is told the cancel', async () => {
    const r = await rig(make);
    r.st.turn = down;
    await r.first();
    r.st.turn = undefined;
    const g = gateOf();
    const works = new Promise<void>((res) => { r.st.atGate = res; });
    r.st.gate = g.opened;
    const working = r.direct('resumeRun');
    await works;
    expect(await cancelAgentRun(r.journal, 'x', { reason: 'stop' })).toMatchObject({ canceled: true });
    r.st.gate = undefined;
    g.open();
    expect(await working).toMatchObject({ code: 'run_canceled' });
    for (const reader of READ) expect(await r.read(reader), reader).toMatchObject({ code: 'run_canceled' });
  });

  it('a direct call that asks a person after a failure: a follower is told the question', async () => {
    const r = await rig(make, { asks: true });
    r.st.turn = down;
    await r.first();
    r.st.turn = undefined;
    await r.direct('resumeRun');
    const f = await r.gnl.follow('x');
    expect(await f.ended).toMatchObject({ state: 'waiting-approval', interrupts: [expect.objectContaining({ toolName: 'look' })] });
    expect(r.bodies).toEqual([]);
  });

  it('a run no event was ever written for (a direct call from its birth): followed, its answer; failed, its failure', async () => {
    const r = await rig(make);
    expect(await r.direct('runDurable')).toBe('THE ANSWER');
    expect(await r.read('gnl.follow')).toBe('THE ANSWER');
    const s = await rig(make);
    s.st.turn = down;
    await s.direct('runDurable');
    expect(await s.read('gnl.follow')).toMatchObject({ error: 'model is down' });
  });
});
