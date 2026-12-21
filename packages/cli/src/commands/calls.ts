// `gnl calls recover` (IN9; design "recover a call of an ended run"): a call-mode call that was executing or in doubt
// when its run reached a FINAL ending, whose holder is not alive, so that no pass of the run will ever settle it. The
// tool's recover() is asked outside any pass; for a tool without one, the operator's own verdict (`--ran`, or
// `--not-run --yes`) is written the same way. "It did not run" is refused while the call's holder is alive, as a
// person's answer is. A run still going on is not this command's: its calls are answered with `gnl pending`.
// `--claim` (ruling NR4): a claim kept `erased` after its run was deleted while the call was in flight has no call row
// left; it is named by its key as the store holds it (kind, scope, tool, key_hash: the plain digest is never stored),
// which `gnl pending` prints whole, and only the operator's verdict is written on it.
import type * as Durable from '@gnldev/durable';
import type { Journal } from '@gnldev/durable';
import type { Command } from './types.js';
import { flag, flagBool, strictFlags } from '../args.js';
import { loadConfig, type GnlDevConfig } from '../config.js';
import { getJournal } from '../journal-util.js';
import { loadDurable, projectDirOf } from '../runtime.js';
import { green, yellow } from '../ansi.js';

const USAGE = 'gnl calls recover <runId> <toolCallId> [--org <id>] [--ran [--note <text>] | --not-run --yes] [--config gnl.config.ts]\n'
  + '       gnl calls recover --claim <dup|xid|sem> <scopeKind> <scopeId> <toolName> <keyHash> [--org <id>] (--ran | --not-run --yes) [--config gnl.config.ts]\n'
  + '         (an erased claim takes only your verdict: the tool\'s recover() is not asked, since the call\'s input and idempotency key went with its erased run)';

/** The tool the run's agent declares under the call's name (its recover(), if it has one). */
function toolOf(config: GnlDevConfig, agent: string | undefined, toolName: string | undefined): { recover?: (input: unknown, o: { idempotencyKey: string; toolCallId: string }) => Promise<unknown> } | undefined {
  const tools = agent ? (config.agents?.[agent] as { tools?: unknown } | undefined)?.tools : undefined;
  return tools && typeof tools === 'object' && toolName ? (tools as Record<string, never>)[toolName] : undefined;
}

/** What each answer of the store means, in one sentence. */
const SAID: Record<string, string> = {
  'no-run': 'there is no such run — nothing was written',
  'no-call': 'the run has no call with this id — nothing was written',
  'not-ended': 'the run has not ended — answer its calls with `gnl pending` (nothing was written)',
  'windowed': 'the call ran under an idempotency window: its record is the window\'s, not this run\'s, and is not recovered here (nothing was written)',
  'not-open': 'the call is neither executing nor waiting on its outcome — nothing to recover (nothing was written)',
  'no-question': 'the call has no open outcome question — nothing was written',
  'still-running': 'its holder\'s process is alive (its body may still be running) — "it did not run" is not taken; nothing was written',
  'moved': 'the call changed while it was answered — nothing was written; run the command again',
  'unknown': 'no verdict: the tool has no recover(), or it could not tell — nothing was written. Give yours with --ran, or --not-run --yes',
};

