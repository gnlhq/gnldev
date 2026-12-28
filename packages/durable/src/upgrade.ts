// One way to bring a store written by an earlier version up to this one: `storage.upgrade()`.
//
// B18 (plan A15, PL19, PL76f, PL79l, PL79m): the upgrade is THE UPGRADE FROM 0.18 (`store/upgrade/upgrade.ts`,
// `upgradeFrom018`), run on the database the bundled class is configured on. Its steps are this module's
// `UPGRADE_STEPS` (the names A15 fixed); 0.18's own chain (`run-status`, `schema`, `thread-records`,
// `run-tombstones`, `relations`, `verify-relations`) is gone, and an `only` naming one of them is refused, naming
// the steps the store has. A store an older version than 0.18 wrote is refused with "upgrade to 0.18 first" (A13).
// The published names stay: `registerUpgradeSteps` (a door package hands its step of A15's list, `legacy-jobs`
// from `queueUpgrade`, `legacy-triggers` from `schedulerUpgrade`; a `<package>/<step>` step of another package
// runs after the store's), `isPackageStep`, `markUpgradeDue`, `clearUpgradeDue`, `UpgradeFailedError`.

import type { Storage } from './storage.js';
import type { Journal } from './journal.js';
import { scopeOf } from './store-scope.js';
import { upgradeTargetOf } from './bundled-store.js';
import { OLD_STEP_LIST, STORE_UPGRADE_STEPS, type StoreUpgradeStep } from './store/upgrade/names.js';
// Static (U1): a dynamic import of a module that imported this one back could hand a half-evaluated namespace, and
// `instanceof` over an undefined class then hid the upgrade's real failure behind a TypeError.
import { storeHeld, upgradeFrom018, UpgradeFailedFrom018Error } from './store/upgrade/upgrade.js';
import type { UpgradeOptions, UpgradeStepReport, UpgradeReport, UpgradeStep, UpgradeStepFactory } from './contract/upgrade.js';
export type { UpgradeOptions, UpgradeStepReport, UpgradeReport, UpgradeStep, UpgradeStepFactory } from './contract/upgrade.js';


/** Every step of the upgrade from 0.18, in the order `upgrade()` runs them (the names A15 fixed; CHANGELOG A21). */
export const UPGRADE_STEPS = STORE_UPGRADE_STEPS;
export type UpgradeStepName = StoreUpgradeStep;

/**
 * Thrown by `storage.upgrade()` when it stops: a step threw (the first one to, the rest are not tried),
 * or a package left a debt no registered step answers. The report the call built is not lost with it:
 * `report` says what ran, what failed, what was not attempted. Each step is resumable, so running
 * `upgrade()` again after the cause is fixed completes the rest.
 */
export class UpgradeFailedError extends Error {
  constructor(message: string, readonly report: UpgradeReport, readonly step: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'UpgradeFailedError';
  }
}

/**
 * The steps that put a store into this version's format; until they have run, the store is not served (a database
 * holding 0.18's tables is refused, `StoreUpgradeRequiredError`). Every step of the upgrade from 0.18 is one: the
 * store's rows are read only once all of them have moved. The one list: `gnl upgrade` runs these first, before it
 * reads the store.
 */
export const FORMAT_STEPS: readonly UpgradeStepName[] = STORE_UPGRADE_STEPS;

