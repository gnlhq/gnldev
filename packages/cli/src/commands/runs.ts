// gnl runs — list runs from the configured storage/journal. Read-only.
// Core logic (listRunsCore) is a pure function of (config, durable, options) → data, same testability
// pattern as dev-server.ts's buildDevApp: no console I/O, so tests can assert on the returned rows directly.
import type * as Durable from '@gnldev/durable';
import type { Command } from './types.js';
import { flag, flagBool } from '../args.js';
import { loadConfig } from '../config.js';
import type { GnlDevConfig } from '../config.js';
import { getJournal, portJournal } from '../journal-util.js';
import { loadDurable, projectDirOf, resolveFromProject } from '../runtime.js';
import type * as SchedulerStore from '@gnldev/durable/scheduler-store';
import { loadSchedulerStore } from './triggers.js';
import { colorStatus, dim, printTable } from '../ansi.js';

export interface RunsOptions {
  /** The FULL RunStatus vocabulary. This union used to stop at 'failed' while the row below already
   *  Knew about 'running', so `--status running` type-checked only through a cast at the call site. */
  status?: 'completed' | 'suspended' | 'failed' | 'running' | 'canceled' | 'pending';
  /**
   * WHICH JOB — an EXACT match against the caller's declared name (`RunSummary.workKey`).
   *
   * Never a prefix, and the same contract `JournalReader.listRunsPaged` states for this filter:
   * `invoice-4` must not answer for `invoice-4471`, or "show me this job" quietly becomes "show me
   * this family". Not a uniqueness lookup either — one name can have several runs (`#<n>` reruns,
   * two scopes that happen to share a string), so this answers with a list like every other filter.
   */
  workKey?: string;
  limit?: number;
}

export interface RunRow {
  runId: string;
  status: 'completed' | 'suspended' | 'failed' | 'running' | 'canceled' | 'pending';
  modelSteps: number;
  toolCalls: number;
  costUsd?: number;
  threadId?: string;
  /**
   * The caller's own name for this work, when one was declared.
   *
   * It is a column now because the id stopped being one. A derived run is `run1_<32 hex>`, and the
   * question an operator brings to this listing — "which run was the invoice job?" — has no answer
   * on an opaque id. Absent on every run started with a raw runId, which is most of them.
   */
  workKey?: string;
  /** How many of the runs it delegated still wait; absent when none does. The status is the run's own: an ended one reads its ending. */
  waitingChildren?: number;
}

/** Newest-first (journal append order is ascending → reversed), same convention as studio's GET /runs. */
export async function listRunsCore(config: GnlDevConfig, d: typeof Durable, opts: RunsOptions = {}): Promise<RunRow[]> {
  const journal = getJournal(config, d);
  // The cost reads the stored price table through the store's port: the configured journal, not the reader Proxy.
  const priced = portJournal(config, d);
  let summaries = [...(await journal.listRuns())].reverse();
  if (opts.status) summaries = summaries.filter((r) => r.status === opts.status);
  // FILTER BEFORE SLICE, like `--status` above and for the reason listRunsPaged spells out: filtering
  // after the slice silently drops matches off the page a caller asked for.
  if (opts.workKey) summaries = summaries.filter((r) => (r as { workKey?: string }).workKey === opts.workKey);
  if (opts.limit !== undefined) summaries = summaries.slice(0, opts.limit);
  // THE COSTS, ONE READ PER PAGE: the listing's runs' model steps are read in one store read per page of ids
  // (`getRunCosts`, priced from today's table read once), not one run at a time — 400 runs on Postgres were 1 243
  // statements and 13 s before the first line. A page whose read fails falls back to each row's own read, which says
  // what it said before (a missing store port is refused; anything else is a blank cost).
  const PAGE = 500;
  const costs = new Map<string, { costUsd: number }>();
  for (let i = 0; i < summaries.length; i += PAGE) {
    const ids = summaries.slice(i, i + PAGE).map((r) => r.runId);
    const got = await d.getRunCosts(priced, ids).catch((e: unknown) => { if ((e as { name?: unknown } | null)?.name === 'StorePortMissingError') throw e; return undefined; });
    if (got) for (const [id, c] of got) costs.set(id, c);
  }
  return Promise.all(
    summaries.map(async (r) => {
      // getRunCost is best-effort per row: it never throws on missing/unknown usage (returns 0s), so a
      // single malformed record can't blow up the whole listing.
      // A journal with no store port is refused loudly (StorePortMissingError), never listed with blank costs.
      const cost = costs.get(r.runId) ?? await d.getRunCost(priced, r.runId).catch((e: unknown) => { if ((e as { name?: unknown } | null)?.name === 'StorePortMissingError') throw e; return undefined; });
      const workKey = (r as { workKey?: string }).workKey;
      return {
        runId: r.runId, status: r.status, modelSteps: r.modelSteps, toolCalls: r.toolCalls,
        costUsd: cost?.costUsd, threadId: r.threadId,
        // Omitted rather than `undefined`-valued: `--json` output is read by scripts, and an absent
        // field says "this run declared nothing" more honestly than a null does.
        ...(workKey ? { workKey } : {}),
        ...(r.waitingChildren ? { waitingChildren: r.waitingChildren } : {}),
      };
    }),
  );
}

