// `gnl upgrade` — brings the store a gnl.config names up to this version through `storage.upgrade()`.
// It lists first: a developer who types `gnl upgrade` should see what each step does before it runs,
// and can run only the ones they choose (`--only`).
import type { UpgradeReport } from '@gnldev/durable';
import type { Command } from './types.js';
import { flag, flagBool } from '../args.js';
import { loadConfig } from '../config.js';
import { loadDurable, projectDirOf, registerInstalledUpgradeSteps } from '../runtime.js';
import { bold, dim, green, yellow } from '../ansi.js';
import { settlePending, waitOptionsOf, PENDING_BLOCKS_EXIT } from './pending.js';

type Row = UpgradeReport['steps'][number];
const waitsFor = (s: Row) => typeof s.detail?.waits === 'string';
const unregistered = (s: Row) => s.detail?.notRegistered === true;
/** The configured `GNL_HMAC_KEY` is shorter than the store needs (A4): reported before the upgrade, with the command that makes one. */
const shortKey = (s: Row) => s.detail?.shortKey === true;

/** What would stop a pending step before it changes anything (the dry run's `obstacles`). */
export const obstaclesOf = (s: Row): string[] => (Array.isArray(s.detail?.obstacles) ? (s.detail.obstacles as string[]) : []);

/** A step's detail as one line: the versions a package step reports first ("data v1 → package v2"), then the rest. */
function detailOf(s: Row): string {
  if (!s.detail) return '';
  const { waits: _w, notRegistered: _n, register: _r, by: _b, shortKey: _k, generate: _g, obstacles: _o, dataVersion, packageVersion, ...rest } = s.detail;
  const versions = dataVersion !== undefined || packageVersion !== undefined ? `data v${dataVersion ?? '?'} → package v${packageVersion ?? '?'}` : '';
  const more = Object.keys(rest).length ? JSON.stringify(rest) : '';
  const text = [versions, more].filter(Boolean).join('  ');
  return text ? dim(`  ${text}`) : '';
}

/** The open refused the store because a step of its own has not run: 0.18's tables, or an earlier store format. */
function notServedYet(e: unknown): boolean {
  const x = e as { name?: string; found?: number; expected?: number } | null;
  return x?.name === 'StoreUpgradeRequiredError' || (x?.name === 'StoreFormatError' && (x.found ?? 0) < (x.expected ?? 0));
}

/** The report as `gnl upgrade` and `gnl doctor` print it. */
export function renderUpgrade(r: UpgradeReport): string[] {
  const out: string[] = [];
  const pad = Math.max(...r.steps.map((s) => s.name.length), 4);
  const line = (s: Row) => `  ${s.name.padEnd(pad)}  ${dim(s.description)}`;
  const ran = r.steps.filter((s) => s.ran);
  const failed = r.steps.filter((s) => s.failed);
  const skipped = r.steps.filter((s) => s.notAttempted);
  const missing = r.steps.filter(unregistered);
  const waiting = r.steps.filter((s) => s.pending && !s.ran && waitsFor(s));
  const keys = r.steps.filter(shortKey);
  const pending = r.steps.filter((s) => s.pending && !s.ran && !s.failed && !s.notAttempted && !waitsFor(s) && !unregistered(s) && !shortKey(s));
  const done = r.steps.filter((s) => s.pending === false && !s.ran);
  if (ran.length) { out.push(bold('ran')); for (const s of ran) out.push(`${line(s)}${detailOf(s)}`); }
  if (failed.length) { out.push(bold('failed')); for (const s of failed) out.push(`${line(s)}  ${s.failed!.message}`); }
  if (skipped.length) { out.push(bold('not attempted (after a failure)')); for (const s of skipped) out.push(line(s)); }
  if (pending.length) { out.push(bold(r.dryRun ? 'pending' : 'still pending')); for (const s of pending) out.push(`${line(s)}${detailOf(s)}`, ...obstaclesOf(s).map((o) => yellow(`      would be refused, nothing changed:  ${o}`))); }
  if (waiting.length) {
    out.push(bold('waits for older processes') + dim('  (run once every process of the earlier version is gone: gnl upgrade --only <step>)'));
    for (const s of waiting) out.push(`${line(s)}${detailOf(s)}`);
  }
  if (missing.length) {
    out.push(bold('not registered') + dim('  (a package found data its step has not moved, and no step for it is registered)'));
    for (const s of missing) out.push(`${line(s)}${detailOf(s)}`, `      add where the store is built:  ${s.detail!.register as string}`);
  }
  if (keys.length) {
    out.push(bold('key too short') + dim('  (the upgrade refuses it before anything is written)'));
    for (const s of keys) out.push(line(s), `      generate one of 32 bytes:  ${s.detail!.generate as string}`);
  }
  if (done.length) { out.push(bold('done')); for (const s of done) out.push(line(s)); }
  return out;
}