/** One line per step: what `gnl upgrade --list` prints (the steps themselves: `store/upgrade/names.ts`). */
const DESCRIPTIONS: Readonly<Record<StoreUpgradeStep, string>> = {
  'format-2': "brings a store 0.19 wrote (store format 1) to format 2: twelve tables' value lists, checked against their rows first, and the status of a run that ended while a run it delegated waits (it reads its ending), with the counts and lists kept by it. No row is removed. Also repairs a table 0.19 created in a store already in format 2",
  'legacy-rename': "moves 0.18's nine clashing tables (gnl_runs, gnl_threads, …) out of the way, under the gnl_legacy018_ prefix; on a store already upgraded, sets aside under gnl_kept018_ a table a 0.18 process that still ran wrote rows into, and drops the indexes one left on this version's tables",
  'legacy-debt-notes': "carries 0.18's package notes (`__upgrade_due__:`) as blocked steps",
  'legacy-counters': "copies the developer's counters and the suggestion counters into `counters`",
  'legacy-tombstones': "copies 0.18's run tombstones, so every id 0.18 refused stays refused",
  'legacy-runs': "moves each run's own records (status, steps, calls, limits, counters) into the run tables",
  'legacy-windows': 'moves the cross-run windows (request, thread, run) and their owners',
  'legacy-sides': 'moves the side and mark rows beside the calls and windows, and the semantic pairs',
  'legacy-executions': "moves the executor's records onto their runs",
  'legacy-questions': 'moves the questions of suspended calls and their answers',
  'legacy-request-totals': "moves each request's spend",
  'legacy-threads': 'moves the threads, their owners, messages, observations and their vectors',
  'legacy-vectors': 'moves the other vectors',
  'legacy-working-memory': 'moves working memory',
  'legacy-cache': 'moves the cache entries',
  'legacy-jobs': "moves the queue's jobs and lanes (@gnldev/queue's step: `queueUpgrade`)",
  'legacy-triggers': "moves the scheduler's triggers and their fires (@gnldev/scheduler's step: `schedulerUpgrade`)",
  'legacy-events': "moves the events' logs, consumers and deliveries",
  'legacy-metrics': "moves today's metrics counters and each run's metric marks",
  'legacy-organizations': 'moves the organization registrations and purge marks',
  'legacy-budget': 'moves the budget documents',
  'legacy-pricing': 'moves the pricing documents',
  'legacy-policy': 'moves the policy documents',
  'legacy-agents': "moves the agent registry's records",
  'legacy-mcp-pins': 'moves the MCP pins',
  'legacy-idem-ledger': "moves the idempotency ledger's refusal records",
  'legacy-suggestions': "moves the suggestions, lessons and learning memos, and the packages' kept records (the lab's scenarios and experiments, the evals' datasets and experiments, the optimizer's replays, Studio's managed workflows, agent versions and alert markers)",
  'legacy-staff': "moves the staff directory and its audit trail",
  'legacy-journal-delete': "deletes the 0.18 journal and work-store rows the steps above moved (one copy of a person's data)",
  'legacy-drop': 'drops the renamed 0.18 tables, last, once every row of them was placed',
};

const isStoreStep = (name: string): name is StoreUpgradeStep => (STORE_UPGRADE_STEPS as readonly string[]).includes(name);

const REGISTRY = Symbol.for('gnl.upgradeSteps');
/**
 * What a registered step of A15's list hands the upgrade (`schedulerUpgrade`: today's cron grid, `slotAfterCron`).
 * A registered-symbol key, so the door package needs no import for it and the published `UpgradeStep` type is unchanged.
 */
const UPGRADE_OPTIONS = Symbol.for('gnl.upgradeOptions');
interface UpgradeRegistry { factories: Set<UpgradeStepFactory>; steps: UpgradeStep[] }
const registryOf = (storage: object): UpgradeRegistry | undefined => (storage as Record<symbol, UpgradeRegistry | undefined>)[REGISTRY];
/** Whether a step name is a package's (`<package>/<step>`) rather than one of the store's own. */
export const isPackageStep = (name: string): boolean => PACKAGE_STEP.test(name);
const PACKAGE_STEP = /^[A-Za-z][A-Za-z0-9-]*\/[A-Za-z][A-Za-z0-9-]*$/;

/**
 * Lets packages add their upgrade steps to a store, so `storage.upgrade()`, `gnl upgrade` and `gnl doctor`
 * — whoever holds this store — see the same list. Called once, where the store is built:
 *
 *   export const storage = registerUpgradeSteps(new PostgresStorage({ connectionString }), [queueUpgrade]);
 *
 * Registration is an explicit call, never a side effect of importing a package. A door package hands its step of the
 * upgrade's own list (`queueUpgrade`: `legacy-jobs`; `schedulerUpgrade`: `legacy-triggers`), which the upgrade runs in
 * its place; any other package's step is named `<package>/<step>` and runs after the store's, in registration order.
 * Everything wrong with a step is refused here, before it can fail mid-upgrade, and nothing is registered then: a
 * name that is neither, a name already taken, a `requires` that is not a step of the store or one registered before
 * it, a step with no `plan`, a step that is not `afterOlderGone` requiring one that is. The same factory given twice
 * is registered once.
 */
