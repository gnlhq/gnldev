// gnl sweep [--older-than 30d] [--include-suspended] [--include-unfinished] [--yes] — retention sweep (sweepRuns): permanently
// deletes runs whose last activity is older than the threshold. SAFE BY DEFAULT: without --yes/--force
// this only PREVIEWS what would be deleted (dry-run), it never mutates. The preview is the store's own
// read of the sweep's selection (`previewSweepRuns`: the same picks, the same judgement of each run, the
// same closure under delegated descendants), so it lists exactly the runs `sweepRuns` with the same
// options would delete; a run that changes in between is judged again by the real sweep.
import type * as Durable from '@gnldev/durable';
import type { SweepResult } from '@gnldev/durable';
import type { Command } from './types.js';
import { flag, flagBool } from '../args.js';
import { loadConfig } from '../config.js';
import type { GnlDevConfig } from '../config.js';
import { getJournal, parseDuration } from '../journal-util.js';
import { loadDurable, projectDirOf } from '../runtime.js';
import { bold, dim, yellow } from '../ansi.js';

export interface SweepOptionsCli {
  olderThanMs: number;
  keepSuspended: boolean;
  /** Default true: a run with no recorded ending is kept (`--include-unfinished` passes false). */
  keepUnfinished?: boolean;
  now?: number;
}

export type SweepPreview = Durable.SweepPreview;

export async function previewSweepCore(config: GnlDevConfig, d: typeof Durable, opts: SweepOptionsCli): Promise<SweepPreview> {
  const journal = getJournal(config, d);
  return d.previewSweepRuns(journal, { olderThanMs: opts.olderThanMs, keepSuspended: opts.keepSuspended, keepUnfinished: opts.keepUnfinished !== false, ...(opts.now !== undefined ? { now: opts.now } : {}) });
}

export async function sweepRunsCore(config: GnlDevConfig, d: typeof Durable, opts: SweepOptionsCli): Promise<SweepResult> {
  const journal = getJournal(config, d);
  return d.sweepRuns(journal, { olderThanMs: opts.olderThanMs, keepSuspended: opts.keepSuspended, keepUnfinished: opts.keepUnfinished !== false, now: opts.now });
}

const DEFAULT_OLDER_THAN = '30d';

const WAITS_FOR: Record<Durable.WaitsFor, string> = { effect: 'an answer: did a call of it take effect?', approval: 'an approval', timer: 'a timer', event: 'an event', resume: 'someone to resume it' };

/** The runs kept because they wait, by id, with what for: those with an effect in doubt come first. */
function printWaiting(r: Pick<SweepResult, 'waitingRuns' | 'moreWaiting'>): void {
  if (!r.waitingRuns.length) return;
  console.log(`Kept ${r.moreWaiting ? 'at least ' : ''}${r.waitingRuns.length} run(s) that wait (answer, resume or cancel them, or pass --include-suspended with --include-unfinished to delete them):`);
  for (const w of r.waitingRuns) console.log(`  ${w.runId}  (waits for ${w.waitsFor.map((x) => WAITS_FOR[x]).join('; ')})`);
}

/** The runs kept because nothing says how they ended, by id: an operator decides about each. */
function printUnfinished(r: Pick<SweepResult, 'unfinishedRuns' | 'moreUnfinished'>): void {
  if (!r.unfinishedRuns.length) return;
  console.log(`Kept ${r.moreUnfinished ? 'at least ' : ''}${r.unfinishedRuns.length} run(s) with no recorded ending (cancel or resume them, or pass --include-unfinished to delete them):`);
  for (const runId of r.unfinishedRuns) console.log(`  ${runId}`);
}
/** The trees this sweep could not delete, with the reason: the next sweep tries each again. */
function printFailed(r: Pick<SweepResult, 'failedTrees' | 'moreFailed'>): void {
  if (!r.failedTrees?.length) return;
  console.log(`${yellow('!')} Could not delete ${r.moreFailed ? 'at least ' : ''}${r.failedTrees.length} run(s) with the runs under them (the next sweep tries again):`);
  for (const f of r.failedTrees) console.log(`  ${f.runId}  (${f.runs} run(s): ${f.reason})`);
}
const keptLine = (r: Pick<SweepResult, 'scanned' | 'keptSuspended' | 'keptUnfinished' | 'keptNoTs'>) =>
  dim(`scanned: ${r.scanned}   kept (suspended): ${r.keptSuspended}   kept (no recorded ending): ${r.keptUnfinished}   kept (no timestamp): ${r.keptNoTs}`);

export const sweepCommand: Command = {
  name: 'sweep',
  group: 'operate',
  summary: 'Retention sweep: permanently delete stale runs (dry-run by default)',
  usage: 'gnl sweep [--older-than 30d] [--include-suspended] [--include-unfinished] [--dry-run] [--yes] [--json] [--config gnl.config.ts]',
  async run(ctx) {
    const olderThanRaw = flag(ctx.argv, 'older-than') ?? DEFAULT_OLDER_THAN;
    const olderThanMs = parseDuration(olderThanRaw);
    const keepSuspended = !flagBool(ctx.argv, 'include-suspended');
    const keepUnfinished = !flagBool(ctx.argv, 'include-unfinished');
    const yes = flagBool(ctx.argv, 'yes') || flagBool(ctx.argv, 'force');
    const dryRun = flagBool(ctx.argv, 'dry-run') || !yes;
    const json = flagBool(ctx.argv, 'json');
    const configPath = flag(ctx.argv, 'config') ?? 'gnl.config.ts';

    const config = await loadConfig(configPath);
    const d = await loadDurable(projectDirOf(configPath));

    if (dryRun) {
      const preview = await previewSweepCore(config, d, { olderThanMs, keepSuspended, keepUnfinished });
      if (json) {
        console.log(JSON.stringify({ dryRun: true, olderThan: olderThanRaw, ...preview }, null, 2));
        return;
      }
      console.log(dim(`(dry-run — pass --yes to actually delete; older than ${olderThanRaw})`));
      if (preview.wouldPurge.length === 0) {
        console.log('No runs would be deleted.');
      } else {
        console.log(`Would delete ${bold(String(preview.wouldPurge.length))} run(s):`);
        for (const r of preview.wouldPurge) console.log(`  ${r.runId}  (${r.status}, last activity ${new Date(r.lastActivity).toISOString()})`);
      }
      printWaiting(preview);
      printUnfinished(preview);
      console.log(keptLine(preview));
      return;
    }

    const result = await sweepRunsCore(config, d, { olderThanMs, keepSuspended, keepUnfinished });
    if (json) {
      console.log(JSON.stringify({ dryRun: false, olderThan: olderThanRaw, ...result }, null, 2));
      return;
    }
    console.log(`${yellow('✓ deleted')} ${result.purged.length} run(s) (${result.deletedEntries} journal entries)`);
    for (const runId of result.purged) console.log(`  ${runId}`);
    printWaiting(result);
    printUnfinished(result);
    printFailed(result);
    console.log(keptLine(result));
  },
};