export interface ReleaseHeldOptions {
  /** The owner package that is not installed. */
  owner: 'queue' | 'scheduler';
  /** The organization whose runs are released (absent: the root scope). */
  orgId?: string;
  /** The runs to release; absent: every flagged run of that owner in the organization, up to `limit`. */
  runIds?: string[];
  limit?: number;
}

/**
 * `gnl runs release-held --owner queue|scheduler`: clears the owner's hold (`held_by_owner`) on runs whose owner package
 * is not installed, so core retention may take them. The store refuses a run while that package's tables hold a live
 * owner row for it (a job not ended, a fire under way).
 */
export async function releaseHeldCore(config: GnlDevConfig, d: typeof Durable, s: typeof SchedulerStore, opts: ReleaseHeldOptions): Promise<SchedulerStore.ReleaseHeldRunsAnswer> {
  return s.schedulerOf(portJournal(config, d), 'gnl runs release-held').releaseHeldRuns({
    owner: opts.owner, orgId: opts.orgId ?? '',
    ...(opts.runIds && opts.runIds.length ? { runIds: opts.runIds } : {}), ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
  });
}

/** The owner packages whose runs `release-held` names. */
const HOLD_OWNERS = { queue: '@gnldev/queue', scheduler: '@gnldev/scheduler' } as const;

async function releaseHeldCommand(argv: string[]): Promise<void> {
  const owner = flag(argv, 'owner');
  if (owner !== 'queue' && owner !== 'scheduler') throw new Error(`--owner must be queue or scheduler, got '${owner ?? ''}'`);
  const orgId = flag(argv, 'org');
  const runIds = argv.flatMap((a, i) => (a === '--run' && argv[i + 1] !== undefined ? [argv[i + 1]!] : []));
  const limitRaw = flag(argv, 'limit');
  let limit: number | undefined;
  if (limitRaw !== undefined) {
    limit = Number(limitRaw);
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error(`--limit must be a whole number from 1, got '${limitRaw}'`);
  }
  const json = flagBool(argv, 'json');
  const configPath = flag(argv, 'config') ?? 'gnl.config.ts';
  const projectDir = projectDirOf(configPath);
  // For runs WHOSE OWNER PACKAGE IS NOT INSTALLED (§8 "release held runs"): an installed owner clears its own holds.
  const installed = await resolveFromProject(HOLD_OWNERS[owner], projectDir).then(() => true, () => false);
  if (installed) {
    throw new Error(`gnl runs release-held: ${HOLD_OWNERS[owner]} is installed in this project — its runs are released by its own endings. This command is for a deployment that removed it.`);
  }
  const config = await loadConfig(configPath);
  const d = await loadDurable(projectDir);
  const s = await loadSchedulerStore(projectDir);
  const a = await releaseHeldCore(config, d, s, { owner, ...(orgId !== undefined ? { orgId } : {}), ...(runIds.length ? { runIds } : {}), ...(limit !== undefined ? { limit } : {}) });
  if (json) { console.log(JSON.stringify(a, null, 2)); return; }
  console.log(`Released ${a.released.length} run(s) held by ${owner}.`);
  for (const r of a.released) console.log(`  ${r}`);
  if (a.refused.length) {
    console.log(`Refused ${a.refused.length} run(s): ${owner}'s tables still hold a live owner row for each.`);
    for (const r of a.refused) console.log(`  ${r}`);
  }
}