export function registerUpgradeSteps<S extends Storage>(storage: S, factories: readonly UpgradeStepFactory[]): S {
  if (typeof storage.upgrade !== 'function') {
    throw new TypeError(`@gnldev/durable: registerUpgradeSteps: ${storage.name} has no upgrade(), so it has nowhere to run package steps.`);
  }
  const reg = registryOf(storage) ?? { factories: new Set<UpgradeStepFactory>(), steps: [] };
  const known = new Map<string, UpgradeStep | undefined>(STORE_UPGRADE_STEPS.map((n) => [n, undefined]));
  const taken = new Set<string>(reg.steps.map((s) => s.name));
  for (const s of reg.steps) known.set(s.name, s);
  const added: UpgradeStep[] = [];
  const addedFactories: UpgradeStepFactory[] = [];
  for (const f of factories) {
    if (reg.factories.has(f) || addedFactories.includes(f)) continue;
    addedFactories.push(f);
    const made = f(storage);
    for (const s of Array.isArray(made) ? made : [made as UpgradeStep]) {
      const bad = (why: string): never => { throw new TypeError(`@gnldev/durable: registerUpgradeSteps: step '${s.name}' ${why}. Nothing was registered.`); };
      if (!PACKAGE_STEP.test(s.name) && !isStoreStep(s.name)) bad(`is neither a step of the upgrade (${STORE_UPGRADE_STEPS.join(', ')}) nor named '<package>/<step>' (letters, digits and '-', one '/')`);
      if (taken.has(s.name)) bad('is already registered');
      if (typeof s.plan !== 'function') bad('has no plan(): a dry run must be able to say what the step would do without writing');
      for (const r of s.requires ?? []) {
        if (!known.has(r)) bad(`requires '${r}', which is not a step of this store or one registered before it`);
        if (known.get(r)?.afterOlderGone && !s.afterOlderGone) bad(`requires '${r}', which waits for the earlier version's processes to be gone, while this one does not`);
      }
      known.set(s.name, s);
      taken.add(s.name);
      added.push(s);
    }
  }
  for (const f of addedFactories) reg.factories.add(f);
  reg.steps.push(...added);
  Object.defineProperty(storage, REGISTRY, { value: reg, enumerable: false, configurable: true });
  return storage;
}

/** What a package that finds data in an earlier version's shape leaves, so an upgrade nobody registered is not silent. */
export interface UpgradeDue {
  /** The package that wrote it, e.g. `'@gnldev/queue'`. */
  by: string;
  /** The line that registers the step, e.g. `registerUpgradeSteps(storage, [queueUpgrade])`. Shown verbatim. */
  register: string;
  /** What the data is at, and what the package expects — shown as "data vX → package vY". */
  dataVersion?: string | number;
  packageVersion?: string | number;
}

/**
 * Where the notes are kept: the store a storage or a journal on it belongs to (a scheduler holds only its journal) —
 * its `schema_migrations` rows (the store's "a debt note"), the whole store's, read by `storage.upgrade()`.
 */
export type UpgradeDueTarget = Pick<Storage, 'runs'> | Journal;
/** The store the notes of `target` are kept in: its storage's, or its journal's. */
const dueScope = (target: UpgradeDueTarget, where: string) => scopeOf('runs' in target ? target.runs : target, where);

/**
 * A package's note that this store holds data its step has not moved yet. Written the first time the
 * package sees such data (the store's "a debt note": first wins); the step clears it (`clearUpgradeDue`) as its
 * last act. While it stands, `storage.upgrade()` on a store where no step of that name is registered reports it and
 * fails with the line to add — the package, not durable, says what to register.
 */
