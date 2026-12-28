// A chat rebuilt after a page reload shows what the run RETURNED. `readUIMessages` read the model's own text from the run's
// steps, so what a redactor had taken out came back with the reload, and so did an answer a processor had refused or a
// canceled run never gave. What is not the run's answer stays as its record has it: the steps before the last, the tool
// parts, the reasoning, and all of a run that has not ended (no output processor has run on it yet).
//
// ORDER, NOT TIMING: a run "still works" while its second model call waits on a latch.
import { describe, it, expect } from 'vitest';
import { cancelAgentRun, createGnl, ProcessorTripwire, readRunOutcome, toJournal, user, withOrg, type Storage } from '@gnldev/durable';
import { readUIMessages, toUIMessages } from '../src/index.js';
import { STORES } from '../../durable/test/cancel-test-stores-dist.js';
import { lookTool, scriptedModel, type Turn } from '../../durable/test/scripted-model.js';

const SECRET = 'jane@example.com';
const RAW = `write to ${SECRET} today`;
const CLEAN = 'write to [removed] today';
const returns = (text: string) => ({ name: 'p', processOutput: (o: any) => ({ ...o, text, messages: text ? [{ role: 'assistant', content: text }] : [] }) });
const refuses = { name: 'p', processOutput: () => { throw new ProcessorTripwire('blocked', 'p'); } };
const oneStep = (): Turn => ({ say: RAW });
const twoSteps = (last: Turn) => (results: number): Turn => (results === 0 ? { say: 'looking', call: true } : last);

async function rig(make: () => Promise<Storage>, script: (results: number) => Turn, processors: unknown[] = [], agent: object = {}) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as any;
  const gnl = createGnl({ storage, memory: false, agents: { a: { model: scriptedModel(script), tools: lookTool(), processors, maxSteps: 6, ...agent } } } as never) as any;
  const run = (o: object = {}) => gnl.run('a', { runId: 'x', prompt: 'question', ...o }).then((r: { text: string }) => r.text, (e: Error) => e);
  return { journal, gnl, run };
}
/** Each message as its role and its parts: a text's own words, a tool part by its type. */
const shown = (ui: any[]) => ui.map((m) => [m.role, ...m.parts.filter((p: any) => p.type !== 'step-start').map((p: any) => (p.type === 'text' ? p.text : p.type))]);
const words = (ui: any[]) => ui.filter((m) => m.role === 'assistant').flatMap((m) => m.parts).filter((p: any) => p.type === 'text').map((p: any) => p.text).join('');

