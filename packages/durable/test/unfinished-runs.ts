// Runs whose fate is not known, one of each kind, as a test needs them: born and moved through the store's own operations,
// what an older version or a dead worker leaves (no outcome, an attempt concluded dead) and old times written straight to
// the row, the same on every store. Every run belongs to the person `ann`. Shared by the sweep's and the purge's tests.
import { expect } from 'vitest';
import { workflow, sleep, waitFor, type Step } from '@gnldev/workflow';
import { createGnl, toJournal, failRunOnStore, completeRunOnStore, type Storage } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import type { Store } from '../src/store/port.js';
import type { RunStatus } from '../src/index.js';
import { everything } from './flagged-run.js';
import { setRunState, tombOf } from './store/cancel/fixture.js';
import { setAgo } from './store/queue/fixture.js';
import { claimed, facts, markConcludedDead } from './store/tool-calls/fixture.js';
import { seedModelStep } from './store-seed.js';

export const DAY = 86_400_000;
export const OLD = 40 * DAY;
export const HORIZON = { olderThanMs: 30 * DAY };

export async function unfinishedRig(make: () => Promise<Storage>) {
  const storage = await make();
  const journal = toJournal(storage.runs as never) as any;
  const scope = await scopeOf(journal, 'unfinished-runs');
  const store = scope.store as unknown as Store;
  const org = (scope.at as { orgId?: string }).orgId ?? '';
  /** A run just started (its attempt); under `parent`, delegated by it unless `startedBy` says otherwise. */
  const born = async (id: string, o: { parent?: string; root?: string; startedBy?: string } = {}): Promise<number> => (await store.admission.admit({
    orgId: org, runId: id, caller: { kind: 'user', id: 'ann' }, kind: 'agent', entityName: 'b', startedBy: o.parent ? o.startedBy ?? 'sub_agent' : 'direct',
    ...(o.parent ? { parentRunId: o.parent, ...(o.startedBy === 'task' ? {} : { requestRootId: o.root ?? o.parent, familyRootId: o.root ?? o.parent }) } : {}),
  } as never)).attemptEpoch;
  /** Every time of the run `ms` ago; an ending's only when it has one. */
  const age = async (id: string, ms = OLD, ended = false) => { for (const c of ['last_activity_at', 'created_at', 'admitted_at', ...(ended ? ['ended_at'] : [])]) await setAgo(store, 'runs', { org_id: org, run_id: id }, c, ms); };
  /** A run that failed `ms` ago. */
  const ended = async (id: string, o: { parent?: string; root?: string; startedBy?: string } = {}, ms = OLD) => {
    expect(await failRunOnStore(journal, id, await born(id, o), new Error('declined'))).toBe('failed');
    await age(id, ms, true);
  };
  const ids = async () => (await everything(journal)).filter((l) => l.startsWith('runs|')).map((l) => l.slice(5).split(' ¦ ').find((x) => x.startsWith('run_id='))!.slice(7)).sort();
  /** Every row that names a run of `id`'s tree (`id`, `id.…`) in any column. */
  const rowsOfTree = async (id: string) => (await everything(journal)).filter((l) => l.slice(l.indexOf('|') + 1).split(' ¦ ').some((c) => c.endsWith(`=${id}`) || c.includes(`=${id}.`)));
  /** The trees are gone whole: no row names a run of them, and each run's tombstone is `tomb`. */
  const expectGone = async (tomb: 'swept' | 'erased', ...runs: string[]) => {
    for (const id of runs) {
      expect(await rowsOfTree(id), id).toEqual([]);
      expect(await tombOf(store, org, id), id).toBe(tomb);
    }
  };
  return { storage, journal, store, org, born, age, ended, ids, rowsOfTree, expectGone };
}
export type UnfinishedRig = Awaited<ReturnType<typeof unfinishedRig>>;

type Keeps = { keepUnfinished?: false; keepSuspended?: false };
export interface UnfinishedKind {
  readonly name: string;
  /** Makes the tree under the id `x`, every run of it old. */
  make(r: UnfinishedRig, x: string): Promise<unknown>;
  /** The tree's runs, children first. */
  tree(x: string): string[];
  /** Its unfinished runs: what a purge names. */
  open(x: string): Array<{ runId: string; state: RunStatus | 'unrecorded'; unknownEffects: number }>;
  /** How a sweep reports it. */
  readonly reported: 'unfinished' | 'suspended';
  /** The word of the caller that lets a sweep delete it. */
  readonly word: Keeps;
  /** Words that are not enough. */
  readonly notEnough: readonly Keeps[];
}

