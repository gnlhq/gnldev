// One agent run through any of its four doors, on a scripted model (scripted-model.ts): the script is asked per call with
// how many tool results the prompt holds, so "the same run again, the provider healthy" is one flag and not a new model.
// Nothing here waits: a door's answer settles once the run's ending is recorded, and that is what the tests read after.
import { BasicMemory, createGnl, runDurable, streamDurable, toJournal, type Storage } from '../src/index.js';
import { caught, readAll, OWN_DOORS, type OwnDoor } from './canceled-at-a-point.js';
import { lookTool, scriptedModel, type Turn } from './scripted-model.js';

export { caught, readAll, OWN_DOORS, scriptedModel, type OwnDoor, type Turn };
export const streams = (door: OwnDoor) => door === 'streamDurable' || door === 'gnl.stream';

/** A message's text, whatever shape it is kept in; its other parts by their type. */
export const said = (m: { role: string; content: unknown }): string =>
  `${m.role}:${typeof m.content === 'string' ? m.content : (m.content as any[]).map((p) => p.text ?? p.type).join('+')}`;

/** `maxSteps`: the run's step bound: the agent's, or named by the direct call. Without it a direct call stops by a `stopWhen` of its
 *  own, long after its script ended. `guard`: the agent's or the call's. `direct`: more of a direct call. */
export interface EndingRigOptions { script: (toolResults: number) => Turn; processors?: unknown[]; limits?: Record<string, number>; maxSteps?: number; guard?: unknown; direct?: Record<string, unknown> }

export async function endingRig(make: () => Promise<Storage>, door: OwnDoor, o: EndingRigOptions) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as any;
  const memory = new BasicMemory(storage.runs as never);
  const prompts: any[] = [];
  /** Every body of the tool, and every callback of a direct call, in order. */
  const bodies: number[] = [];
  const told: Array<[string, unknown?]> = [];
  const model = scriptedModel(o.script, prompts);
  const tools = lookTool((n) => { bodies.push(n); });
  const processors = o.processors ? { processors: o.processors } : {};
  const limits = o.limits ? { limits: o.limits } : {};
  const guard = o.guard ? { guard: o.guard } : {};
  /** The registry of the run's agent, its step bound given: the rig's own, or a later config's. */
  const registry = (maxSteps = o.maxSteps ?? 6) => createGnl({ storage, memory, agents: { a: { model, tools, ...processors, ...guard, maxSteps } } } as never) as any;
  const gnl = registry();
  const direct = (more: object) => ({
    runId: 'x', journal, memory, threadId: 't', model, tools, ...processors, ...limits, ...guard, prompt: 'question',
    ...(o.maxSteps !== undefined ? { maxSteps: o.maxSteps } : { stopWhen: ({ steps }: any) => steps.length >= 6 }),
    onFinish: () => { told.push(['onFinish']); },
    ...(door === 'streamDurable' ? { onError: (e: { error: unknown }) => { told.push(['onError', e.error]); } } : {}),
    ...o.direct, ...more,
  }) as never;
  /** The door called once: its result, a stream's before anything of it is read. */
  const open = async (more: object = {}, by = gnl): Promise<any> => (door === 'runDurable' ? runDurable(direct(more)) : door === 'streamDurable' ? streamDurable(direct(more)) : by[door === 'gnl.run' ? 'run' : 'stream']('a', { runId: 'x', prompt: 'question', threadId: 't', resourceId: 'u', ...limits, ...more }));
  /** The door called once, to its text. */
  const text = async (more: object = {}, by = gnl): Promise<string> => (await open(more, by)).text;
  const thread = async () => (await memory.getMessages('t') as any[]).map(said);
  return { storage, journal, memory, model, tools, gnl, registry, prompts, bodies, told, open, text, thread };
}

/** How a stream told an error: its error parts and what it threw, and whether anything came after. */
export function toldBy(got: { parts: any[]; threw?: any }): unknown[] {
  return [...got.parts.filter((p) => p.type === 'error').map((p) => p.error), ...(got.threw !== undefined ? [got.threw] : [])];
}
