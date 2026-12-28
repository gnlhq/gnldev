// `gnl rm` and `gnl sweep` do not delete a run whose fate is not known without the operator's word. `gnl rm` says so in its
// question (each such run, its state, its last activity, its effects nobody has told), `--yes` alone does not skip that
// question, and without a terminal it is refused unless `--include-unfinished` is given too. `gnl sweep` keeps such a run
// and prints its id. The commands run whole; only the config file, the terminal and the person at it are the test's.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as Durable from '../../durable/src/index.js';
import type { Storage } from '../../durable/src/index.js';
import { STORES } from '../../durable/test/cancel-test-stores.js';
import { everything } from '../../durable/test/flagged-run.js';
import { KINDS, endedOverCalls, unfinishedRig } from '../../durable/test/unfinished-runs.js';
import { rmCommand } from '../src/commands/rm.js';
import { sweepCommand } from '../src/commands/sweep.js';

const at = vi.hoisted(() => ({ config: undefined as unknown, asked: [] as string[], answer: 'n' }));
vi.mock('../src/config.js', async (load) => ({ ...(await load<object>()), loadConfig: async () => at.config }));
vi.mock('../src/runtime.js', async (load) => ({ ...(await load<object>()), loadDurable: async () => await import('../../durable/src/index.js') }));
vi.mock('node:readline/promises', () => ({ createInterface: () => ({ question: async (q: string) => { at.asked.push(q); return at.answer; }, close: () => undefined }) }));

const tty = [process.stdin, process.stdout].map((s) => [s, Object.getOwnPropertyDescriptor(s, 'isTTY')] as const);
const terminal = (is: boolean) => { for (const [s] of tty) Object.defineProperty(s, 'isTTY', { value: is, configurable: true }); };
let printed: string[] = [];
beforeEach(() => {
  at.asked = []; at.answer = 'n'; printed = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { printed.push(a.join(' ').replace(/\x1b\[\d+m/g, '')); });
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const [s, d] of tty) { if (d) Object.defineProperty(s, 'isTTY', d); else delete (s as { isTTY?: boolean }).isTTY; }
});

async function rig(make: () => Promise<Storage>) {
  const r = await unfinishedRig(make);
  at.config = { storage: r.storage };
  /** What the commands say of the tree's unfinished runs. */
  const lines = async (id: string) => (await Durable.unfinishedRuns(r.journal, id)).map((u) => `Run '${u.runId}'${u.runId === id ? '' : ` under '${id}'`} has not ended: ${Durable.describeUnfinished(u)}`);
  return { ...r, lines };
}
const rm = (...argv: string[]) => rmCommand.run({ argv } as never);
const sweep = (...argv: string[]) => sweepCommand.run({ argv } as never);
const QUESTION = (id: string) => `Permanently delete run '${id}' and its children? [y/N] `;

