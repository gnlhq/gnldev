// Ruling X7 (K-1 round 6, finding D7) at `gnl resume`: an OUTCOME question ("did this call's effect happen?") is not
// reported as "awaiting approval". Today the command prints `awaiting approval: <tool>[<id>], ...` for EVERY entry of
// the run's `interrupts` (packages/cli/src/commands/resume.ts), so an operator reads it as "pass --approve <id>"; an
// approval does not answer an outcome question (the answer is declareInDoubtDone / declareInDoubtNotDone in
// `gnl pending`) and `--approve <id>` for it runs nothing.
//
// Measured (`.impl/t6-x7-measure.log`, X7C2 lines; the sub-agent is registered as a tool of the parent, the one way
// `gnl resume` can continue a run that delegated — `config.agents[x].agents` is not read by `resolveAgentForResume`):
// `resumeRunCore` returns `status: 'suspended'` with the outcome entry in `interrupts`; the command prints "awaiting
// approval: pay[...]"; `--approve <that id>`: effect stays 1, same entry again, pendingWork unchanged. The direct
// call (the run's own tool in doubt) makes `resumeRunCore` throw OutcomeUnknownError (green).
//
// In-process (the command's `run` with only its two I/O edges — `loadConfig`, `loadDurable` — replaced by the
// scripted project; the engine, the journal and the tools are real, InMemoryStorage): the claim is about the printed
// text and the effect count, not about a process boundary.
//
// PROPOSED SURFACE (smallest truthful value; the command's own vocabulary is the `status` of `ResumeResultView`
// — `'completed' | 'suspended'`, unchanged: the run is still waiting — and the lines it prints): the command prints
// "awaiting approval: <approval entries>" only for entries that ask an approval, and for each outcome entry a line
// "awaiting an answer (did it happen?): <tool>[<id>] — gnl pending". `--json` is unchanged (entries already carry
// `outcome`). The tests pin the negative (no "awaiting approval" naming an outcome entry) and `/gnl pending/`.
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import * as Durable from '@gnldev/durable';
import { runDurable, createAgentTool, pendingWork, declareInDoubtDone } from '@gnldev/durable';
import { outcomeWorld, isOutcomeEntry, type WorldKind } from '../../durable/test/fixtures/an-outcome-question-world.js';

const holder = vi.hoisted(() => ({ config: undefined as any }));
vi.mock('../src/config.js', async (orig) => ({ ...(await orig<typeof import('../src/config.js')>()), loadConfig: async () => holder.config }));
vi.mock('../src/runtime.js', async (orig) => ({ ...(await orig<typeof import('../src/runtime.js')>()), loadDurable: async () => Durable, projectDirOf: () => '.' }));
import { resumeCommand, resumeRunCore } from '../src/commands/resume.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); vi.spyOn(console, 'warn').mockImplementation(() => {}); });

/** The run is born through `runDurable` with the sub-agent as a tool of the parent, and `gnl resume` continues it with the same. */
async function started(kind: WorldKind) {
  const w = outcomeWorld(kind);
  const ward = w.config.agents.ward;
  const tools = kind === 'direct' ? ward.tools : { ...(ward.tools ?? {}), agent_medic: createAgentTool({ journal: w.journal, model: w.medic.model, tools: w.medic.tools } as any) };
  const born = await runDurable({ runId: 'r1', journal: w.journal, model: ward.model, tools, prompt: 'go' } as any).then(() => undefined, (e: any) => e);
  holder.config = { journal: w.journal, agents: { ward: { model: ward.model, tools, maxSteps: 6 } } };
  return { w, born };
}
async function command(...argv: string[]): Promise<{ out: string; err?: Error }> {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
  const err = await resumeCommand.run({ argv: ['r1', '--agent', 'ward', ...argv] }).then(() => undefined, (e: Error) => e);
  return { out: lines.join('\n'), err };
}
const outcomeIds = async (w: ReturnType<typeof outcomeWorld>) => (await resumeRunCore(holder.config, Durable, 'r1', 'ward')).interrupts.filter(isOutcomeEntry).map((i) => i.toolCallId);

