// Harness for "the limits a call gave belong to the run": real OS processes (fixtures/k2-limits-node.ts) on one
// REAL Postgres database, a first process that dies (SIGKILL around the n-th journal write of the run, or
// SIGTERM + drain) and a second process that takes the run over. What is counted is the side effect itself:
// one line per effect in a file outside the database.
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { mintCallId } from '../../src/call-identity.js';
import { newStore, startNode, post, waitFor, stopNode, linesOf, effectCount, sleep, PG_BASE, type Node, type Store } from './harness.js';

export { PG_BASE, sleep, linesOf, effectCount, waitFor, post };
export type { Node, Store };
export const fixture = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'k2-limits-node.ts');

/** The call's own protection settings, as the door passes them to `gnl.stream`. */
export interface PerCall { limits?: Record<string, unknown>; toolPolicy?: string; strictInput?: boolean; conflictLedger?: boolean; tombstonePolicy?: string; replayDisclosure?: string; threadId?: string }

export const RUN = 'r1';
/** GNL's id for the call the model named `id` at step `step` of run `runId` (what an approval names). */
export const callIdOf = (id: string, runId = RUN, step = 0): string => mintCallId(id, runId, step, 0);

export class Rig {
  private live: Node[] = [];
  private stores: Store[] = [];
  /** The default store is Postgres; GNL_K2_STORE=mysql runs the same scenarios on MySQL (GNL_MYSQL_URL). */
  store(kind: 'postgres' | 'sqlite' | 'mysql' = (process.env.GNL_K2_STORE as 'postgres' | 'sqlite' | 'mysql' | undefined) ?? 'postgres'): Store { const s = newStore(kind, 'k2lim'); this.stores.push(s); return s; }
  async node(s: Store, env: Record<string, string> = {}): Promise<Node> { const n = await startNode(s, env, fixture); this.live.push(n); return n; }
  async done(): Promise<void> {
    await Promise.all(this.live.splice(0).map(stopNode));
    this.stores.splice(0).forEach((s) => s.drop());
  }
}

export const getJson = async (n: Node, path: string) => (await fetch(n.url(path))).json();
/**
 * The executor still carries this run: its record is there and the run is not parked (a run waiting for a person is
 * parked — at rest, nobody carries it). False once the run has ended or was never born.
 */
export const carried = async (n: Node, runId = RUN): Promise<boolean> => {
  const rec = await getJson(n, `/exec?runId=${runId}`);
  return rec !== null && rec.status !== 'parked';
};

/** Waits until no process carries the run any more: it ended, it waits for a person, or it was never born. */
export async function untilEnded(n: Node, what: string, ms = 40_000): Promise<void> {
  await waitFor(async () => !(await carried(n)), ms, what);
}

export interface Outcome {
  /** Did the first process die by the kill hook (as opposed to finishing before the point was reached)? */
  killed: boolean;
  /** Side effects, counted outside the database. */
  effects: number;
  /** Did the run exist (was carried) when the second process came? Points before the run's birth are vacuous. */
  carriedWhenTaken: boolean;
  /** At the end the run is parked: waiting for a person (a question), not finished. */
  parked: boolean;
  /** Model steps taken across both processes (one line per step in `<effects>.modelcalls`): what the limit was charged for. */
  modelSteps: number;
  /**
   * Which model step the crash cut off with its usage unknown (a record that is partial and reports no usage), read from
   * the run's journal after the process died and before the second one came. `null`: no step was cut (the crash fell
   * between steps, before the run's first step, or after its last). 0: the run's FIRST step was cut — nothing earlier to
   * learn a step's size from, so the documented limit applies (README: the limit can pass by that one step).
   */
  cutStep: number | null;
}

/**
 * One crash point: process A runs the call and is killed around the n-th write of the run; process B (a new
 * process on the same store, started afterwards, with `envB`) is the only one left. B is never asked anything
 * about the run — it finds it and carries it to its end. Returns what happened.
 */