/** A word as a shell reads it back: bare when it is plain, else single-quoted. */
const shellWord = (w: string) => (/^[\w.:@\/+=-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`);

/** The exact `gnl calls recover --claim` line for an erased claim (`gnl pending` prints it). */
export function recoverClaimLine(c: { scope?: string; kind: string; scopeKind: string; scopeId: string; toolName: string; keyHash: string }): string {
  return `gnl calls recover --claim ${[c.kind, c.scopeKind, c.scopeId, c.toolName, c.keyHash].map(shellWord).join(' ')}${c.scope !== undefined ? ` --org ${shellWord(c.scope)}` : ''} (--ran | --not-run --yes)`;
}

/** What each answer of the store means for an erased claim (`--claim`). */
const SAID_CLAIM: Record<string, string> = {
  'no-claim': 'there is no claim under this key (an earlier "it did not run" or the person\'s erasure removed it) — nothing was written',
  'not-erased': 'the claim is not kept erased: its call is still there — recover the call by its run and id (nothing was written)',
  'settled': 'succeeded, output erased: the claim already holds a success — nothing was written',
  'still-running': 'the holder the claim kept is alive (its body may still be running) — "it did not run" is not taken; nothing was written',
};

async function recoverClaim(configPath: string, key: Durable.ErasedClaimKey, opts: { org?: string; ran: boolean; notRun: boolean; yes: boolean }): Promise<void> {
  if (!opts.ran && !opts.notRun) throw new Error('gnl calls recover --claim: give your verdict with --ran, or --not-run --yes (the tool\'s recover() is not asked: the call\'s input went with its run). Nothing was read or written.');
  const config = await loadConfig(configPath);
  try {
    const d = await loadDurable(projectDirOf(configPath));
    if (typeof d.recoverErasedClaim !== 'function') throw new Error("gnl calls recover --claim: this project's @gnldev/durable is older than the CLI — it has no recoverErasedClaim(). Upgrade @gnldev/durable.");
    if (opts.notRun && !opts.yes) {
      const sentence = typeof d.DID_NOT_RUN_CONFIRMATION === 'string' ? d.DID_NOT_RUN_CONFIRMATION : '';
      throw new Error(`gnl calls recover --claim --not-run: ${sentence} To answer "it did not run" for this claim, add --yes.`);
    }
    const journal = getJournal(config, d) as unknown as Journal;
    const release = await establishLiveness(config, d, journal);
    try {
      const r = await d.recoverErasedClaim(journal, { ...(opts.org !== undefined ? { scope: opts.org } : {}), key }, { ran: opts.ran });
      const named = `${key.kind} ${key.scopeKind}:${key.scopeId} ${key.toolName} ${key.keyHash}`;
      if (r === 'ran' || r === 'not-run') {
        console.log(`${green('✓')} claim ${named}: recorded as ${r === 'ran' ? 'done (succeeded, output erased)' : 'not done (removed: the next caller runs it)'} (declared by ${process.env.USER ?? 'operator'})`);
        return;
      }
      console.error(yellow(`gnl calls recover --claim: ${named}: ${SAID_CLAIM[r] ?? r}`));
      process.exitCode = 1;
    } finally { await release(); }
  } finally {
    await (config.storage as { close?: () => Promise<void> } | undefined)?.close?.().catch(() => {});
  }
}

async function recover(configPath: string, runId: string, toolCallId: string, opts: { org?: string; ran: boolean; notRun: boolean; yes: boolean; note?: string }): Promise<void> {
  const config = await loadConfig(configPath);
  try {
    const d = await loadDurable(projectDirOf(configPath));
    if (typeof d.recoverEndedRunCall !== 'function') throw new Error("gnl calls recover: this project's @gnldev/durable is older than the CLI — it has no recoverEndedRunCall(). Upgrade @gnldev/durable.");
    if (opts.notRun && !opts.yes) {
      const sentence = typeof d.DID_NOT_RUN_CONFIRMATION === 'string' ? d.DID_NOT_RUN_CONFIRMATION : '';
      throw new Error(`gnl calls recover --not-run: ${sentence} To answer "it did not run" for ${runId} ${toolCallId}, add --yes.`);
    }
    const journal = getJournal(config, d) as unknown as Journal;
    const release = await establishLiveness(config, d, journal);
    try {
      const by = process.env.USER ?? 'operator';
      const operator = opts.ran ? { ran: true, by, ...(opts.note ? { note: opts.note } : {}) } : opts.notRun ? { ran: false, by, ...(opts.note ? { note: opts.note } : {}) } : undefined;
      // The tool is the run's agent's (its run row's), by the call's name: its recover() is asked unless you gave a verdict.
      const toolFor = (c: { agent?: string; toolName: string }) => toolOf(config, c.agent, c.toolName);
      const r = await d.recoverEndedRunCall(journal, { ...(opts.org !== undefined ? { scope: opts.org } : {}), runId, toolCallId }, operator ? { operator } : { toolOf: toolFor });
      if (r === 'ran' || r === 'not-run') {
        console.log(`${green('✓')} ${runId} ${toolCallId}: recorded as ${r === 'ran' ? 'done' : 'not done'}${operator ? ` (declared by ${by})` : ' (by the tool\'s recover())'}`);
        return;
      }
      console.error(yellow(`gnl calls recover: ${runId} ${toolCallId}: ${SAID[r] ?? r}`));
      process.exitCode = 1;
    } finally { await release(); }
  } finally {
    await (config.storage as { close?: () => Promise<void> } | undefined)?.close?.().catch(() => {});
  }
}

/** This process's liveness for the store (as `gnl pending` establishes it), ended by the returned function. */
async function establishLiveness(config: GnlDevConfig, d: typeof Durable, journal: Journal): Promise<() => Promise<void>> {
  const storage = config.storage as { processLiveness?: () => Durable.ProcessLiveness | undefined | Promise<Durable.ProcessLiveness | undefined> } | undefined;
  const live = d.livenessFor(journal) ? undefined
    : await d.storeLiveness(journal, { own: () => storage?.processLiveness?.() }).catch(() => undefined);
  return async () => {
    if (live) {
      d.unbindLiveness(journal);
      await live.close().catch(() => {});
    }
  };
}

export const callsCommand: Command = {
  name: 'calls',
  group: 'operate',
  summary: 'Recover a call of an ended run: the tool\'s recover(), or your own verdict, written as its outcome',
  usage: USAGE,
  async run(ctx) {
    const argv = strictFlags('calls', ctx.argv, { value: ['config', 'org', 'note'], bool: ['ran', 'not-run', 'yes', 'claim'] });
    const positional = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && ['--config', '--org', '--note'].includes(argv[i - 1]!)));
    const ran = flagBool(argv, 'ran');
    const notRun = flagBool(argv, 'not-run');
    if (ran && notRun) throw new Error('gnl calls recover: --ran and --not-run are two answers — give one. Nothing was read or written.');
    const org = flag(argv, 'org');
    const note = flag(argv, 'note');
    if (flagBool(argv, 'claim')) {
      const [sub, kind, scopeKind, scopeId, toolName, keyHash, ...rest] = positional;
      if (sub !== 'recover' || !kind || !scopeKind || !scopeId || !toolName || !keyHash || rest.length) throw new Error(`gnl calls: ${USAGE}`);
      if (note !== undefined) throw new Error('gnl calls recover --claim: --note has nowhere to be kept on an erased claim. Nothing was read or written.');
      return recoverClaim(flag(argv, 'config') ?? 'gnl.config.ts', { kind, scopeKind, scopeId, toolName, keyHash } as Durable.ErasedClaimKey, { ...(org !== undefined ? { org } : {}), ran, notRun, yes: flagBool(argv, 'yes') });
    }
    const [sub, runId, toolCallId] = positional;
    if (sub !== 'recover' || !runId || !toolCallId) throw new Error(`gnl calls: ${USAGE}`);
    return recover(flag(argv, 'config') ?? 'gnl.config.ts', runId, toolCallId, { ...(org !== undefined ? { org } : {}), ran, notRun, yes: flagBool(argv, 'yes'), ...(note !== undefined ? { note } : {}) });
  },
};
