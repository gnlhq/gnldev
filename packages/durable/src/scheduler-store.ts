// `@gnldev/durable/scheduler-store` — INTERNAL subpath (plan 2.1 rule 2: the store layer is exported when a wiring package
// needs it). It hands `@gnldev/scheduler` the scheduler domain (A8) of the store a handle belongs to: the storage, its
// `runs` handle, or a journal on it. The structural link (store/link.ts) is read here, in `durable`; a hand-made or
// copied object has no port and is refused at once with the one named error.
//
// As queue-store.ts: each call is resolved first (the opened store, and the object to hand it as `via`: the opened store
// itself for the raw port, a view over it carrying the given's restriction otherwise). The scheduler's tables are
// package-gated (`scheduler`): created on the first use, once per opened store.
import { openedStore, upgradeTargetOf } from './bundled-store.js';
import { boundPort, portOfGiven, registerMade } from './store/link.js';
import { NONE, writeOrg } from './store/restriction.js';
import { engineOf, type Store } from './store/port.js';
import { tablesOf } from './store/scheduler/installed.js';
import { bindOwnLiveness, giveBack, procStampFor } from './process-liveness.js';
import { holderIsLive, holdHere, newHoldId, releaseHold } from './liveness.js';
import type { SchedulerOps } from './store/scheduler/types.js';

export type {
  SchedulerOps, TriggerRow, TriggerSeen, TriggerRef as StoreTriggerRef, TriggerDefinition, TriggerKind as StoreTriggerKind, TriggerStatus,
  MisfirePolicy as StoreMisfirePolicy, TriggerOwnerKind, FireHold, BirthFireAnswer, CountEntryAnswer, CommitFireAnswer, FireOutcome, RetryTime,
  RegisterTriggerAnswer, ReleaseFireHoldAnswer, ReleaseHeldRunsAnswer, CountHeldRunsAnswer, TriggerInfo as StoreTriggerInfo, ContinueDecision,
} from './store/scheduler/types.js';
export { TriggerDefinitionConflictError } from './store/errors.js';

const ensured = new WeakMap<Store, Promise<unknown>>();
function ensureSchedulerTables(real: Store): Promise<unknown> {
  let p = ensured.get(real);
  if (!p) {
    p = real.schema.ensurePackages(['scheduler']);
    ensured.set(real, p);
    p.catch(() => { if (ensured.get(real) === p) ensured.delete(real); });
  }
  return p;
}

interface Resolved { readonly real: Store; readonly via: unknown }
const views = new WeakMap<object, Promise<Resolved>>();

/** The opened store and the `via` of the given's port; the scheduler's tables are created only for a call that writes. */
function resolve(given: unknown, where: string, ensure = true): Promise<Resolved> {
  const port = portOfGiven(given, where);
  let r = views.get(port);
  if (!r) {
    r = (async () => {
      const real = await openedStore(port.store);
      const via = port.restriction === NONE ? real : Object.freeze(registerMade(Object.create(null) as object, boundPort(real, port.restriction, port.swallows), { kind: 'view', maker: 'scheduler' }));
      return { real, via };
    })();
    views.set(port, r);
    r.catch(() => { if (views.get(port) === r) views.delete(port); });
  }
  return ensure ? r.then(async (x) => { await ensureSchedulerTables(x.real); return x; }) : r;
}

/**
 * THE READS THAT CREATE NOTHING: a store whose scheduler tables were never created (an application that does not use
 * the scheduler, read by Studio or a run view) answers as an empty scheduler, without a schema change.
 */
const READS_WITHOUT_TABLES: Readonly<Record<string, unknown>> = { listTriggers: [], scheduledForOf: undefined };
/** The reads of the core's own tables (the `runs` row's owner hold): they need no scheduler table and create none. */
const CORE_READS: ReadonlySet<string> = new Set(['countHeldRuns']);

const METHODS = [
  'registerTrigger', 'pauseTrigger', 'resumeTrigger', 'removeTrigger', 'readTrigger', 'dueTriggers', 'holdFire', 'calendarGoesOn', 'failTrigger', 'birthFire',
  'countEntry', 'commitFire', 'renewFire', 'releaseFire', 'reclaimFires', 'releaseFireHold', 'sweepTriggers', 'raiseDoneFloor', 'releaseHeldRuns',
  'countHeldRuns', 'scheduledForOf', 'listTriggers', 'eraseOwnerTriggers',
] as const;
export type SchedulerStoreOps = Pick<SchedulerOps, (typeof METHODS)[number]>;