describe('gnl resume: an outcome question is not reported as awaiting approval', () => {
  it('a sub-agent\'s outcome question: no "awaiting approval", a pointer to where it is answered', async () => {
    const { w } = await started('outcome');
    expect(w.effects.pay, 'setup: the body ran once and threw').toBe(1);
    const { out, err } = await command();
    expect(err, 'setup: the command did not fail').toBeUndefined();
    expect(out, `the command says: ${out}`).not.toMatch(/awaiting approval/i);
    expect(out).toMatch(/gnl pending/);
  });

  it('SIBLING (green today): `--approve <that id>` runs nothing — effect stays 1, the question stays listed, the entry is still an outcome entry', async () => {
    const { w } = await started('outcome');
    const ids = await outcomeIds(w);
    expect(ids, 'setup: one outcome entry').toHaveLength(1);
    const { err } = await command('--approve', ids[0]!);
    expect(err).toBeUndefined();
    expect(w.effects.pay, 'the effect count is unchanged').toBe(1);
    expect((await pendingWork(w.journal)).inDoubt).toHaveLength(1);
    expect(await outcomeIds(w), 'the same question is still the entry').toEqual(ids);
  });

  it('`--json` (green today) hands the entry over as an outcome entry: `outcome` and no `needs`', async () => {
    await started('outcome');
    const { out } = await command('--json');
    const view = JSON.parse(out);
    expect(view.interrupts).toHaveLength(1);
    expect(isOutcomeEntry(view.interrupts[0])).toBe(true);
  });

  it('CONTROL (green): an ordinary confirm question is still "awaiting approval" and `--approve` runs the tool once', async () => {
    const { w } = await started('confirm');
    const first = await command();
    expect(first.out).toMatch(/awaiting approval: pay\[/);
    const id = (await resumeRunCore(holder.config, Durable, 'r1', 'ward')).interrupts[0]!.toolCallId;
    await command('--approve', id);
    expect(w.effects.pay).toBe(1);
  });

  it('BOTH open: "awaiting approval" names `ship` and does not name `pay`', async () => {
    const { w } = await started('mixed');
    expect(w.effects, 'setup: pay threw once, ship has not run').toEqual({ pay: 1, ship: 0 });
    const { out } = await command();
    expect(out).toMatch(/awaiting approval:[^\n]*\bship\[/);
    expect(out, `pay is an outcome question, not an approval: ${out}`).not.toMatch(/awaiting approval:[^\n]*\bpay\[/);
  });

  it('BOTH open, sibling (green today): `--approve <ship>` runs it once and never runs `pay` again', async () => {
    const { w } = await started('mixed');
    const ship = (await resumeRunCore(holder.config, Durable, 'r1', 'ward')).interrupts.find((i) => i.needs === 'confirm')!;
    await command('--approve', ship.toolCallId);
    expect(w.effects).toEqual({ pay: 1, ship: 1 });
  });

  it('BOTH open, then `ship` approved: what is left is reported as an outcome question, not as awaiting approval', async () => {
    const { w } = await started('mixed');
    const ship = (await resumeRunCore(holder.config, Durable, 'r1', 'ward')).interrupts.find((i) => i.needs === 'confirm')!;
    const { out } = await command('--approve', ship.toolCallId);
    expect(w.effects).toEqual({ pay: 1, ship: 1 });
    expect(out, `the command says: ${out}`).not.toMatch(/awaiting approval/i);
    expect(out).toMatch(/gnl pending/);
  });

  it('after the outcome is answered "it ran", the waiting approval is still an approval and finishes the run', async () => {
    const { w } = await started('mixed');
    const pw = await pendingWork(w.journal);
    await declareInDoubtDone(w.journal, pw.inDoubt[0]!, { by: 'ops' });
    const ship = (await resumeRunCore(holder.config, Durable, 'r1', 'ward')).interrupts.find((i) => i.needs === 'confirm')!;
    const { out } = await command('--approve', ship.toolCallId);
    expect(out).toMatch(/completed/);
    expect(w.effects, 'pay answered "it ran" and never ran again; ship ran once').toEqual({ pay: 1, ship: 1 });
  });

  it('DIRECT (green today): the run\'s own call in doubt makes the command fail with OutcomeUnknownError; no approve line; effect stays 1', async () => {
    const { w, born } = await started('direct');
    expect(born?.name, 'setup: the run refused').toBe('OutcomeUnknownError');
    const { out, err } = await command();
    expect(err?.name).toBe('OutcomeUnknownError');
    expect(out).not.toMatch(/awaiting approval/i);
    expect(w.effects.pay).toBe(1);
  });
});
