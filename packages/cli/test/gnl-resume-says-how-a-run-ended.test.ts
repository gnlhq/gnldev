// `gnl resume` and the end of the run it continued.
//
// A run ITS STEP BOUND stopped has no answer: the command fails with the limit's error, and calls nothing while the agent's
// `maxSteps` in the config is what it was. Raised there, the run goes on from its recorded steps, held to the new bound from then
// on. AN ANSWER CUT at the model's output limit is printed with a line that says so, and `--json` carries `finishReason`.
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import * as Durable from '@gnldev/durable';
import { createGnl, InMemoryStorage, readRunOutcome, toJournal } from '@gnldev/durable';
import { lookTool, scriptedModel, type Turn } from '../../durable/test/scripted-model.js';

const holder = vi.hoisted(() => ({ config: undefined as any }));
vi.mock('../src/config.js', async (orig) => ({ ...(await orig<typeof import('../src/config.js')>()), loadConfig: async () => holder.config }));
vi.mock('../src/runtime.js', async (orig) => ({ ...(await orig<typeof import('../src/runtime.js')>()), loadDurable: async () => Durable, projectDirOf: () => '.' }));
import { resumeCommand } from '../src/commands/resume.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); vi.spyOn(console, 'warn').mockImplementation(() => {}); });

/** A project whose agent `a` follows `script`; `withBound` is its config with that `maxSteps` (`undefined`: none named). */
function project(script: (results: number) => Turn) {
  const storage = new InMemoryStorage(); const prompts: any[] = []; const bodies: number[] = [];
  const model = scriptedModel(script, prompts);
  const withBound = (maxSteps?: number) => ({ storage, agents: { a: { model, tools: lookTool((n) => { bodies.push(n); }), ...(maxSteps !== undefined ? { maxSteps } : {}) } } }) as any;
  return { journal: toJournal(storage.runs) as any, prompts, bodies, withBound, start: (config: any) => createGnl(config).run('a', { runId: 'r', prompt: 'p' } as never) };
}
/** The command itself, with this config as the project's: what it printed, and what it failed with. */
async function command(config: any, ...argv: string[]): Promise<{ out: string; err?: any }> {
  holder.config = config;
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
  const err = await resumeCommand.run({ argv: ['r', '--agent', 'a', ...argv] } as never).then(() => undefined, (e: Error) => e);
  return { out: lines.join('\n'), err };
}
const atBound = (limit: number) => ({ name: 'RunLimitExceededError', detail: { kind: 'maxSteps', value: limit, limit } });

describe('gnl resume, a run its step bound stopped', () => {
  const stopped = async () => {
    const p = project((results) => (results < 4 ? { call: true } : { say: 'THE ANSWER' }));
    await expect(p.start(p.withBound(2))).rejects.toMatchObject(atBound(2));
    return p;
  };

  it.each([['the same bound', 2], ['no bound of its own', undefined]] as const)('the config names %s: the same error, nothing printed as an answer, no model call and no tool run', async (_what, maxSteps) => {
    const p = await stopped();
    const { out, err } = await command(p.withBound(maxSteps));
    expect(err).toMatchObject(atBound(2));
    expect(out).toBe('');
    expect([p.prompts.length, p.bodies.length]).toEqual([2, 2]);
    expect(await readRunOutcome(p.journal, 'r')).toMatchObject({ status: 'failed' });
  });

  it('maxSteps raised in the config: it continues after its finished steps, and is held to the new bound', async () => {
    const p = await stopped();
    expect((await command(p.withBound(3))).err).toMatchObject(atBound(3));
    expect([p.prompts.length, p.bodies.length]).toEqual([3, 3]);
    expect((await command(p.withBound())).err).toMatchObject(atBound(3)); // the raised bound is the run's own now
    expect(p.prompts).toHaveLength(3);
    const { out, err } = await command(p.withBound(9), '--json');
    expect(err).toBeUndefined();
    expect(JSON.parse(out)).toMatchObject({ runId: 'r', status: 'completed', text: 'THE ANSWER', finishReason: 'stop' });
    expect([p.prompts.length, p.bodies.length]).toEqual([5, 4]);
    expect(await readRunOutcome(p.journal, 'r')).toMatchObject({ status: 'completed' });
  });
});

describe("gnl resume, an answer cut at the model's output limit", () => {
  const ended = async (end: 'length' | 'stop') => {
    const p = project(() => ({ say: 'HALF an ans', end }));
    await p.start(p.withBound());
    return p.withBound();
  };

  it('is printed with a line that says it was cut, and --json carries the finish reason', async () => {
    const config = await ended('length');
    const { out, err } = await command(config);
    expect(err).toBeUndefined();
    expect(out).toContain('HALF an ans');
    expect(out).toMatch(/cut at the model's output limit/);
    expect(JSON.parse((await command(config, '--json')).out)).toMatchObject({ status: 'completed', text: 'HALF an ans', finishReason: 'length' });
  });

  it('an answer the model ended by itself gets no such line', async () => {
    const { out } = await command(await ended('stop'));
    expect(out).toContain('HALF an ans');
    expect(out).not.toMatch(/output limit/);
  });
});