const NO_ENDING = { reported: 'unfinished', word: { keepUnfinished: false }, notEnough: [{ keepSuspended: false }] } as const;
const WAITS = { reported: 'suspended', word: { keepSuspended: false }, notEnough: [{ keepUnfinished: false }] } as const;
const self = (state: RunStatus | 'unrecorded', unknownEffects = 0) => (x: string) => [{ runId: x, state, unknownEffects }];
/** A workflow run that waits in its one step, run by the engine. */
const waitsIn = (stepOf: () => Step) => async (r: UnfinishedRig, x: string) => {
  const gnl = createGnl({ storage: r.storage, workflows: { w: workflow().then(stepOf()) } } as never) as any;
  expect(await gnl.runWorkflow('w', {}, { runId: x, resourceId: 'ann' })).toMatchObject({ suspended: true });
  await r.age(x);
};
/** The call's worker died in it, and a person has yet to say whether it took effect (`pendingWork`'s `inDoubt`). */
const inDoubt = async (r: UnfinishedRig, x: string) => {
  await claimed(r.store, r.org, x, await r.born(x), facts(x, 't1'));
  await markConcludedDead(r.store, r.org, facts(x, 't1').callId);
  await r.age(x);
};
const asks = async (r: UnfinishedRig, id: string, attemptEpoch: number) => {
  const a = await r.store.toolCalls.askPerson({ orgId: r.org, runId: id, attemptEpoch, call: facts(id, 'q1'), pass: 'before-claim', kind: 'confirm', needs: 'confirm', questionId: 'q1', prompt: { ok: '?' }, sentinel: { __gnl_suspend: { toolCallId: 'q1' } }, denialReason: 'no' } as never);
  expect(a.outcome).toBe('asked');
  await r.age(id);
};
const idle = async (r: UnfinishedRig, id: string, o?: Parameters<UnfinishedRig['born']>[1]) => { await r.born(id, o); await r.age(id); };

export const KINDS: readonly UnfinishedKind[] = [
  { name: 'running, idle past the horizon', make: (r, x) => idle(r, x), tree: (x) => [x], open: self('running'), ...NO_ENDING },
  { name: 'started, no outcome recorded', make: async (r, x) => { await r.born(x); await setRunState(r.store, r.org, x, { outcome: null }); await r.age(x); }, tree: (x) => [x], open: self('unrecorded'), ...NO_ENDING },
  { name: 'waiting for an approval', make: async (r, x) => asks(r, x, await r.born(x)), tree: (x) => [x], open: self('suspended'), ...WAITS },
  { name: 'waiting for a timer', make: waitsIn(() => sleep('nap', Date.now() + 365 * DAY)), tree: (x) => [x], open: self('suspended'), ...WAITS },
  { name: 'waiting for an event', make: waitsIn(() => waitFor('paid', () => undefined)), tree: (x) => [x], open: self('suspended'), ...WAITS },
  // Both hold: it has no recorded ending, and it waits on a person's answer.
  { name: 'awaiting a person\'s answer about an effect in doubt', make: inDoubt, tree: (x) => [x], open: self('running', 1), reported: 'suspended', word: { keepSuspended: false, keepUnfinished: false }, notEnough: [{ keepSuspended: false }, { keepUnfinished: false }] },
  { name: 'an ended parent over a running child', make: async (r, x) => { await r.ended(x); await idle(r, `${x}.c`, { parent: x }); }, tree: (x) => [`${x}.c`, x], open: (x) => self('running')(`${x}.c`), ...NO_ENDING },
  { name: 'an ended parent and child over a running grandchild', make: async (r, x) => { await r.ended(x); await r.ended(`${x}.c`, { parent: x }); await idle(r, `${x}.c.g`, { parent: `${x}.c`, root: x }); }, tree: (x) => [`${x}.c.g`, `${x}.c`, x], open: (x) => self('running')(`${x}.c.g`), ...NO_ENDING },
  // The parent ended and reads its own ending; only the child that waits is unfinished.
  { name: 'an ended parent over a child that waits', make: async (r, x) => { await r.ended(x); await asks(r, `${x}.c`, await r.born(`${x}.c`, { parent: x })); }, tree: (x) => [`${x}.c`, x], open: (x) => self('suspended')(`${x}.c`), ...WAITS },
  { name: 'a running parent over an ended child', make: async (r, x) => { await idle(r, x); await r.ended(`${x}.c`, { parent: x }); await r.age(x); }, tree: (x) => [`${x}.c`, x], open: self('running'), ...NO_ENDING },
];

/**
 * An older version's tree: `x` ended after calls `calls`, and the sub-agent each call started is a run of its own, `agent:<call>`,
 * still running, tied to `x` by the call alone (no row names `x` as its parent).
 */
export async function endedOverCalls(r: UnfinishedRig, x: string, calls: readonly string[], rowChildren: readonly string[] = []): Promise<void> {
  const attempt = await r.born(x);
  for (const c of calls) await claimed(r.store, r.org, x, attempt, facts(x, c));
  for (const c of rowChildren) await r.born(c, { parent: x });
  expect(await completeRunOnStore(r.journal, x, attempt)).toBe('completed');
  for (const c of calls) await seedModelStep(r.journal, `agent:${c}`, { content: [] }, { end: 'none', mint: true });
}

/** What a sweep names of each kept run that waits, by the kind's name (a run of `KINDS` whose id is `x`). */
export const WAITS_OF: Readonly<Record<string, readonly string[]>> = {
  'waiting for an approval': ['approval'],
  'waiting for a timer': ['timer'],
  'waiting for an event': ['event'],
  'awaiting a person\'s answer about an effect in doubt': ['effect'],
};

/** A run suspended with nothing asked and nothing timed: what is left is for someone to resume it. */
export async function waitsToBeResumed(r: UnfinishedRig, id: string): Promise<void> {
  await r.born(id);
  await setRunState(r.store, r.org, id, { suspendedCount: 1 });
  await r.age(id);
}

/** A run suspended with nothing of its own to wait for, over a delegated run that waits on an approval. */
export async function waitsThroughChild(r: UnfinishedRig, x: string): Promise<void> {
  await waitsToBeResumed(r, x);
  await asks(r, `${x}.c`, await r.born(`${x}.c`, { parent: x }));
}