/** Whether the report calls for a failing exit: a step failed or would be refused as things are, or a package's debt has no registered step. */
const failsRun = (r: UpgradeReport) => r.steps.some((s) => s.failed || unregistered(s) || (s.pending && !s.ran && obstaclesOf(s).length > 0));

/**
 * THE LAST WORD of a run whose steps are all done, so that a person and a deploy script read the same answer: the store is
 * this version's now, whatever it has in hand. An earlier version may no longer open it, so "wait" would be the wrong
 * advice. `inHand`: what `gnl pending` lists as blocking was printed above, as information.
 */
function closing(r: UpgradeReport, only: readonly string[] | undefined, inHand: { inDoubt: number; running: number } | undefined, waited: boolean): string[] {
  const left = r.steps.filter((s) => s.pending && !s.ran && !waitsFor(s)).map((s) => s.name);
  const out = ['', green(only
    ? 'Done: the named steps have run. `gnl upgrade --list` shows the others.'
    : left.length ? `Done, except ${left.join(', ')} (still pending, above). The store is in this version's format: this version can be started.`
      : 'Done: every step this version needs has run. This version can be started.')];
  if (!inHand) return out;
  out.push('The work listed above holds nothing back; the upgrade changed none of it.');
  if (inHand.inDoubt) out.push(dim('  in doubt: the run waits until somebody says whether the call took effect. Check the outside system, then answer: gnl pending'));
  if (inHand.running) out.push(dim('  running: a process still executes it and may finish it. A process that stops leaves the run to be continued by this version.'));
  if (waited) out.push(dim('  --wait had nothing to wait for: no step waits for this work. To wait for the work itself: gnl pending --wait'));
  return out;
}

/**
 * THE EXIT CODES (README): 0 - every step this version needs has run (what the store has in hand may be listed: it holds
 * nothing back); 1 - a step failed, or a package's step is not registered; 2 - a step is held back by work in hand, or
 * the store's own steps were left out (`--only`), so the store is not this version's yet.
 */