export async function crashThenTakeover(opts: {
  perCall: PerCall;
  crash?: string;          // "<n>:before|after"
  crashOn?: string;        // "<regex>:<occurrence>:before|after"
  crashStore?: string;     // "[<domain>.]<op>[@<step>]:<occurrence>:before|after" (a store operation of the run)
  /** Read what the crash left in the journal before B comes (costs one more process); `Outcome.cutStep` is null without it. */
  inspectCut?: boolean;
  envA?: Record<string, string>;
  envB?: Record<string, string>;
  /** The store both processes share; default: the suite's (GNL_K2_STORE, else Postgres). */
  kind?: 'postgres' | 'sqlite' | 'mysql';
}): Promise<Outcome> {
  const rig = new Rig();
  try {
    const s = rig.store(opts.kind);
    const a = await rig.node(s, { K2_SWEEP_MS: '200', ...(opts.crash ? { K2_CRASH: opts.crash } : {}), ...(opts.crashOn ? { K2_CRASH_ON: opts.crashOn } : {}), ...(opts.crashStore ? { K2_CRASH_STORE: opts.crashStore } : {}), ...opts.envA });
    await post(a, '/run', { runId: RUN, ...opts.perCall }).catch(() => undefined);
    // Either the hook killed A (the request breaks) or the run ended before the point (a point past its last write).
    await Promise.race([a.exited, sleep(1_500)]);
    const killed = existsSync(`${s.effects}.killed`);
    // What the crash left in the journal, read by a process that never takes anything over (sweep 0).
    const records: Array<{ partial: boolean; usageKnown: boolean }> = opts.inspectCut
      ? await getJson(await rig.node(s, { K2_SWEEP_MS: '0', ...opts.envB }), `/model-records?runId=${RUN}`) : [];
    const cut = records.findIndex((r) => r.partial && !r.usageKnown);
    const b = await rig.node(s, { K2_SWEEP_MS: '200', ...opts.envB });
    const carriedWhenTaken = await carried(b);
    await untilEnded(b, `B to carry the run to its end (crash ${opts.crash ?? opts.crashOn ?? opts.crashStore})`);
    const parked = (await getJson(b, `/exec?runId=${RUN}`))?.status === 'parked';
    return { killed, effects: effectCount(s), carriedWhenTaken, parked, modelSteps: linesOf(`${s.effects}.modelcalls`).length, cutStep: cut < 0 ? null : cut };
  } finally { await rig.done(); }
}

/**
 * A graceful stop instead of a crash: process A is sent SIGTERM (it drains its executors and leaves) once `after` side
 * effects happened; process B, started afterwards, carries the run on.
 */
export async function drainThenTakeover(opts: { perCall: PerCall; after: number; env?: Record<string, string> }): Promise<{ effects: number; drained: boolean }> {
  const rig = new Rig();
  try {
    const s = rig.store();
    const a = await rig.node(s, { K2_SLOW_MS: '400', K2_DRAIN_ON_TERM: '1', K2_SWEEP_MS: '200', ...opts.env });
    void post(a, '/run', { runId: RUN, ...opts.perCall }).catch(() => undefined);
    await waitFor(() => effectCount(s) >= opts.after, 20_000, `side effect ${opts.after}`);
    a.kill('SIGTERM');
    await a.exited;
    const drained = linesOf(`${s.effects}.drained`).length === 1;
    const b = await rig.node(s, { K2_SWEEP_MS: '200', ...opts.env });
    await untilEnded(b, 'the second process to carry the run to its end');
    return { effects: effectCount(s), drained };
  } finally { await rig.done(); }
}