describe.each(STORES)('gnl rm and gnl sweep, and a run that has not ended — %s', (_name, make) => {
  describe.each(KINDS.map((k) => [k.name, k] as const))('gnl rm: %s', (_kind, k) => {
    it('without a terminal, `--yes` alone is refused, naming it; `--yes --include-unfinished` deletes it, nothing asked', async () => {
      const r = await rig(make);
      await k.make(r, 'x');
      terminal(false);
      const before = await everything(r.journal);
      const said = await r.lines('x');
      expect(said).toHaveLength(k.open('x').length);
      const e = await rm('x', '--yes').then(() => undefined, (x: Error) => x);
      expect(e?.message).toBe(`refusing to delete 'x': ${said.join('. ')}. Nothing was deleted. Cancel it or answer what it waits for, or pass --include-unfinished with --yes to delete it as it is`);
      expect(await everything(r.journal)).toEqual(before);
      await rm('x', '--yes', '--include-unfinished');
      expect(at.asked).toEqual([]);
      await r.expectGone('erased', ...k.tree('x'));
    });

    it('at a terminal, `--yes` alone still asks, and the question says each run\'s state: no keeps every row, yes deletes it', async () => {
      const r = await rig(make);
      await k.make(r, 'x');
      terminal(true);
      const before = await everything(r.journal);
      const question = `${(await r.lines('x')).map((l) => `${l}.\n`).join('')}${QUESTION('x')}`;
      await rm('x', '--yes');
      expect(at.asked).toEqual([question]);
      expect(printed).toEqual(['Aborted.']);
      expect(await everything(r.journal)).toEqual(before);
      at.answer = 'y';
      await rm('x');
      expect(at.asked).toEqual([question, question]);
      await r.expectGone('erased', ...k.tree('x'));
    });
  });

  it('gnl rm: the text of the question for a run left `running`', async () => {
    const r = await rig(make);
    await r.born('x');
    await r.age('x');
    terminal(true);
    await rm('x');
    expect(at.asked).toHaveLength(1);
    expect(at.asked[0]).toMatch(/^Run 'x' has not ended: running, last activity \d{4}-\d\d-\d\dT[\d:.]+Z\.\nPermanently delete run 'x' and its children\? \[y\/N\] $/);
  });

  it('gnl rm: a child tied to the ended run only by its call is in the question, as in the refusal; yes deletes the whole', async () => {
    const r = await rig(make);
    await endedOverCalls(r, 'x', ['tc1', 'tc2']);
    terminal(true);
    const before = await everything(r.journal);
    const said = await r.lines('x');
    expect(said).toHaveLength(2);
    expect(said.join('\n')).toContain("Run 'agent:tc1' under 'x' has not ended");
    expect(said.join('\n')).toContain("Run 'agent:tc2' under 'x' has not ended");
    await rm('x', '--yes');
    expect(at.asked).toEqual([`${said.map((l) => `${l}.\n`).join('')}${QUESTION('x')}`]);
    expect(await everything(r.journal)).toEqual(before);
    at.answer = 'y';
    await rm('x');
    expect(await r.ids()).toEqual([]);
    terminal(false);
    await endedOverCalls(r, 'w', ['tc9']);
    const e = await rm('w', '--yes').then(() => undefined, (x: Error) => x);
    expect(e?.message).toContain("'agent:tc9'");
    expect(e?.message).toContain('Nothing was deleted');
  });

  it('gnl sweep: the runs it keeps because they wait are printed by id with what each waits for, an effect in doubt first; the json carries them', async () => {
    const r = await rig(make);
    await KINDS.find((k) => k.name === 'waiting for a timer')!.make(r, 'asleep');
    await KINDS.find((k) => k.name === 'waiting for an approval')!.make(r, 'ask');
    await KINDS.find((k) => k.name === 'awaiting a person\'s answer about an effect in doubt')!.make(r, 'zdoubt');
    const kept = ['Kept 3 run(s) that wait (answer, resume or cancel them, or pass --include-suspended with --include-unfinished to delete them):', '  zdoubt  (waits for an answer: did a call of it take effect?)', '  ask  (waits for an approval)', '  asleep  (waits for a timer)'];
    for (const more of [[], ['--yes']]) {
      printed = [];
      await sweep('--older-than', '30d', ...more);
      expect(printed.join('\n')).toContain(kept.join('\n'));
    }
    printed = [];
    await sweep('--older-than', '30d', '--yes', '--json');
    expect(JSON.parse(printed.join('\n'))).toMatchObject({ keptSuspended: 3, waitingRuns: [{ runId: 'zdoubt', waitsFor: ['effect'] }, { runId: 'ask', waitsFor: ['approval'] }, { runId: 'asleep', waitsFor: ['timer'] }] });
    expect(await r.ids()).toEqual(['ask', 'asleep', 'zdoubt']);
  });

  it('gnl rm: an ended run is deleted by `--yes` with nothing asked, and at a terminal the question says nothing more', async () => {
    const r = await rig(make);
    for (const id of ['x', 'y']) await r.ended(id);
    terminal(false);
    await rm('x', '--yes');
    expect(at.asked).toEqual([]);
    expect(await r.ids()).toEqual(['y']);
    terminal(true);
    await rm('y');
    expect(at.asked).toEqual([QUESTION('y')]);
    expect(await r.ids()).toEqual(['y']);
  });

  it('gnl rm: without `--yes` and without a terminal it is refused, `--include-unfinished` or not', async () => {
    const r = await rig(make);
    await r.born('x');
    terminal(false);
    for (const more of [[], ['--include-unfinished']]) await expect(rm('x', ...more)).rejects.toThrow('without confirmation');
    expect(await r.ids()).toEqual(['x']);
  });

  it('gnl sweep: the preview and the pass keep a run with no recorded ending, print its id and count what they kept; `--include-unfinished` deletes it', async () => {
    const r = await rig(make);
    await r.ended('done');
    await KINDS.find((k) => k.name === 'waiting for a timer')!.make(r, 'asleep');
    for (const id of ['left-1', 'left-2']) { await r.born(id); await r.age(id); }
    const kept = ['Kept 2 run(s) with no recorded ending (cancel or resume them, or pass --include-unfinished to delete them):', '  left-1', '  left-2'];
    const counts = /kept \(suspended\): 1 {3}kept \(no recorded ending\): 2 /;
    await sweep('--older-than', '30d');
    expect(printed.join('\n')).toContain(kept.join('\n'));
    expect(printed.at(-1)).toMatch(counts);
    expect(await r.ids()).toEqual(['asleep', 'done', 'left-1', 'left-2']);

    printed = [];
    await sweep('--older-than', '30d', '--yes');
    expect(printed.join('\n')).toContain(kept.join('\n'));
    expect(printed.at(-1)).toMatch(counts);
    expect(await r.ids()).toEqual(['asleep', 'left-1', 'left-2']);

    printed = [];
    await sweep('--older-than', '30d', '--yes', '--json');
    expect(JSON.parse(printed.join('\n'))).toMatchObject({ purged: [], keptSuspended: 1, keptUnfinished: 2, unfinishedRuns: ['left-1', 'left-2'] });

    printed = [];
    await sweep('--older-than', '30d', '--yes', '--include-unfinished');
    expect(printed.join('\n')).not.toContain('no recorded ending (cancel');
    expect(await r.ids()).toEqual(['asleep']);
  });
});
