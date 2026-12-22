// `withIdempotency` — LLM-aware idempotency for a PLAIN AI SDK loop.
//
// The exactly-once mechanism already lives in durableTool (args-keyed journal records, the
// claim/poll ladder, cross-run windowing). But today it's reached through runDurable/streamDurable's
// full loop. A developer using bare `generateText`/`streamText` + `tools` (NO runDurable) should be
// able to add "the same arguments never run twice" WITHOUT leaving their own loop.
//
// This is a THIN wrapper, not a re-implementation: each tool is passed to `durableTool` with a MINIMAL
// ctx (`{ journal, runId }` — no `blockedAsSentinel`, no guard/limits/replay) and its tool-level
// idempotency fields (`idempotency: 'args'` + `idempotencyWindow` + optional `idempotencyKey`) are set
// so the EXISTING mode/window resolution in durable-tool.ts picks them up unchanged.
//
// HONEST LIMIT (see README): without loop integration, the blocked/retry/approval ladder THROWS in
// standalone mode (there is no sentinel path — durable-tool.ts's `blockedOrThrow` throws when
// `ctx.blockedAsSentinel` is unset). The happy-path dedup + cross-run single-execution work fully;
// crash-recovery / approval gating still require `runDurable`. This layer gives you "the same argument
// never runs twice", not full durability.
import { scopeOf } from './store-scope.js';
import { durableTool } from './durable-tool.js';
import { runKeys, assertJournalGuarantees, type Journal } from './journal.js';
import { identityOf, runIdentity, toolContextFor, UNKNOWN, type Caller } from './run-identity.js';
import { argsHash } from './hash.js';
import type { AnyTool, ToolSet } from './types.js';
import { refuseUnknownNames } from '@gnldev/options';
import { RELEASE_CLAIM_NAMES, WITH_IDEMPOTENCY_NAMES } from './option-names.js';

export interface WithIdempotencyOptions {
  /** The journal that records exactly-once tool outcomes (e.g. `new SqliteStorage(path).runs`, or `new InMemoryJournal()`). */
  journal: Journal;
  /**
   * The dedup window scope. DEFAULT `'cross-run'` — global dedup keyed by arguments, with no runId
   * bookkeeping ("orderId charged once, no matter which call/run it came from"). Use `'run'` to scope
   * dedup to a single `runId` (pass `runId` below).
   */
  window?: 'run' | 'cross-run';
  /**
   * Only meaningful when `window: 'run'` — the run scope for dedup. Defaults to `'ambient'`. In the
   * default `'cross-run'` window the journal key drops the runId prefix entirely, so this is ignored.
   */
  runId?: string;
  /**
   * Optional logical dedup key (e.g. `(_name, args) => (args as any).orderId`). If given, tools dedup
   * by this key instead of the full argument hash — different incidental fields sharing the same
   * logical key collapse to a single execution.
   */
  key?: (toolName: string, args: unknown) => string;
  /**
   * Who these tools act for when a call carries no engine context (`options.gnl`). Absent is
   * `unknown`: such a caller reuses only records an unknown caller made — never a user's.
   */
  caller?: Caller;
}

/**
 * Wrap a ToolSet so duplicate calls with the SAME arguments (or the same logical `key`) execute their
 * side effect only ONCE — in a plain AI SDK loop, without `runDurable`. See `WithIdempotencyOptions`.
 */
export function withIdempotency<T extends ToolSet>(tools: T, opts: WithIdempotencyOptions): T {
  refuseUnknownNames('withIdempotency', opts, WITH_IDEMPOTENCY_NAMES);
  const window: 'run' | 'cross-run' = opts.window ?? 'cross-run';
  // MINIMAL ctx: journal + runId only. No `blockedAsSentinel` → standalone throw semantics (documented
  // honest limit). runId is irrelevant in the cross-run window (the journal key is runId-free), and
  // scopes dedup in the 'run' window.
  const runId = opts.runId ?? 'ambient';
  // The identity is PER CALL: the call's own engine context when it has one, else the configured
  // caller. The owner record the window writes and the identity the tool sees are that one value.
  const ctxFor = (options: unknown) => {
    const called = identityOf(options);
    const identity = called.kind !== 'unknown' ? called : runIdentity(opts.caller ?? UNKNOWN, runId);
    return { journal: opts.journal, runId, noApprovals: true, identity };
  };
  const out: Record<string, AnyTool> = {};
  for (const [name, tool] of Object.entries(tools) as [string, AnyTool][]) {
    if (typeof tool.execute !== 'function') {
      out[name] = tool;
      continue;
    }
    // Set the tool-level idempotency fields the EXISTING durable-tool.ts resolution reads (mode/window
    // are computed there from these fields) — this is the mechanism-conformant way, not a ctx side-channel.
    const configured: AnyTool = { ...tool, idempotency: 'args', idempotencyWindow: window };
    if (opts.key) {
      const keyFn = opts.key;
      configured.idempotencyKey = (args: unknown) => keyFn(name, args);
    }
    out[name] = {
      ...configured,
      execute: (args: unknown, options: unknown) => {
        const ctx = ctxFor(options);
        const wrapped = durableTool(configured, ctx, name) as AnyTool;
        return wrapped.execute!(args, { ...(options as object), gnl: toolContextFor(ctx.identity) });
      },
    };
  }
  return out as T;
}