/** The same call with no crash at all: how many side effects the protection setting allows, and how many writes the run makes. */
export async function undisturbed(opts: { perCall: PerCall; envA?: Record<string, string>; kind?: 'postgres' | 'sqlite' | 'mysql' }): Promise<{ effects: number; writes: number; parked: boolean }> {
  const rig = new Rig();
  try {
    const s = rig.store(opts.kind);
    const log = `${s.effects}.writes`;
    const a = await rig.node(s, { K2_SWEEP_MS: '200', K2_WRITELOG: log, ...opts.envA });
    await post(a, '/run', { runId: RUN, ...opts.perCall });
    await untilEnded(a, 'the undisturbed run to end');
    const parked = (await getJson(a, `/exec?runId=${RUN}`))?.status === 'parked';
    return { effects: effectCount(s), writes: linesOf(log).length, parked };
  } finally { await rig.done(); }
}

/** Runs `points` through `fn`, `width` at a time. */
export async function pool<T, R>(points: T[], width: number, fn: (p: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(points.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(width, points.length) }, async () => {
    for (;;) { const i = next++; if (i >= points.length) return; out[i] = await fn(points[i]!); }
  }));
  return out;
}

/**
 * Which writes to crash after. GNL_K2_FULL_SWEEP=1: every one. Otherwise the whole birth of the run (the first ten,
 * where the record of the limits is made) and every third write after it, plus the last — the same states
 * the full sweep visits, one in three, so the normal suite stays cheap.
 */
export function sweepPoints(writes: number): number[] {
  const all = Array.from({ length: writes }, (_, i) => i + 1);
  return process.env.GNL_K2_FULL_SWEEP === '1' ? all : all.filter((n) => n <= 10 || n % 3 === 0 || n === writes);
}

/** Crash after every write n = 1..writes; the points whose side effects went over `allowed`, each as a readable line. */
export async function sweep(opts: { firstStepAllowed?: number; perCall: PerCall; describeCharge?: (modelSteps: number) => string; writes: number; allowed: number; points?: number[]; envA?: Record<string, string>; envB?: Record<string, string>; width?: number }): Promise<{ over: string[]; firstStepCells: string[]; killedPoints: number; carriedPoints: number }> {
  const points = opts.points ?? sweepPoints(opts.writes);
  const rows = await pool(points, opts.width ?? 6, async (n) => ({ n, o: await crashThenTakeover({ perCall: opts.perCall, crash: `${n}:after`, inspectCut: opts.firstStepAllowed !== undefined, ...(opts.envA ? { envA: opts.envA } : {}), ...(opts.envB ? { envB: opts.envB } : {}) }) }));
  // A crash that cut the run's FIRST step is held to `firstStepAllowed` (the documented limit: one step over, when given);
  // every other crash point to `allowed`. The cell is told apart by the journal (`Outcome.cutStep`), not by its number.
  const firstCut = (o: Outcome) => o.cutStep === 0 && opts.firstStepAllowed !== undefined;
  const line = (n: number, o: Outcome, allowed: number) => `crash after write ${n}: ${o.effects} side effects, at most ${allowed} allowed; ${o.modelSteps} model steps ran${opts.describeCharge ? ` (${opts.describeCharge(o.modelSteps)})` : ''}; limits ${JSON.stringify(opts.perCall.limits ?? {})}`;
  return {
    over: rows.filter((r) => r.o.killed && r.o.effects > (firstCut(r.o) ? opts.firstStepAllowed! : opts.allowed)).map((r) => line(r.n, r.o, firstCut(r.o) ? opts.firstStepAllowed! : opts.allowed)),
    firstStepCells: rows.filter((r) => r.o.killed && firstCut(r.o)).map((r) => `crash after write ${r.n}: the run's FIRST step was cut (documented limit: may pass by that one step); ${r.o.effects} side effects, ${opts.allowed} for the run alone, ${opts.firstStepAllowed} at most`),
    killedPoints: rows.filter((r) => r.o.killed).length,
    carriedPoints: rows.filter((r) => r.o.killed && r.o.carriedWhenTaken).length,
  };
}