/**
 * The scheduler domain of the store behind `given`, or the named no-port refusal. Each operation takes the given's port
 * as its `via`: the developer's calls land in the call's `orgId` on the raw port (the trigger's organization); the
 * poller's calls are fleet-wide and name the organization in the trigger's key.
 */
export function schedulerOf(given: unknown, where: string): SchedulerStoreOps {
  portOfGiven(given, where); // refuses a hand-made object now, not at the first call
  const ops: Record<string, unknown> = {};
  for (const m of METHODS) {
    ops[m] = async (i?: Record<string, unknown>) => {
      const readOnly = m in READS_WITHOUT_TABLES;
      const r = await resolve(given, where, !readOnly && !CORE_READS.has(m));
      if (readOnly && !(await tablesOf(engineOf(r.real) as never)).has('triggers')) return structuredClone(READS_WITHOUT_TABLES[m]);
      return (r.real.scheduler as unknown as Record<string, (x: unknown) => Promise<unknown>>)[m]!({ ...(i ?? {}), via: r.via });
    };
  }
  return ops as unknown as SchedulerStoreOps;
}

/**
 * B18: `upgradeTriggers(journal, { dryRun })` on the store behind `given` (plan A15, "upgrade a trigger", D:6206): the
 * upgrade from 0.18's step `legacy-triggers` on the database the store is configured on. `dryRun` reads the 0.18
 * trigger records and writes nothing. The answer is today's: the ids whose stored 0.16 `misfire: 'skip'` is (would be)
 * carried as "none named". A store with nothing to upgrade (in memory) answers none.
 *
 * @internal — @gnldev/scheduler's `upgradeTriggers` calls it on this internal subpath with a bag it builds; the host's own
 * options are refused there (`UPGRADE_TRIGGERS_OPTS_NAMES`).
 */
export async function upgradeTriggersOf(
  given: unknown, where: string, o: { readonly dryRun: boolean; readonly slotAfterCron?: (expr: string, slot: number, tz?: string) => number },
): Promise<string[]> {
  portOfGiven(given, where);
  const target = upgradeTargetOf(given);
  if (!target) return [];
  const up = await import('./store/upgrade/upgrade.js');
  if (o.dryRun) {
    const { journalValue, legacyTableExists, readLegacyRange } = await import('./store/upgrade/legacy.js');
    const raw = await up.openEngine(target);
    try {
      if (!(await legacyTableExists(raw, 'run_journal'))) return [];
      return (await readLegacyRange(raw, 'run_journal', 'sched:def:'))
        .filter((r) => (journalValue(r) as { misfire?: unknown } | undefined)?.misfire === 'skip')
        .map((r) => String(r.key).slice('sched:def:'.length)).sort();
    } finally {
      await raw.close();
    }
  }
  const r = await up.upgradeFrom018({ store: target, only: ['legacy-triggers'], ...(o.slotAfterCron ? { slotAfterCron: o.slotAfterCron } : {}) });
  const step = r.steps.find((x) => x.step === 'legacy-triggers');
  return step?.state === 'ran' ? [...((step.detail?.misfireUpgraded as string[] | undefined) ?? [])].sort() : [];
}

export { judgeAlive } from './process-liveness.js';

// ── THE WORKFLOW WAKER (B8; plan "mark a wait woken", PL56d, PL58e, PL62e) ─────────────────────────────

/** A suspended workflow run's wait that is due (`pickDueWaits`), with the run's status read for the host's `resume`. */
export interface DueWorkflowWait {
  /** The run's organization ('' for the root scope). */
  readonly orgId: string;
  readonly runId: string;
  readonly waitKey: string;
  readonly suspendSeq: number;
  readonly waitKind: string;
  readonly stepId?: string;
}

/** The store operations `createWorkflowWaker` runs on: the pick, the status, the wake hold, the woken mark. */
export interface WorkflowWakerStore {
  /** The due waits of the CURRENT suspend point of each suspended run, in the root scope and in `orgs`. */
  pick(i: { readonly orgs: readonly string[]; readonly now?: number; readonly wakeEvented: boolean }): Promise<DueWorkflowWait[]>;
  /** The run's workflow status (`getWorkflowRunStatus`'s answer), or undefined. */
  status(orgId: string, runId: string): Promise<{ status: string; suspendSeq: number } & Record<string, unknown> | undefined>;
  /** THE WAKE HOLD: the run's `run_holds` row of kind `waker`, for the length of one `resume()`; false when another holds it. */
  hold(orgId: string, runId: string, owner: string, token: string, ttlMs: number): Promise<boolean>;
  release(orgId: string, runId: string, token: string): Promise<void>;
  /** "mark a wait woken": after the host's resume returned; `moved` when the run left that suspend point meanwhile. */
  woken(orgId: string, runId: string, waitKey: string, suspendSeq: number): Promise<'woken' | 'moved' | 'no-run'>;
}

