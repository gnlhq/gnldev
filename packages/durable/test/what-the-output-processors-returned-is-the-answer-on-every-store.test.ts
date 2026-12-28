// WHAT THE OUTPUT PROCESSORS RETURNED IS THE ANSWER, and it is the only one: a redactor's removed text is in nothing a
// caller is given as the run's answer, through any door (`gnl.stream` and `gnl.follow` handed it back), and a processor that
// throws fails the run, so the text it stopped reaches nobody and no thread (every door but `runDurable` returned it and
// recorded the run completed). The run's record keeps what the model said: the same run again asks no model, and runs the
// processors again on it.
// `steps`, `content` and the live parts of a stream are the model's own, as documented; that is pinned here too, so a
// change of it is a decision and not an accident.
import { describe, it, expect } from 'vitest';
import { createGnl, ProcessorRetry, ProcessorTripwire, readRunOutcome, readRunOutputOf } from '../src/index.js';
import { STORES } from './cancel-test-stores.js';
import { OWN_DOORS, caught, endingRig, readAll, scriptedModel, streams, toldBy, type OwnDoor, type Turn } from './ending-rig.js';

const SECRET = 'jane@example.com';
const RAW = `write to ${SECRET} today`;
const CLEAN = 'write to [removed] today';
const clean = (v: any): any => JSON.parse(JSON.stringify(v).replaceAll(SECRET, '[removed]'));
const redactor = { name: 'redactor', processOutput: (o: any) => ({ ...o, text: clean(o.text), messages: clean(o.messages) }) };
/** The first step says the secret too: the thread is given every message of the turn. */
const twoSteps = (results: number): Turn => (results === 0 ? { say: RAW, call: true } : { say: RAW });
const TURN = ['user:question', `assistant:${CLEAN}+tool-call`, 'tool:tool-result', `assistant:${CLEAN}`];
const ANSWER = ['text', 'response', 'responseMessages', 'output'] as const;

/** What a result hands out as the run's answer, by name. */
async function answerOf(result: any): Promise<Record<string, any>> {
  const out: Record<string, any> = {};
  for (const k of ANSWER) if (k in result) out[k] = await result[k];
  return out;
}

describe.each(STORES)('what the output processors returned — %s', (_store, make) => {
  it.each(OWN_DOORS)('%s: the answer, the thread and the record hold the processed text; the steps are the model\'s own', async (door) => {
    const r = await endingRig(make, door, { script: twoSteps, processors: [redactor] });
    const result = await r.open();
    const parts = streams(door) ? (await readAll(result.fullStream)).parts : [];
    const answer = await answerOf(result);
    expect(answer.text).toBe(CLEAN);
    if (!door.startsWith('gnl')) expect(Object.keys(answer)).toEqual([...ANSWER]);
    if ('output' in answer) expect(answer.output).toBe(CLEAN);
    if ('responseMessages' in answer) expect(JSON.stringify(answer.responseMessages)).toContain('[removed]');
    expect(JSON.stringify([answer.text, answer.response?.messages, answer.responseMessages, answer.output])).not.toContain(SECRET);
    expect(await r.thread()).toEqual(TURN);
    expect(await readRunOutputOf(r.journal, 'x')).toBe(CLEAN);
    expect((await result.steps).at(-1).text).toBe(RAW);
    if (streams(door)) expect(parts.filter((p) => p.type === 'text-delta').map((p) => p.text).join('')).toBe(RAW + RAW);

    // Answered from its record, it is the same answer.
    const again = await answerOf(await r.open());
    expect(again.text).toBe(CLEAN);
    expect(JSON.stringify([again.text, again.response?.messages, again.responseMessages, again.output])).not.toContain(SECRET);
    expect(r.prompts).toHaveLength(2);
    expect(await r.thread()).toEqual(TURN);
  });

  it('gnl.follow: the processed text, for a reader that came while the run worked, one that left early, and one that came after', async () => {
    let answers!: () => void;
    const held = new Promise<void>((res) => { answers = res; });
    const r = await endingRig(make, 'gnl.stream', { script: (results) => (results === 0 ? { say: RAW, call: true } : { say: RAW, endsAfter: held }), processors: [redactor] });
    const started = await r.open();
    const beside = await r.gnl.follow('x');
    const left = await r.gnl.follow('x');
    const reader = left.fullStream.getReader();
    await reader.read();
    await reader.cancel();
    answers();
    for (const f of [started, beside, left, await r.gnl.follow('x')]) {
      expect(await f.text).toBe(CLEAN);
      expect((await f.steps).at(-1).text).toBe(RAW);
    }
  });

  it('a processor that returns no text returned that: the answer is empty, not the model\'s', async () => {
    for (const door of OWN_DOORS) {
      const r = await endingRig(make, door, { script: () => ({ say: RAW }), processors: [{ name: 'mute', processOutput: (o: any) => ({ ...o, text: '', messages: [] }) }] });
      expect(await r.text(), door).toBe('');
      expect(await readRunOutputOf(r.journal, 'x'), door).toBe('');
      if (door.startsWith('gnl')) expect(await (await r.gnl.follow('x')).text, door).toBe('');
      expect(await r.thread(), door).toEqual(['user:question']);
    }
  });
});