/**
 * Let a cross-run claim that FAILED be attempted again.
 *
 * A side-effecting tool that threw is deliberately not retried on its own: the failure may have
 * happened after the charge went through, so retrying could double it. That refusal is correct. What
 * was missing is a way back. In the `cross-run` window the claim key carries no runId, so one transient
 * network blip on order o-1 wrote `{status:'failed'}` under a GLOBAL key and every future attempt, in
 * any run, forever, was refused. The error suggested `approvals[<toolCallId>] = true` — unreachable
 * here: `withIdempotency` runs outside runDurable and has no approvals channel, and the toolCallId in
 * the message is a new one each time. The only documented escape was to discard every cross-run dedup
 * record (`purgeCrossRunClaims` today) to fix one of them.
 *
 * This releases exactly one, and only when it FAILED. A succeeded claim is refused rather than
 * released: that record is the exactly-once guarantee itself, and a helper that could delete it would
 * be a double-charge waiting for a tired operator.
 *
 * Pass the same `args` (and the same `key` function, if the tools were configured with one) that the
 * original call used — the claim is addressed by argument hash, so anything else names a different
 * record.
 */
export async function releaseFailedClaim(
  journal: Journal,
  opts: {
    toolName: string;
    args: unknown;
    key?: (toolName: string, args: unknown) => string;
    /** FAZ-3: release a THREAD-window claim (`idempotencyWindow: 'thread'`) — addresses
     *  `xthr:<threadId>:args-…` instead of the cross-run `xrun:args-…` family. */
    threadId?: string;
  },
): Promise<boolean> {
  refuseUnknownNames('releaseFailedClaim', opts, RELEASE_CLAIM_NAMES);
  // CAS, not a delete. The first version read the record, checked it said 'failed', and then deleted —
  // and the gap between those two steps is a double charge: a concurrent retry (a tool marked
  // `idempotent: true`, or one whose recover() hook resolved the failure) can succeed in that window,
  // and the delete then removes a SUCCEEDED claim. Measured: 3 real charges where 2 were correct.
  //
  // putIfMatch closes it because the compare and the write are one operation. If the record moved on
  // while we were deciding, our write loses and we say so instead of destroying the winner's record.
  assertJournalGuarantees(journal, 'releaseFailedClaim');
  const hash = argsHash(opts.key ? opts.key(opts.toolName, opts.args) : opts.args);
  const claimKey = opts.threadId !== undefined
    ? runKeys.toolThread(opts.threadId, opts.toolName, hash)
    : runKeys.toolCrossRun(opts.toolName, hash);
  // The claim is the window's row on the store (B4 S4, W27): released by the store in one transaction, only when it is
  // `failed` as read — a compare and a write in one operation, never a read then a delete.
  const s = await scopeOf(journal, 'releaseFailedClaim');
  const scopeKind = opts.threadId !== undefined ? 'thread' as const : 'org' as const;
  // What the operator's decision is about: the row as read here. A row that is not `failed` is refused as it reads.
  const seen = await s.store.toolCalls.readWindow({ ...s.at, key: { scopeKind, scopeId: opts.threadId ?? '', toolName: opts.toolName, digest: hash } });
  if (seen !== undefined && seen.state !== 'failed') {
    throw new Error(
      `@gnldev/durable: refusing to release '${opts.toolName}' (${claimKey}) — its claim is '${seen.state}', not 'failed'. ` +
      'Releasing a succeeded claim would let the side effect run a second time.',
    );
  }
  const out = await s.store.toolCalls.releaseFailedWindow({
    ...s.at, scopeKind, scopeId: opts.threadId ?? '', toolName: opts.toolName, digest: hash, releasedAt: Date.now(),
  });
  // Read as `failed`, and no longer that row at the release: it moved meanwhile (a retry settled it).
  if (seen !== undefined && out.outcome !== 'released') {
    throw new Error(
      `@gnldev/durable: '${opts.toolName}' (${claimKey}) changed while it was being released — it is no ` +
      'longer the failed record that was read. Re-read it before releasing again; releasing blindly here ' +
      'would discard the outcome of whatever ran in the meantime.',
    );
  }
  if (out.outcome === 'absent') {
    // `false` on its own is overloaded: "nothing was ever claimed" and "you looked in the wrong place" produce the
    // identical silent answer — releasing against the ROOT journal when the tools ran org-scoped, releasing a
    // `window: 'run'` claim, and omitting the `key` function the tools were built with. The key that was looked for is
    // printed, and sibling claims for the same tool are listed: "this tool has claims, none with these arguments" is a
    // different problem from "this tool has none".
    const siblings = out.siblings.slice(0, 5);
    console.warn(
      `@gnldev/durable: releaseFailedClaim found no claim at '${claimKey}' — nothing was released. ` +
      (siblings.length
        ? `This tool DOES have ${out.more || siblings.length === 5 ? '5+' : siblings.length} other claim(s) ` +
          `(${siblings.join(', ')}), so the arguments or the \`key\` function may not match the ones ` +
          'the claim was made with.'
        : 'This tool has no cross-run claims at all in this journal — check that you are using the same ' +
          'journal the tools ran on (an organization-scoped view has its own keys) and that the tool ' +
          "uses idempotencyWindow: 'cross-run' rather than the default per-run window."),
    );
    return false; // nothing claimed — releasing is a no-op, not an error
  }
  if (out.outcome === 'not-failed') {
    throw new Error(
      `@gnldev/durable: refusing to release '${opts.toolName}' (${claimKey}) — its claim is '${out.state}', not 'failed'. ` +
      'Releasing a succeeded claim would let the side effect run a second time.',
    );
  }
  if (out.outcome === 'changed') {
    throw new Error(
      `@gnldev/durable: '${opts.toolName}' (${claimKey}) changed while it was being released — it is no ` +
      'longer the failed record that was read. Re-read it before releasing again; releasing blindly here ' +
      'would discard the outcome of whatever ran in the meantime.',
    );
  }
  return true;
}
