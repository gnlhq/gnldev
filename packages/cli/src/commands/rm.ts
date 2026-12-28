// gnl rm <runId> [--yes] [--include-unfinished] — permanently delete one run (purgeRun): the run's journal trace, its
// sub-agent/network children (cascade), and its memory marker. Never runs without confirmation:
// -yes skips the prompt; otherwise, in a TTY, a y/N prompt is shown; non-interactively it refuses.
// A run that has not ended (or one under it) is said so: the prompt names each with its state, `--yes` alone does not
// skip it, and without a terminal the purge needs `--include-unfinished` too.
import type * as Durable from '@gnldev/durable';
import type { Command } from './types.js';
import { flag, flagBool, positional } from '../args.js';
import { loadConfig } from '../config.js';
import type { GnlDevConfig } from '../config.js';
import { getJournal } from '../journal-util.js';
import { loadDurable, projectDirOf } from '../runtime.js';
import { yellow } from '../ansi.js';

/** The actual purge (no confirmation here — that's the CLI wrapper's job so this stays testable/pure). */
export async function purgeRunCore(config: GnlDevConfig, d: typeof Durable, runId: string, allowUnfinished = false): Promise<number> {
  const journal = getJournal(config, d);
  // A run is its row on the store (`isRealRun`: the row exists and its owner was recorded), not its journal
  // records: a run that died before its first model step has none and is still a run to delete. A key that merely
  // looks like a run record (a thread named `model`) mints no row, so it is refused here and the purge by prefix
  // that would take unrelated threads never runs.
  if (!(await d.isRealRun(journal, runId))) throw new Error(`run not found: '${runId}'`);
  return d.purgeRun(journal, runId, undefined, { allowUnfinished });
}

/** Each unfinished run of the tree, one sentence each: "Run 'x' has not ended: running, last activity …; 1 call whose effect is not known". One that ended is there for such a call or step alone. */
export function unfinishedLines(d: typeof Durable, runId: string, open: readonly Durable.UnfinishedRun[]): string[] {
  return open.map((r) => `Run '${r.runId}'${r.runId === runId ? '' : ` under '${runId}'`} ${['completed', 'failed', 'canceled'].includes(r.state) ? 'has ended, but what it did is not known' : 'has not ended'}: ${d.describeUnfinished(r)}`);
}

async function confirmInteractively(runId: string, unfinished: readonly string[]): Promise<boolean> {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${unfinished.map((l) => `${l}.\n`).join('')}Permanently delete run '${runId}' and its children? [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

export const rmCommand: Command = {
  name: 'rm',
  group: 'operate',
  summary: 'Permanently delete a run (and its sub-agent/network children)',
  usage: 'gnl rm <runId> [--yes] [--include-unfinished] [--json] [--config gnl.config.ts]',
  async run(ctx) {
    const runId = positional(ctx.argv, 0);
    if (!runId) throw new Error('runId required: gnl rm <runId>');
    const yes = flagBool(ctx.argv, 'yes');
    const json = flagBool(ctx.argv, 'json');
    const configPath = flag(ctx.argv, 'config') ?? 'gnl.config.ts';

    const includeUnfinished = flagBool(ctx.argv, 'include-unfinished');
    const terminal = process.stdin.isTTY && process.stdout.isTTY;

    // Refused BEFORE loadConfig: no confirmation can come, whatever the store holds.
    if (!yes && !terminal) throw new Error(`refusing to delete '${runId}' without confirmation (pass --yes, or run interactively)`);

    const config = await loadConfig(configPath);
    const d = await loadDurable(projectDirOf(configPath));
    const journal = getJournal(config, d);
    // What the question must say: such a run may have done something only its rows can tell.
    const unfinished = unfinishedLines(d, runId, await d.unfinishedRuns(journal, runId));
    if (!yes || (unfinished.length > 0 && !includeUnfinished)) {
      if (!terminal) throw new Error(`refusing to delete '${runId}': ${unfinished.join('. ')}. Nothing was deleted. Cancel it or answer what it waits for, or pass --include-unfinished with --yes to delete it as it is`);
      if (!(await confirmInteractively(runId, unfinished))) {
        console.log('Aborted.');
        return;
      }
    }
    // Only what was asked about: a run that became unfinished since is refused by the purge itself.
    const deletedEntries = await purgeRunCore(config, d, runId, includeUnfinished || unfinished.length > 0);
    const remaining = await journal.readRun(runId);
    if (remaining.length > 0) throw new Error(`purge of '${runId}' left ${remaining.length} entries behind (incomplete delete)`);

    if (json) {
      console.log(JSON.stringify({ runId, deletedEntries }, null, 2));
      return;
    }
    console.log(`${yellow('✓ deleted')} '${runId}' (${deletedEntries} journal entries)`);
  },
};