/** A processor that refuses the answer, and can be repaired. */
function gate(kind: 'tripwire' | 'bug' | 'step') {
  const st = { repaired: false, ran: 0 };
  const refuse = () => { throw kind === 'bug' ? new TypeError('cannot read x') : new ProcessorTripwire('blocked', 'gate', { rule: 1 }); };
  const hook = kind === 'step'
    ? { processOutputStep: () => { st.ran++; if (!st.repaired) refuse(); }, processOutput: redactor.processOutput }
    : { processOutput: (o: any) => { st.ran++; return st.repaired ? redactor.processOutput(o) : refuse(); } };
  return { st, processors: [{ name: 'gate', ...hook }] };
}
const REFUSALS = [
  ['blocks on purpose', 'tripwire', { name: 'ProcessorTripwire', message: 'blocked', processor: 'gate', detail: { rule: 1 } }],
  ['has a bug', 'bug', { name: 'TypeError', message: 'cannot read x' }],
  ['throws from its per-step hook', 'step', { name: 'ProcessorTripwire', message: 'blocked', processor: 'gate', detail: { rule: 1 } }],
] as const;

describe.each(STORES)('an output processor that throws — %s', (_store, make) => {
  describe.each(OWN_DOORS)('%s', (door) => {
    /** The door called, and everything it gives but the live parts, which left before the processor ran. */
    const refused = async (r: Awaited<ReturnType<typeof endingRig>>, error: object, tripwire: boolean) => {
      const given: any[] = [];
      if (streams(door)) {
        const result = await r.open();
        const got = await readAll(result.fullStream);
        expect(got.parts.map((p) => p.type)).not.toContain('finish');
        expect(toldBy(got)).toHaveLength(1);
        if (got.threw === undefined) expect(got.parts.at(-1).type).toBe('error');
        given.push(...toldBy(got), ...await Promise.all([...ANSWER, 'steps', 'finishReason', 'usage', 'content'].filter((k) => k in result).map((k) => caught(result[k]))));
      } else given.push(await caught(r.open()));
      for (const e of given) {
        expect(e).toMatchObject(error);
        if (tripwire) expect(e).toBeInstanceOf(ProcessorTripwire);
      }
      expect(JSON.stringify(given.map((e) => [e, e.message, e.stack]))).not.toContain(SECRET);
    };

    it.each(REFUSALS)('%s: the run fails with its error and the text reaches nobody; repaired, the same run answers without a model call', async (_what, kind, error) => {
      const { st, processors } = gate(kind);
      const r = await endingRig(make, door, { script: () => ({ say: RAW }), processors });
      const failed = async () => {
        expect(await readRunOutcome(r.journal, 'x')).toMatchObject({ status: 'failed', errorName: error.name, error: error.message });
        expect(await r.thread()).toEqual(['user:question']);
        expect(await readRunOutputOf(r.journal, 'x')).toBeUndefined();
        if (door.startsWith('gnl')) expect(await caught((await r.gnl.follow('x')).text)).toMatchObject(error);
      };
      await refused(r, error, kind !== 'bug');
      await failed();
      expect(r.told).toEqual(door === 'streamDurable' ? [['onError', expect.objectContaining(error)]] : []);
      const ran = st.ran;

      await refused(r, error, kind !== 'bug');
      await failed();
      expect(st.ran).toBeGreaterThan(ran);

      st.repaired = true;
      expect(await r.text()).toBe(CLEAN);
      expect(r.prompts).toHaveLength(1);
      expect(await readRunOutcome(r.journal, 'x')).toMatchObject({ status: 'completed' });
      expect(await r.thread()).toEqual(['user:question', `assistant:${CLEAN}`]);
      expect(await r.text()).toBe(CLEAN);
      expect(await r.thread()).toEqual(['user:question', `assistant:${CLEAN}`]);
    });

    it('asks for the answer again: runDurable asks the model once more; elsewhere the run fails with the request', async () => {
      const again = { name: 'gate', processOutput: (o: any) => { if (o.text === RAW) throw new ProcessorRetry('leave the address out', 'gate'); return o; } };
      let asked = 0;
      const r = await endingRig(make, door, { script: () => ({ say: asked++ === 0 ? RAW : 'write to her today' }), processors: [again] });
      if (door === 'runDurable') {
        expect(await r.text()).toBe('write to her today');
        expect(asked).toBe(2);
        expect(await readRunOutcome(r.journal, 'x')).toMatchObject({ status: 'completed' });
        expect(await r.thread()).toEqual(['user:question', 'assistant:write to her today']);
        return;
      }
      await refused(r, { name: 'ProcessorRetry' }, false);
      expect(asked).toBe(1);
      expect(await readRunOutcome(r.journal, 'x')).toMatchObject({ status: 'failed', errorName: 'ProcessorRetry' });
      expect(await r.thread()).toEqual(['user:question']);
    });
  });

  it.each(['gnl.run', 'gnl.stream'] as const)('in a sub-agent (%s): its parent\'s model is told that it failed and never what it said', async (door: OwnDoor) => {
    const { processors } = gate('tripwire');
    const seen: any[] = [];
    const gnl = createGnl({ storage: await make(), agents: {
      sub: { model: scriptedModel(() => ({ say: RAW })), processors },
      top: { agents: ['sub'], model: delegating(seen) },
    } } as never) as any;
    expect(await (await gnl[door === 'gnl.run' ? 'run' : 'stream']('top', { runId: 'r', prompt: 'p' })).text).toBe('PARENT');
    expect(JSON.stringify(seen.at(-1))).toContain('ProcessorTripwire: blocked');
    expect(JSON.stringify(seen)).not.toContain(SECRET);
  });

  it('in a network\'s member: the network fails with the processor\'s error', async () => {
    const { processors } = gate('tripwire');
    const seen: any[] = [];
    const gnl = createGnl({ storage: await make(), agents: { sub: { model: scriptedModel(() => ({ say: RAW })), processors } }, networks: { n: { agents: ['sub'], router: scriptedModel(() => ({ say: JSON.stringify({ action: 'route', agent: 'sub', task: 'go' }) }), seen) } } } as never) as any;
    const e = await caught(gnl.runNetwork('n', { runId: 'n1', task: 'p' }));
    expect(e).toBeInstanceOf(ProcessorTripwire);
    expect(JSON.stringify([e, e.message, seen])).not.toContain(SECRET);
  });
});

/** A parent that hands its task to `sub` once and then answers. */
function delegating(seen: any[]): any {
  const model = scriptedModel((results) => (results === 0 ? {} : { say: 'PARENT' }), seen);
  const call = { type: 'tool-call', toolCallId: 'call_p', toolName: 'agent_sub', input: JSON.stringify({ task: 'go' }) };
  const first = (o: any) => (o.prompt as any[]).every((m) => m.role !== 'tool');
  const { doGenerate, doStream } = model;
  const reason = { unified: 'tool-calls', raw: 'tool-calls' };
  model.doGenerate = async (o: any) => { const r = await doGenerate(o); return first(o) ? { ...r, content: [call], finishReason: reason } : r; };
  model.doStream = async (o: any) => {
    const r = await doStream(o);
    if (!first(o)) return r;
    return { stream: r.stream.pipeThrough(new TransformStream<any, any>({ transform(p, c) { if (p.type === 'finish') { c.enqueue(call); c.enqueue({ ...p, finishReason: reason }); } else if (p.type === 'stream-start') c.enqueue(p); } })) };
  };
  return model;
}