export const upgradeCommand: Command = {
  name: 'upgrade',
  group: 'operate',
  summary: 'Bring a store an earlier version wrote up to this one: lists the steps, runs the pending ones',
  usage: 'gnl upgrade [--list | --dry-run] [--only <step>[,<step>]] [--wait [--timeout 10m]] [--config gnl.config.ts]',
  async run(ctx) {
    const configPath = flag(ctx.argv, 'config') ?? 'gnl.config.ts';
    const { wait, timeoutMs } = waitOptionsOf(ctx.argv); // a bad duration is refused before anything is read
    const config = await loadConfig(configPath);
    const storage = config.storage;
    if (!storage) throw new Error('gnl upgrade needs `storage` in gnl.config — a journal-only deployment has no store to upgrade.');
    // The store is closed however the command ends — an open Postgres pool kept the process alive for
    // its idle timeout after the answer.
    try {
      if (typeof storage.upgrade !== 'function') {
        console.log(`${storage.name}: this store has no upgrade steps.`);
        return;
      }
      const d = await loadDurable(projectDirOf(configPath));
      // The packages the project has installed bring their steps; one the application already registered is not added twice.
      await registerInstalledUpgradeSteps(storage, d, projectDirOf(configPath));
      const onlyRaw = flag(ctx.argv, 'only');
      const only = onlyRaw ? onlyRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      const dryRun = flagBool(ctx.argv, 'list') || flagBool(ctx.argv, 'dry-run');
      // THE STORE'S OWN STEPS FIRST, then WHAT THE STORE HAS IN HAND (gnl pending), then the rest — 0.18's order. A
      // store an earlier version wrote cannot be read by this version until its format steps (`FORMAT_STEPS`, the one
      // list) have run, and those steps carry, they decide and continue nothing: a call in doubt becomes this version's
      // call in doubt, a run under way stays under way, and `gnl pending` reads them right after. So a store with work in
      // hand is upgraded and loses none of it; what the work holds back is what would decide or continue it under this
      // version's code (the package steps). When no such step is left the upgrade is complete: exit 0, the work listed as
      // information (`closing`). A listing (--list / --dry-run) writes nothing and is not held back.
      //
      // Work in hand does not hold back a package's step that is safe beside the earlier version's
      // processes (not `afterOlderGone`): moving a queue's jobs while a deploy rolls is the point of it. A
      // call that would run anything else — a step that waits for the earlier processes, or any other — is held.
      let inHand: { inDoubt: number; running: number } | undefined;
      if (!dryRun) {
        const plan = await storage.upgrade({ ...(only ? { only } : {}), dryRun: true });
        const isFormat = (n: string) => (d.FORMAT_STEPS as readonly string[]).includes(n);
        const format = plan.steps.filter((s) => s.pending && isFormat(s.name) && (!only || only.includes(s.name))).map((s) => s.name);
        if (format.length) {
          try {
            for (const l of renderUpgrade(await storage.upgrade({ only: format }))) console.log(l);
          } catch (e) {
            if (!(e instanceof d.UpgradeFailedError)) throw e;
            for (const l of renderUpgrade(e.report)) console.log(l);
            console.log('');
            console.log(yellow(e.message));
            process.exitCode = 1;
            return;
          }
        }
        const willRun = plan.steps.filter((s) => s.pending && !isFormat(s.name) && !waitsFor(s) && !unregistered(s) && !shortKey(s));
        const online = willRun.length > 0 && willRun.every((s) => d.isPackageStep(s.name) && !s.afterOlderGone);
        // NOTHING LEFT TO RUN: the work in hand holds nothing back. It is listed, not decided and not waited for: the store
        // is already this version's, and an earlier version no longer opens it.
        const inform = willRun.length === 0;
        if (!online) {
          const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
          let pending: Awaited<ReturnType<typeof settlePending>>;
          try {
            pending = await settlePending(config, d, { interactive, wait, timeoutMs, inform });
          } catch (e) {
            // `--only` left some of the store's own steps out: the store is not served yet, so what it has in hand
            // cannot be read. The safe side holds the rest (a process that cannot be asked counts as alive).
            if (!notServedYet(e)) throw e;
            console.log('');
            console.log(yellow("Not upgraded further: what this store has in hand cannot be read until the store's own steps have all run. Run `gnl upgrade` without --only (those steps carry the work, they decide nothing), then the rest."));
            process.exitCode = PENDING_BLOCKS_EXIT;
            return;
          }
          if (pending.blocking && !inform) {
            console.log('');
            console.log(yellow(`Not upgraded${format.length ? ' further' : ''}: work in hand blocks it (above). Held back: ${willRun.map((s) => s.name).join(', ')}. Decide the work with \`gnl pending\`, or wait for it with \`gnl upgrade --wait\`, then run the same command again.`));
            process.exitCode = PENDING_BLOCKS_EXIT;
            return;
          }
          if (pending.blocking) inHand = { inDoubt: pending.inDoubt?.length ?? 0, running: pending.running?.length ?? 0 };
        }
      }
      // No `storage.init()` first: init is a process's boot, and a store that holds 0.18's tables refuses to
      // boot — that refusal names this command. Every step reaches the store its own way; the format steps that ran
      // above are no longer pending.
      let report: UpgradeReport;
      try {
        report = await storage.upgrade({ ...(only ? { only } : {}), dryRun });
      } catch (e) {
        // The first failing step stopped the run; what ran, what failed and what was not tried is in the error.
        if (!(e instanceof d.UpgradeFailedError)) throw e;
        for (const l of renderUpgrade(e.report)) console.log(l);
        console.log('');
        console.log(yellow(e.message));
        process.exitCode = 1;
        return;
      }
      for (const l of renderUpgrade(report)) console.log(l);
      if (failsRun(report)) process.exitCode = 1;
      else if (!dryRun) for (const l of closing(report, only, inHand, wait)) console.log(l);
      if (dryRun && report.steps.some((s) => s.pending)) {
        console.log('');
        console.log(yellow(`Nothing was written.${report.steps.some((s) => s.pending && obstaclesOf(s).length) ? ' Put right what would be refused (above) first.' : ''}`));
        console.log(dim('Run them all:  gnl upgrade        One of them:  gnl upgrade --only <step>'));
      }
    } finally {
      await storage.close?.().catch(() => {});
    }
  },
};
