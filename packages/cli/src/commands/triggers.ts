// gnl triggers — operator actions on the scheduler's trigger rows (the store's scheduler domain):
//   gnl triggers release <id>               frees the fire hold of a LIVE process that stopped renewing it. The reclaim
//                                           pass frees a dead process's hold, and an expired hold that names no
//                                           process, on its own; a frozen live holder keeps its hold until it exits,
//                                           and this is the way out. It releases only the hold it read.
//   gnl triggers done-horizon-floor <ms>    raises the floor of the one-shot `done` horizon (the smallest horizon a
//                                           retention sweep ever deleted `done` rows with); it never lowers it.
// Core logic is a pure function of (config, durable modules, options) → data, as `gnl runs`.
import type * as Durable from '@gnldev/durable';
import type * as Contract from '@gnldev/durable/contract';
import type * as SchedulerStore from '@gnldev/durable/scheduler-store';
import type { Command } from './types.js';
import { flag, flagBool, positionals } from '../args.js';
import { loadConfig } from '../config.js';
import type { GnlDevConfig } from '../config.js';
import { portJournal } from '../journal-util.js';
import { loadDurable, projectDirOf, resolveFromProject } from '../runtime.js';

/** The store's scheduler domain of the project's `@gnldev/durable` (an internal subpath, resolved as the package itself is). */
export async function loadSchedulerStore(projectDir: string): Promise<typeof SchedulerStore> {
  const mod = (await resolveFromProject('@gnldev/durable/scheduler-store', projectDir)) as typeof SchedulerStore;
  if (typeof mod.schedulerOf !== 'function') {
    throw new Error("gnl: this project's @gnldev/durable has no scheduler store (an older release) — upgrade @gnldev/durable to use `gnl triggers`.");
  }
  return mod;
}

/** `gnl triggers release <id>`: the trigger's fire hold freed, by the token the store read. */
export async function releaseTriggerCore(
  config: GnlDevConfig, d: typeof Durable, s: typeof SchedulerStore, c: Pick<typeof Contract, 'ownerOfName'>, id: string,
): Promise<SchedulerStore.ReleaseFireHoldAnswer> {
  if (typeof id !== 'string' || id === '') throw new Error('gnl triggers release needs the trigger id, as `listTriggers` and Studio show it.');
  const o = c.ownerOfName(id);
  return s.schedulerOf(portJournal(config, d), 'gnl triggers release').releaseFireHold({
    ref: { orgId: o.orgId ?? '', ownerKey: o.resourceId ?? '', triggerId: o.name },
  });
}

/** `gnl triggers done-horizon-floor <ms>`: true when the floor moved up. */
export async function raiseDoneFloorCore(config: GnlDevConfig, d: typeof Durable, s: typeof SchedulerStore, ms: number): Promise<boolean> {
  return s.schedulerOf(portJournal(config, d), 'gnl triggers done-horizon-floor').raiseDoneFloor({ ms });
}

export const triggersCommand: Command = {
  name: 'triggers',
  group: 'operate',
  summary: "Scheduler triggers: free a frozen process's fire hold, raise the one-shot done-horizon floor",
  usage: 'gnl triggers release <id> | gnl triggers done-horizon-floor <ms> [--json] [--config gnl.config.ts]',
  async run(ctx) {
    const [sub, arg] = positionals(ctx.argv, ['config']);
    const json = flagBool(ctx.argv, 'json');
    const configPath = flag(ctx.argv, 'config') ?? 'gnl.config.ts';
    if (sub !== 'release' && sub !== 'done-horizon-floor') {
      throw new Error(`unknown subcommand '${sub ?? ''}' — expected release or done-horizon-floor`);
    }
    if (arg === undefined) throw new Error(sub === 'release' ? 'usage: gnl triggers release <id>' : 'usage: gnl triggers done-horizon-floor <ms>');
    const config = await loadConfig(configPath);
    const projectDir = projectDirOf(configPath);
    const d = await loadDurable(projectDir);
    const s = await loadSchedulerStore(projectDir);
    if (sub === 'release') {
      const c = (await resolveFromProject('@gnldev/durable/contract', projectDir)) as typeof Contract;
      const answer = await releaseTriggerCore(config, d, s, c, arg);
      if (json) { console.log(JSON.stringify({ id: arg, answer })); return; }
      console.log(answer === 'released'
        ? `Released the fire hold of trigger ${arg}: the next poll fires it again (its run continues from what it recorded).`
        : answer === 'not-held'
          ? `Trigger ${arg} holds no fire (no such trigger, or no fire in hand).`
          : `Trigger ${arg}: its hold changed while it was read (renewed or released by its holder); nothing was released. Read it again before releasing.`);
      return;
    }
    const ms = Number(arg);
    if (!Number.isSafeInteger(ms) || ms < 0) throw new Error(`done-horizon-floor takes a whole number of milliseconds, got '${arg}'`);
    const moved = await raiseDoneFloorCore(config, d, s, ms);
    if (json) { console.log(JSON.stringify({ ms, moved })); return; }
    console.log(moved
      ? `The one-shot done-horizon floor is now ${ms} ms.`
      : `The floor was not moved: it is already at least ${ms} ms, or no retention sweep has set it yet (it is only raised, never lowered).`);
  },
};