export const runsCommand: Command = {
  name: 'runs',
  group: 'inspect',
  summary: 'List runs (status, steps, cost); release runs held by a removed queue or scheduler',
  usage: 'gnl runs [--status completed|suspended|failed|running|canceled|pending] [--work-key <key>] [--limit N] [--json] [--config gnl.config.ts] | gnl runs release-held --owner queue|scheduler [--org <id>] [--run <runId>]... [--limit N] [--json]',
  async run(ctx) {
    if (ctx.argv[0] === 'release-held') return releaseHeldCommand(ctx.argv.slice(1));
    const status = flag(ctx.argv, 'status');
    const STATUSES = ['completed', 'suspended', 'failed', 'running', 'canceled', 'pending'] as const;
    if (status !== undefined && !(STATUSES as readonly string[]).includes(status)) {
      // A list, not a chain of !== — this line has now lagged the vocabulary three times ('failed',
      // 'running', 'canceled'); a chain invites the fourth, a list shared with the message does not.
      throw new Error(`--status must be one of ${STATUSES.join(', ')}, got '${status}'`);
    }
    const limitRaw = flag(ctx.argv, 'limit');
    let limit: number | undefined;
    if (limitRaw !== undefined) {
      limit = Number(limitRaw);
      if (!Number.isFinite(limit) || limit < 0) throw new Error(`--limit must be a non-negative number, got '${limitRaw}'`);
    }
    const workKey = flag(ctx.argv, 'work-key');
    const json = flagBool(ctx.argv, 'json');
    const configPath = flag(ctx.argv, 'config') ?? 'gnl.config.ts';

    const config = await loadConfig(configPath);
    const d = await loadDurable(projectDirOf(configPath));
    // No cast to a narrower union than STATUSES: the old one said 'completed' | 'suspended', so
    // --status failed/running was type-erased right where the validation had just proven it valid.
    const rows = await listRunsCore(config, d, { status: status as RunsOptions['status'], limit, ...(workKey ? { workKey } : {}) });

    if (json) {
      console.log(JSON.stringify(rows, null, 2));
      return;
    }
    if (rows.length === 0) {
      console.log('No runs found.');
      return;
    }
    // WORK KEY only appears when at least one row has one. A column of dashes on every listing would
    // be a permanent tax on the common case (raw runIds) to serve a feature the deployment is not
    // using; the moment one run declares a name, the column is there to read.
    const anyWorkKey = rows.some((r) => r.workKey);
    printTable(
      ['RUN ID', 'STATUS', 'MODEL STEPS', 'TOOL CALLS', 'COST (USD)', 'THREAD', ...(anyWorkKey ? ['WORK KEY'] : [])],
      rows.map((r) => [
        r.runId,
        colorStatus(r.status),
        String(r.modelSteps),
        String(r.toolCalls),
        r.costUsd != null ? `$${r.costUsd.toFixed(4)}` : '-',
        r.threadId ?? '-',
        ...(anyWorkKey ? [r.workKey ?? '-'] : []),
      ]),
    );
    // Said under the table, never in the status column: a run that ended reads its ending, and what waits is another run.
    const over = rows.filter((r) => r.waitingChildren);
    for (const r of over) console.log(dim(`${r.runId}: ${d.waitingChildrenText(r.waitingChildren)}`));
    if (over.length) console.log(dim('each run that waits is listed under its own id: gnl runs --status suspended'));
  },
};
