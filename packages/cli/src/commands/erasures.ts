// gnl erasures — what the store keeps of an erasure:
//   gnl erasures find <id> [--org <org>]   the receipts of the erasures of the person `<id>` in the organization
//                                          (`--org ''` or no `--org`: a person with no organization). The id is never
//                                          stored: it is found by its keyed digest under every key this process knows.
//                                          A receipt prints who asked, when, and the counts; its key id when it is not
//                                          a key this process knows.
// Core logic is a pure function of (config, durable modules, options) → data, as `gnl runs`.
import type * as Durable from '@gnldev/durable';
import type { Command } from './types.js';
import { flag, flagBool, positionals } from '../args.js';
import { loadConfig } from '../config.js';
import type { GnlDevConfig } from '../config.js';
import { portJournal } from '../journal-util.js';
import { loadDurable, projectDirOf } from '../runtime.js';

/** `gnl erasures find <id>`: the receipts, oldest erasure first as the store lists them. */
export async function findErasuresCore(config: GnlDevConfig, d: typeof Durable, id: string, orgId?: string): Promise<Durable.ErasureReceipt[]> {
  if (typeof id !== 'string' || id === '') throw new Error('gnl erasures find needs the id of the person, as it was erased.');
  if (typeof d.findErasures !== 'function') {
    throw new Error("gnl: this project's @gnldev/durable keeps no erasure receipts (an older release) — upgrade @gnldev/durable to use `gnl erasures`.");
  }
  return d.findErasures(portJournal(config, d), id, orgId !== undefined && orgId !== '' ? { orgId } : {});
}

const when = (ms: number) => new Date(ms).toISOString();

export const erasuresCommand: Command = {
  name: 'erasures',
  group: 'operate',
  summary: 'Erasure receipts: was this person erased, when, and by whom',
  usage: "gnl erasures find <id> [--org <org>] [--json] [--config gnl.config.ts]",
  async run(ctx) {
    const [sub, id] = positionals(ctx.argv, ['config', 'org']);
    const json = flagBool(ctx.argv, 'json');
    const configPath = flag(ctx.argv, 'config') ?? 'gnl.config.ts';
    const org = flag(ctx.argv, 'org');
    if (sub !== 'find') throw new Error(`unknown subcommand '${sub ?? ''}' — expected find`);
    if (id === undefined) throw new Error('usage: gnl erasures find <id> [--org <org>]');
    const config = await loadConfig(configPath);
    const d = await loadDurable(projectDirOf(configPath));
    const receipts = await findErasuresCore(config, d, id, org);
    if (json) { console.log(JSON.stringify({ receipts })); return; }
    const where = org ? `organization '${org}'` : 'the root (no organization)';
    if (!receipts.length) {
      console.log(`No erasure of this id in ${where} under any key this process knows.`);
      return;
    }
    console.log(`${receipts.length} erasure(s) of this id in ${where}:`);
    for (const r of receipts) {
      console.log(`  ${r.erasureId}${r.orgId !== (org ?? '') ? ` (the root's, before the organization adopted it)` : ''}`);
      console.log(`    requested ${when(r.requestedAt)}, finished ${when(r.finishedAt)}, by ${r.erasedBy || '(not named)'}`);
      console.log(`    counts ${JSON.stringify(r.counts)}`);
      if (!r.keyKnown) console.log(`    its digest names key ${r.keyId}, which this process does not have: configure that key to match the id against it.`);
    }
  },
};