export async function markUpgradeDue(target: UpgradeDueTarget, step: string, due: UpgradeDue): Promise<void> {
  const s = await dueScope(target, 'markUpgradeDue');
  await s.store.schema.recordDebtNote({
    step, blockedBy: due.by, register: due.register,
    ...(due.dataVersion !== undefined ? { dataVersion: String(due.dataVersion) } : {}),
    ...(due.packageVersion !== undefined ? { packageVersion: String(due.packageVersion) } : {}),
  });
}

/**
 * Clears the note `markUpgradeDue` left for `step`: its row moves from `blocked` to `done` (the store's "record a
 * schema step"), so it is no longer read as a note. No note, nothing written.
 */
export async function clearUpgradeDue(target: UpgradeDueTarget, step: string): Promise<void> {
  const s = await dueScope(target, 'clearUpgradeDue');
  if ((await s.store.schema.readSteps()).some((x) => x.step === step && x.state === 'blocked')) {
    await s.store.schema.recordStepEnd({ step, outcome: 'done' });
  }
}

/** The notes the packages left (`markUpgradeDue`): the store's debt notes still `blocked`, by step. */
async function dueNotes(storage: Pick<Storage, 'runs'>): Promise<Array<{ step: string; due: UpgradeDue }>> {
  const s = await dueScope(storage, 'upgrade');
  return (await s.store.reads.readUpgradeNotes({ via: s.at.via })).map((n) => ({ step: n.step, due: { ...n.due } }));
}

/**
 * THE PREREQUISITES OF A NAMED STEP: each package step named in `only` whose `requires` holds a step that is still
 * pending and not named too — a store step the upgrade from 0.18 has not done, or a package step whose `pending()` says
 * so — is refused, nothing written, naming what it needs and the `only` that runs them in order.
 */
async function refuseUnmetRequires(who: string, only: readonly string[], extra: readonly UpgradeStep[], target: ReturnType<typeof upgradeTargetOf>): Promise<void> {
  const asked = extra.filter((s) => only.includes(s.name) && (s.requires ?? []).some((q) => !only.includes(q)));
  if (!asked.length) return;
  let storeOpen: Set<string> | undefined;
  const storeStepOpen = async (name: string): Promise<boolean> => {
    if (!target) return false;
    if (!storeOpen) {
      const plan = await upgradeFrom018({ store: target, dryRun: true });
      storeOpen = new Set(plan.steps.filter((y) => y.state === 'pending').map((y) => y.step));
    }
    return storeOpen.has(name);
  };
  for (const s of asked) {
    const unmet: string[] = [];
    for (const q of s.requires ?? []) {
      if (only.includes(q)) continue;
      const pkg = extra.find((x) => x.name === q);
      if (pkg ? await pkg.pending() : await storeStepOpen(q)) unmet.push(q);
    }
    if (!unmet.length) continue;
    const together = [...unmet, ...only.filter((n) => !unmet.includes(n))];
    throw new TypeError(
      `${who}.upgrade: '${s.name}' needs ${unmet.map((n) => `'${n}'`).join(', ')} first, which ${unmet.length > 1 ? 'are' : 'is'} not done and not named; nothing was written. ` +
        `Run them together: upgrade({ only: [${together.map((n) => `'${n}'`).join(', ')}] }) (gnl upgrade --only ${together.join(',')}).`,
    );
  }
}

/**
 * What each bundled store's `upgrade()` runs (B18): THE UPGRADE FROM 0.18 (A15) on the database the class is
 * configured on, then the `<package>/<step>` steps registered on it. `only` names steps of either; a 0.18 step name
 * (`relations`, `verify-relations`, …) or any other is refused before anything is read, naming the store's steps
 * (CHANGELOG A20). A class with nothing to upgrade (an in-memory database) reports every step as not pending. The
 * first step to throw stops the call with `UpgradeFailedError` carrying the report so far; a store an older version
 * than 0.18 wrote is refused with "upgrade to 0.18 first" (A13), and a configured `GNL_HMAC_KEY` under 32 bytes is
 * reported by the dry run (a row named after it) and refused by a real run before anything is written (A4).
 * @internal
 */