/**
 * The waker's store behind `given` (a root port: the store, a handle, `toJournal(store)` or the root's view), or the
 * named no-port refusal. The waker is the deployment's own process: it reaches each organization it is given by naming
 * it on the store's raw port, as the scheduler's poller does; a port bound to an organization is refused.
 */
export function workflowWakerOf(given: unknown, where: string): WorkflowWakerStore {
  const port = portOfGiven(given, where);
  const w = writeOrg(port.restriction);
  if (w.kind === 'bound' && w.orgId !== '') throw new TypeError(`@gnldev/durable: ${where} takes the root's journal; this one is bound to organization '${w.orgId}' (pass its organizations in \`orgs\`).`);
  const real = () => openedStore(port.store);
  const on = async (orgId: string) => ({ s: await real(), at: { via: await real(), orgId } });
  // This waker's live acquisitions: token → its in-process hold id (liveness.ts `holdHere`).
  const wakeHolds = new Map<string, string>();
  return {
    async pick(i) {
      const s = await real();
      const due = await s.steps.pickDueWaits({ via: s, orgId: '', orgs: i.orgs, ...(i.now !== undefined ? { now: i.now } : {}), wakeEvented: i.wakeEvented });
      return due.map((d) => ({ orgId: d.orgId, runId: d.runId, waitKey: d.waitKey, suspendSeq: d.suspendSeq, waitKind: d.waitKind, ...(d.stepId !== undefined ? { stepId: d.stepId } : {}) }));
    },
    async status(orgId, runId) {
      const { s, at } = await on(orgId);
      return (await s.workflow.readStatus({ ...at, runId })) as never;
    },
    // The wake hold is taken as a run's lock is (run-lock.ts `acquireRunLock`): it names this process and this
    // acquisition, and a row that is there is asked of its holder. A live holder keeps it whatever its age (a slow
    // `resume()` is never woken twice); a dead one loses it at once (k3 R1-b: a waker killed inside `resume()` held
    // the run for the hold's whole life). With nobody to ask, its life on the store's clock decides.
    async hold(orgId, runId, owner, token, ttlMs) {
      await bindOwnLiveness(given);
      const proc = procStampFor(given);
      const holdId = proc.proc !== undefined ? newHoldId() : undefined;
      const { s, at } = await on(orgId);
      const take = { ...at, runId, kind: 'waker' as const, owner, token, ttlMs, ...(proc.proc !== undefined ? { processId: proc.proc, holdId: holdId! } : {}) };
      // Held here before it is written: a reader in this process never sees it written and not held.
      holdHere(holdId, given);
      const won = async (): Promise<boolean> => {
        if ((await s.admission.takeHold({ ...take, takeover: 'never' })) === 'taken') return true;
        const cur = await s.admission.readHold({ ...at, runId, kind: 'waker' });
        if (!cur) return (await s.admission.takeHold({ ...take, takeover: 'never' })) === 'taken';
        const alive = await holderIsLive({ proc: cur.processId, hold: cur.holdId }, given);
        if (alive === true) return false;
        const over = { token: cur.token, expiresAt: cur.expiresAt, holderDead: alive === false };
        return (await s.admission.takeHold({ ...take, takeover: over })) === 'taken-over';
      };
      try {
        const ok = await won();
        if (ok && holdId !== undefined) wakeHolds.set(token, holdId);
        else releaseHold(holdId, given);
        return ok;
      } catch (e) {
        releaseHold(holdId, given);
        throw e;
      }
    },
    async release(orgId, runId, token) {
      // Over in this process at once; the delete is retried while this process lives (process-liveness.ts
      // `giveBack`), fenced by the token, so a live process never keeps a released run held.
      releaseHold(wakeHolds.get(token), given);
      wakeHolds.delete(token);
      await giveBack(token, given, async () => {
        const { s, at } = await on(orgId);
        await s.admission.releaseHold({ ...at, runId, kind: 'waker', token });
      });
    },
    async woken(orgId, runId, waitKey, suspendSeq) {
      const { s, at } = await on(orgId);
      return s.steps.markWaitWoken({ ...at, runId, waitKey, suspendSeq });
    },
  };
}

/** Who refused an upgrade: the worker's own store, asked (ruling S2; own-store-format.ts). */
export { ownStoreFormatOf, isStoreUpgradeRefusal, type OwnStoreFormatAnswer } from './own-store-format.js';
