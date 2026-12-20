// Moved verbatim from the engine modules (move/re-export; no behaviour change). Declarations only: nothing here runs, takes a lock, polls or opens a store.
import { Storage } from './storage.js';

export interface UpgradeOptions {
  /**
   * Run only these steps (default: every pending step). A step this store does not have is refused (a 0.18 step
   * name among them). A store step is one of `UPGRADE_STEPS`; another package's step is `<package>/<step>`.
   */
  only?: readonly string[];
  /** Report what is pending and what each step would do; write nothing. */
  dryRun?: boolean;
}
export interface UpgradeStepReport {
  /** A store step (`UPGRADE_STEPS`), or `<package>/<step>` for one a package registered. */
  name: string;
  /** What the step does, in one line — what `gnl upgrade --list` prints. */
  description: string;
  /**
   * Whether the store still needs it, before this call. `undefined` when it was not asked: a step left
   * out of `only` that no chosen step needs.
   */
  pending?: boolean;
  /** Whether this call ran it. */
  ran: boolean;
  /**
   * What it did, or under `dryRun` what it would do. A step that waits for the earlier version's
   * processes to be gone carries `waits`; a debt no registered step answers carries `notRegistered` and
   * the line that registers it (`register`).
   */
  detail?: Record<string, unknown>;
  /** The step waits for the earlier version's processes to be gone (`UpgradeStep.afterOlderGone`). */
  afterOlderGone?: true;
  /** The step threw: its message. The steps after it were not attempted. */
  failed?: { message: string };
  /** An earlier step failed, so this one was not tried. */
  notAttempted?: true;
}
export interface UpgradeReport {
  dryRun: boolean;
  steps: UpgradeStepReport[];
}
/**
 * One step of a store's upgrade. Each is idempotent: run again, it finds nothing pending and does
 * nothing. A package contributes steps through `registerUpgradeSteps`.
 */
export interface UpgradeStep {
  /** A step of `UPGRADE_STEPS` a door package hands (`legacy-jobs`), or another package's `'<package>/<step>'`. */
  name: string;
  description: string;
  /** Steps that must be done before this one can run — only ones that come BEFORE it in the order. */
  requires?: readonly string[];
  pending(): Promise<boolean>;
  /**
   * Asked for by name in `only`, the step runs whether or not it is pending (its `pending()` is what the automatic answer
   * reports, nothing more). For a step whose `run()` is a repair that is always safe to repeat (`run-tombstones`); no other
   * step is changed.
   */
  whenNamed?: true;
  /**
   * Never pending on its own: it runs only when named in `only`, and `upgrade()` with no `only` leaves
   * it out. For a step an operator asks for after an event the store cannot see (`verify-relations`).
   */
  explicit?: true;
  /**
   * The step cannot run while a process of the earlier version still runs. `upgrade()` with no `only`
   * asks it, reports it as waiting, and does not run it; `only` names the moment the operator says the
   * earlier processes are gone. Unlike `explicit`, a pending one never reads as done.
   */
  afterOlderGone?: true;
  /**
   * What it would do, without writing — for `dryRun`. Required of a package step. By convention the
   * answer may carry `dataVersion` (what the store's data is at) and `packageVersion` (what the package
   * expects): `gnl upgrade --dry-run` prints them as "data vX → package vY".
   */
  plan?(): Promise<Record<string, unknown>>;
  run(): Promise<Record<string, unknown>>;
}
/** Builds the step or steps a package contributes to one store. Called once, at registration. */
export type UpgradeStepFactory = (storage: Storage) => UpgradeStep | readonly UpgradeStep[];