export async function runStoreUpgrade(who: string, host: Storage, opts: UpgradeOptions = {}): Promise<UpgradeReport> {
  const registered = registryOf(host)?.steps ?? [];
  const extra = registered.filter((s) => !isStoreStep(s.name));
  const names = [...STORE_UPGRADE_STEPS, ...extra.map((s) => s.name)];
  const has = new Set<string>(names);
  for (const name of opts.only ?? []) {
    if (!has.has(name)) {
      const old = (OLD_STEP_LIST as readonly string[]).includes(name) ? ` '${name}' is a step of the 0.18 upgrade, which this upgrade replaces.` : '';
      const note = old ? undefined : (await dueNotes(host).catch(() => [])).find((d) => d.step === name);
      throw new TypeError(
        `${who}.upgrade: '${name}' is not a step of this store. Its steps: ${names.join(', ')}.${old}` +
          (note ? ` ${note.due.by} left it due; register it where the store is built: ${note.due.register}` : ''),
      );
    }
  }
  const dryRun = opts.dryRun === true;
  const named = (n: string) => !opts.only || opts.only.includes(n);
  const onlyStore = opts.only?.filter(isStoreStep);
  const report: UpgradeStepReport[] = [];
  const result = (): UpgradeReport => ({ dryRun, steps: report });
  const row = (name: string, more: Partial<UpgradeStepReport> = {}): UpgradeStepReport => ({ name, description: DESCRIPTIONS[name as StoreUpgradeStep] ?? '', ran: false, ...more });
  const target = upgradeTargetOf(host);
  // A step named in `only` whose prerequisites are not done, and not named with it, is refused before anything is
  // written, naming them and the call that runs them together (a dry run reports them as `after` instead).
  if (opts.only && !dryRun) await refuseUnmetRequires(who, opts.only, extra, target);
  // THE STORE'S STEPS (A15).
  let storePending = false;
  if (!target) {
    for (const n of STORE_UPGRADE_STEPS) report.push(row(n, { pending: false }));
  } else if (dryRun) {
    const plan = await upgradeFrom018({ store: target, dryRun: true });
    const rows = Object.entries(plan.legacyRows).filter(([, n]) => n > 0);
    for (const s of STORE_UPGRADE_STEPS) {
      const st = plan.steps.find((x) => x.step === s)?.state;
      // A step the plan does not list has nothing to do here (no 0.18 store: only `format-2` is listed, when due).
      const pending = st === 'pending';
      storePending ||= pending;
      report.push(row(s, { pending, ...(pending && s === 'format-2' && plan.obstacles.length ? { detail: { obstacles: plan.obstacles } } : {}), ...(pending && s === 'legacy-rename' && (rows.length || plan.leftIndexes.length) ? { detail: { ...(rows.length ? { legacyRows: Object.fromEntries(rows) } : {}), ...(plan.leftIndexes.length ? { leftIndexes: plan.leftIndexes } : {}) } } : {}) }));
    }
    if (plan.hmacKey.short) {
      report.push({
        name: plan.hmacKey.source!, description: `is ${plan.hmacKey.bytes} bytes; the store needs at least 32: after the upgrade a shorter key refuses to boot`,
        pending: true, ran: false, detail: { shortKey: true, bytes: plan.hmacKey.bytes, generate: plan.hmacKey.generate },
      });
    }
  } else if (!opts.only || onlyStore!.length > 0) {
    const options = Object.assign({}, ...registered.map((s) => (s as unknown as Record<symbol, object | undefined>)[UPGRADE_OPTIONS] ?? {})) as { slotAfterCron?: (expr: string, slot: number, tz?: string) => number };
    const toRows = (steps: ReadonlyArray<{ step: StoreUpgradeStep; state: string; detail?: Record<string, unknown> }>, from: string) => {
      for (const s of STORE_UPGRADE_STEPS) {
        const o = steps.find((x) => x.step === s);
        // No 0.18 store: nothing of the 0.18 steps is pending (`0.19`: the format step alone is listed).
        if (from === 'none' || (from === '0.19' && !o)) { report.push(row(s, { pending: false })); continue; }
        if (!o) { report.push(row(s)); continue; }
        const pending = o.state === 'skipped' ? (named(s) ? true : undefined) : o.state === 'ran';
        if (pending) storePending = o.state === 'skipped' || storePending;
        report.push(row(s, { ...(pending !== undefined ? { pending } : {}), ran: o.state === 'ran', ...(o.detail ? { detail: o.detail } : {}) }));
      }
    };
    try {
      const done = await upgradeFrom018({ store: target, ...(onlyStore ? { only: onlyStore } : {}), ...(options.slotAfterCron ? { slotAfterCron: options.slotAfterCron } : {}) });
      toRows(done.steps, done.from);
    } catch (error) {
      if (!(error instanceof UpgradeFailedFrom018Error)) throw error;
      const ranBefore = error.report.steps.filter((x) => x.state === 'ran').length;
      const at = STORE_UPGRADE_STEPS.indexOf(error.step);
      for (const [i, s] of STORE_UPGRADE_STEPS.entries()) {
        const o = error.report.steps.find((x) => x.step === s);
        if (o) report.push(row(s, { pending: o.state === 'ran' || o.state === 'skipped', ran: o.state === 'ran', ...(o.detail ? { detail: o.detail } : {}) }));
        else if (error.report.from === '0.19' && s !== error.step) report.push(row(s, { pending: false }));
        else if (s === error.step) report.push(row(s, { pending: true, failed: { message: error.cause instanceof Error ? error.cause.message : String(error.cause) } }));
        else if (i > at && named(s)) report.push(row(s, { pending: true, notAttempted: true }));
        else report.push(row(s));
      }
      for (const s of extra) report.push(row(s.name, { ...(named(s.name) ? { notAttempted: true as const } : {}) }));
      throw new UpgradeFailedError(
        `${who}.upgrade: step '${error.step}' failed: ${(error.cause instanceof Error ? error.cause.message : String(error.cause)).replace(/\.+$/, '')}. ` +
          `${ranBefore} step(s) ran before it; the ones after it were not tried. Each step is resumable: fix the cause and run upgrade() again.`,
        result(), error.step, { cause: error.cause },
      );
    }
  } else {
    for (const n of STORE_UPGRADE_STEPS) report.push(row(n));
  }
  // THE OTHER PACKAGES' STEPS (`<package>/<step>`), after the store's, in registration order.
  const WAITS = 'every process of the earlier version is gone — then `gnl upgrade --only <step>`';
  let failure: { step: string; error: unknown } | undefined;
  const ran: string[] = [];
  for (const s of extra) {
    const r: UpgradeStepReport = { name: s.name, description: s.description, ran: false, ...(s.afterOlderGone ? { afterOlderGone: true as const } : {}) };
    report.push(r);
    if (!named(s.name) || (s.explicit && !opts.only?.includes(s.name))) { if (s.explicit) r.pending = false; continue; }
    if (failure) { r.notAttempted = true; continue; }
    const blocked = (s.requires ?? []).filter((q) => report.find((x) => x.name === q)?.pending === true && !report.find((x) => x.name === q)?.ran);
    const pending = s.explicit || (s.whenNamed && opts.only?.includes(s.name)) ? true : blocked.length ? true : await s.pending();
    r.pending = pending;
    if (!pending) continue;
    // Both facts, when both hold: it runs after the steps it requires, AND it waits for the earlier version's processes.
    const waits = s.afterOlderGone && !opts.only?.includes(s.name);
    if (blocked.length) { r.detail = { after: blocked, ...(waits ? { waits: WAITS } : {}) }; continue; }
    if (waits) { r.detail = { waits: WAITS, ...(dryRun && s.plan ? await s.plan() : {}) }; continue; }
    if (dryRun) { if (s.plan) r.detail = await s.plan(); continue; }
    try { r.detail = await s.run(); r.ran = true; ran.push(s.name); } catch (error) {
      r.failed = { message: error instanceof Error ? error.message : String(error) };
      failure = { step: s.name, error };
    }
  }
  if (failure) {
    throw new UpgradeFailedError(
      `${who}.upgrade: step '${failure.step}' failed: ${report.find((x) => x.name === failure!.step)!.failed!.message.replace(/\.+$/, '')}. ` +
        `${ran.length} package step(s) ran before it; the ones after it were not tried. Each step is idempotent: fix the cause and run upgrade() again.`,
      result(), failure.step, { cause: failure.error },
    );
  }
  // Debts no registered step answers: a package found older data and left a note, and nothing here runs its step.
  // Read when the caller asked for every pending step and the store is in this version's format (its rows are read
  // only once every step of the upgrade from 0.18 has moved them).
  // A database that holds no store has no notes: it is not opened to read them (opening it would create the store).
  const held = async () => target === undefined || (await storeHeld(target));
  const unregistered = !opts.only && !storePending && (await held()) ? (await dueNotes(host)).filter((d) => !has.has(d.step)) : [];
  for (const { step, due } of unregistered) {
    report.push({
      name: step, description: `${due.by} found data an earlier version wrote, and no step for it is registered`, pending: true, ran: false,
      detail: { notRegistered: true, register: due.register, by: due.by, ...(due.dataVersion !== undefined ? { dataVersion: due.dataVersion } : {}), ...(due.packageVersion !== undefined ? { packageVersion: due.packageVersion } : {}) },
    });
  }
  if (unregistered.length && !dryRun) {
    throw new UpgradeFailedError(
      `${who}.upgrade: ${unregistered.map((u) => `'${u.step}'`).join(', ')} ${unregistered.length > 1 ? 'are' : 'is'} due, and no step for ${unregistered.length > 1 ? 'them' : 'it'} is registered. ` +
        `Register where the store is built: ${[...new Set(unregistered.map((u) => u.due.register))].join('; ')}`,
      result(), unregistered[0]!.step,
    );
  }
  return result();
}