describe.each(STORES)('readUIMessages — %s', (_store, make) => {
  it('a processor changed the answer: the last step shows what it returned, the step before it is as it was', async () => {
    const r = await rig(make, twoSteps({ say: RAW }), [returns(CLEAN)]);
    expect(await r.run()).toBe(CLEAN);
    const ui = await readUIMessages(r.journal, 'x');
    expect(words(ui)).toBe(`looking${CLEAN}`);
    expect(JSON.stringify(ui)).not.toContain(SECRET);
    expect(shown(ui).flat()).toContain('tool-look');
    expect(ui[0]!.role).toBe('user');
  });

  it('no processor changed it: the model\'s own answer', async () => {
    const r = await rig(make, oneStep);
    expect(await r.run()).toBe(RAW);
    expect(shown(await readUIMessages(r.journal, 'x'))).toEqual([['user', 'question'], ['assistant', RAW]]);
  });

  it('a processor returned no text: none is shown', async () => {
    const r = await rig(make, oneStep, [returns('')]);
    expect(await r.run()).toBe('');
    expect(words(await readUIMessages(r.journal, 'x'))).toBe('');
  });

  it('a processor refused it: none is shown; repaired, what it then returned', async () => {
    const processors = [{ ...refuses }] as any[];
    const r = await rig(make, twoSteps({ say: RAW }), processors);
    expect(await r.run()).toBeInstanceOf(ProcessorTripwire);
    const ui = await readUIMessages(r.journal, 'x');
    expect(words(ui)).toBe('looking');
    expect(JSON.stringify(ui)).not.toContain(SECRET);
    processors[0].processOutput = returns(CLEAN).processOutput;
    expect(await r.run()).toBe(CLEAN);
    expect(words(await readUIMessages(r.journal, 'x'))).toBe(`looking${CLEAN}`);
  });

  it('the run failed after a step: that step stays, and nothing is shown for an answer it never had', async () => {
    for (const last of [{ fails: new Error('declined') }, { say: RAW, end: 'error' }, { say: RAW, end: 'cut' }] as Turn[]) {
      const r = await rig(make, twoSteps(last));
      expect(await r.run()).toBeInstanceOf(Error);
      expect((await readRunOutcome(r.journal, 'x'))?.status).toBe('failed');
      const ui = await readUIMessages(r.journal, 'x');
      expect(words(ui)).toBe('looking');
      expect(shown(ui).flat()).toContain('tool-look');
      expect(JSON.stringify(ui)).not.toContain(SECRET);
    }
  });

  it('it was canceled once its answer was written: the answer, which its caller was never given, is not shown', async () => {
    // Canceled from the per-step hook: the model's last call is recorded by then, the run's ending is not.
    let steps = 0;
    const cancel = { name: 'p', processOutputStep: async () => { if (++steps === 2) await cancelAgentRun(r.journal, 'x', { reason: 'stop' }); } };
    const r: Awaited<ReturnType<typeof rig>> = await rig(make, twoSteps({ say: RAW }), [cancel]);
    expect(await r.run()).toMatchObject({ name: 'RunCanceledError' });
    expect((await r.journal.readRun('x')).filter((e: { kind: string }) => e.kind === 'model')).toHaveLength(2); // the record has it
    const ui = await readUIMessages(r.journal, 'x');
    expect(words(ui)).toBe('looking');
    expect(JSON.stringify(ui)).not.toContain(SECRET);
  });

  it('the run still works: what is recorded so far, in the model\'s words; once it has ended, what it returned', async () => {
    let asked!: () => void; let answer!: () => void;
    const waiting = new Promise<void>((res) => { asked = res; });
    const endsAfter = new Promise<void>((res) => { answer = res; });
    const r = await rig(make, (results) => { if (results === 0) return { say: RAW, call: true }; asked(); return { say: RAW, endsAfter }; }, [returns(CLEAN)]);
    const done = r.run();
    await waiting;
    const ui = await readUIMessages(r.journal, 'x');
    expect(words(ui)).toBe(RAW);
    expect(shown(ui).flat()).toContain('tool-look');
    answer();
    expect(await done).toBe(CLEAN);
    expect(words(await readUIMessages(r.journal, 'x'))).toBe(RAW + CLEAN);
  });

  it('the run waits for a person: its question is shown, with what the model said before it', async () => {
    const r = await rig(make, twoSteps({ say: RAW }), [returns(CLEAN)], { guard: () => ({ action: 'require-approval', reason: 'a person decides' }) });
    await r.run();
    const ui = await readUIMessages(r.journal, 'x');
    expect(words(ui)).toBe('looking');
    expect(shown(ui).flat()).toContain('tool-look');
  });

  it('an organization\'s run: its own answer, read through its own view', async () => {
    const r = await rig(make, oneStep, [returns(CLEAN)]);
    expect(await r.run({ caller: user('jo', 'acme') })).toBe(CLEAN);
    expect(await r.run()).toBe(CLEAN); // the same id outside any organization is another run
    const ui = await readUIMessages(withOrg(r.journal, 'acme') as never, 'x');
    expect(shown(ui)).toEqual([['user', 'question'], ['assistant', CLEAN]]);
  });
});

describe('toUIMessages with `returnedText`', () => {
  const step = (seq: number, content: unknown[]) => ({ seq, kind: 'model', key: `x:model:${seq}`, value: { content, finishReason: 'stop', usage: {} } });
  const text = (t: string) => ({ type: 'text', text: t });
  const call = { type: 'tool-call', toolCallId: 'c1', toolName: 'look', input: '{"n":1}' };
  const show = (content: unknown[], opts: object) => toUIMessages([step(0, content)] as never, { runId: 'x', ...opts } as never).flatMap((m: any) => m.parts).filter((p: any) => p.type !== 'step-start').map((p: any) => p.text ?? p.type);

  it.each([
    ['in the place of the model\'s text, after its reasoning', [{ type: 'reasoning', text: 'hm' }, text(RAW)], CLEAN, ['hm', CLEAN]],
    ['once, for a text the model gave in two parts', [text('write to '), text(SECRET)], CLEAN, [CLEAN]],
    ['after the reasoning, when the model gave no text', [{ type: 'reasoning', text: 'hm' }], CLEAN, ['hm', CLEAN]],
    ['null: no text, and the reasoning stays', [{ type: 'reasoning', text: 'hm' }, text(RAW)], null, ['hm']],
  ] as const)('%s', (_what, content, returnedText, want) => {
    expect(show([...content], { returnedText }).filter((t: string) => t !== '')).toEqual(want);
  });

  it('left out: the model\'s own text', () => {
    expect(show([text(RAW)], {})).toEqual([RAW]);
  });

  it('is the last step\'s: an earlier step keeps its own text and its call', () => {
    const ui = toUIMessages([step(0, [text('looking'), call]), step(1, [text(RAW)])] as never, { runId: 'x', returnedText: CLEAN } as never);
    expect(words(ui)).toBe(`looking${CLEAN}`);
    expect(shown(ui).flat()).toContain('tool-look');
  });
});