/**
 * What a Sqlite or Postgres process prints once at boot while runs written before the relation columns
 * are still unplaced: every lookup by person or thread reads all of them, so those queries are slow
 * until `gnl upgrade` has moved them — the answers stay complete, only the speed waits. Measured, 1 000
 * 000 unplaced runs on Postgres: erasing a person 31 s (5 s placed), a person's run list 30 s (1 ms).
 * A process that boots before then says this again.
 */
export const RELATIONS_PENDING_ADVICE =
  '@gnldev/durable: this store has runs written before the person/thread columns (an older version), ' +
  'not placed in them yet. Answers stay complete, but every lookup by person or thread reads all of ' +
  'those runs until they are placed: erasing a person, a person\'s run list ("my runs"), deleting a ' +
  "thread with its runs — slow queries (1 000 000 runs on Postgres: ~30 s instead of milliseconds). " +
  "`gnl upgrade` (or `await storage.upgrade()`) moves them to this version's tables, where each of those lookups reads an index.";

/**
 * Why a store whose 0.18 `run-status` step is pending refuses to run, and the one way through (A13: through 0.18). Refused
 * rather than migrated on open: the step drops the columns every process of the earlier version writes
 * on each journal write, so it is the moment those processes must be gone — an open that migrated by
 * itself would make the first new process that boots during a rolling deploy break every old one. And
 * not served from the flags either: a version that reads the flags and writes `status` would read
 * runs the old processes keep writing with a status column they never update.
 */
export const RUN_STATUS_PENDING_MESSAGE =
  '@gnldev/durable: this store\'s run table (gnl_runs) is in the format of an earlier version (0.10 or before): ' +
  'run status is kept in four flag columns this version no longer reads or writes. Nothing was read or written. ' +
  'This version upgrades from 0.18 only: upgrade to 0.18 first (run `gnl upgrade` with 0.18), then run ' +
  "this version's `gnl upgrade`.";

