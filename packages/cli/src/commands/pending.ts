// `gnl pending` — what the store still has in hand, before a shutdown or an upgrade (Karar 2.2).
//
// A workflow's side-effect step in doubt is asked in the same words, whatever its run reads; "it happened" carries what the
// step returned, because the next step reads it. One of a run that has ended does not block.
// Three groups (@gnldev/durable pendingWork): calls in doubt and running work BLOCK; runs awaiting an
// approval do not. A call in doubt is put to its tool's recover() first, with the key it carried; what
// that cannot answer, a person decides — in a terminal: it happened, or it did not (any call in doubt, a failed one too). An approval given before the call ran is not that answer. Without one nothing is asked: the list is
// printed and the exit code says whether something blocks (2), so a deploy script can stop on it.
// The list is read again after every decision; nothing is decided on a list that may have moved.
// "It did not run" runs the work again, so it is confirmed first with @gnldev/durable's one sentence (AM2) — in a
// terminal by a second choice, without one (`--not-done <call key>`) by `--yes`, or refused with that sentence.
import type * as Durable from '@gnldev/durable';
import type { Journal, InDoubtCall, InDoubtStep, PendingWork, RunningWork, AwaitingApproval } from '@gnldev/durable';
import type { Command } from './types.js';
import { flag, flagBool, strictFlags } from '../args.js';
import { loadConfig, type GnlDevConfig } from '../config.js';
import { getJournal, parseDuration } from '../journal-util.js';
import { loadDurable, projectDirOf } from '../runtime.js';
import { selectPrompt } from '../prompt.js';
import { bold, dim, green, yellow } from '../ansi.js';
import { resumeRunCore } from './resume.js';
import { recoverClaimLine } from './calls.js';

/** The exit code while something blocks — a deploy script stops on it. */
export const PENDING_BLOCKS_EXIT = 2;
const WAIT_POLL_MS = 250;
/**
 * How long `--wait` waits for running work when `--timeout` is not given. A frozen holder (SIGSTOP, a
 * paused VM) is alive to every liveness and makes no progress; without a bound a deploy script waited
 * for it forever. Ten minutes is above a long agent run and well below a CI job's own limit.
 */
export const DEFAULT_WAIT_TIMEOUT = '10m';
/** How often `--wait` says it is still waiting (it reads the store every WAIT_POLL_MS). */
export const WAIT_PROGRESS_EVERY_MS = 15_000;

/** `--wait` and `--timeout <dur>` as `gnl pending` and `gnl upgrade` read them: the syntax of `gnl sweep --older-than`. */
export function waitOptionsOf(argv: string[]): { wait: boolean; timeoutMs: number; timeout: string } {
  const timeout = flag(argv, 'timeout') ?? DEFAULT_WAIT_TIMEOUT;
  return { wait: flagBool(argv, 'wait'), timeoutMs: parseDuration(timeout), timeout };
}

/** A duration as a person reads it back: the largest unit that divides it ('10m', '45s', '90m'). */
function durationText(ms: number): string {
  for (const [u, n] of [['d', 86_400_000], ['h', 3_600_000], ['m', 60_000], ['s', 1000]] as const) if (ms >= n && ms % n === 0) return `${ms / n}${u}`;
  return `${ms}ms`;
}

const where = (i: { scope?: string; runId: string }) => (i.scope !== undefined ? `${i.scope}/${i.runId}` : i.runId);
const callName = (c: InDoubtCall) => `${c.toolName ?? '?'}${c.toolCallId ? ` [${c.toolCallId}]` : ''}`;

const ended = (s: InDoubtStep) => s.runStatus === 'failed' || s.runStatus === 'canceled';
const stepName = (s: InDoubtStep) => `${s.workflow !== undefined ? `${s.workflow} ` : ''}step '${s.step}'`;
/** What a recorded answer leaves to do, by the run's status. */
const afterAnswer = (s: InDoubtStep) => (s.runStatus === 'failed' ? 'the run is still failed: start it again with the same runId'
  : s.runStatus === 'canceled' ? 'the run stays canceled' : 'the run goes on when it is resumed');

/** `inform`: the list as information, once nothing waits for it (`gnl upgrade`): no group is said to block. */
function render(p: PendingWork, notes: string[], inform = false): string[] {
  const blocks = inform ? '' : ' — blocks';
  const out: string[] = [];
  if (p.inDoubt.length) {
    out.push(bold(`in doubt${blocks}`) + dim('  a side-effecting call stopped without an outcome; its effect may have happened'));
    for (const c of p.inDoubt) out.push(`  ${where(c)}  ${callName(c)}  ${dim(`${c.status}, attempt ${c.attempts}${c.idempotencyKey ? `, key ${c.idempotencyKey}` : ''}`)}`);
  }
  const steps = p.stepsInDoubt ?? [];
  for (const [list, title] of [[steps.filter((s) => !ended(s)), `workflow steps in doubt${blocks}`], [steps.filter(ended), `workflow steps in doubt, their run has ended${inform ? '' : ' — do not block'}`]] as const) {
    if (!list.length) continue;
    out.push(bold(title) + dim('  a side-effect step stopped without an outcome; its effect may have happened'));
    for (const s of list) {
      out.push(`  ${where(s)}  ${stepName(s)}  ${dim(`${s.status}, run ${s.runStatus}, since ${new Date(s.since).toISOString()}, key ${s.idempotencyKey}`)}`);
      if (s.message) out.push(dim(`    ${s.message}`));
    }
    out.push(dim('    answer it in a terminal (gnl pending), with --happened <key> --output <json> or --not-done <key> --yes; a step with recover() answers itself'));
  }
  const erased = p.erasedClaims ?? [];
  if (erased.length) {
    out.push(bold('erased claims in doubt — do not block') + dim('  a call was in flight when its run was deleted; only your verdict settles it'));
    for (const c of erased) {
      out.push(`  ${c.scope !== undefined ? `${c.scope}/` : ''}${c.toolName}  ${dim(`${c.kind} ${c.scopeKind}:${c.scopeId}${c.runId ? `, run ${c.runId}` : ''}${c.holderAlive ? ', its holder is alive: "it did not run" is refused until it ends' : ''}`)}`);
      out.push(`    ${recoverClaimLine(c)}`);
    }
  }
  if (p.running.length) {
    out.push(bold(`running${blocks}`) + dim('  a live process is executing it'));
    for (const r of p.running) {
      const who = [r.holder !== undefined ? `held by ${r.holder}` : '', r.since !== undefined ? `since ${new Date(r.since).toISOString()}` : ''].filter(Boolean).join(', ');
      out.push(`  ${where(r)}  ${dim(r.what)}${who ? dim(`  (${who})`) : ''}`);
    }
  }
  if (p.awaitingApproval.length) {
    out.push(bold('awaiting approval — does not block') + dim('  the next version asks the same question'));
    for (const a of p.awaitingApproval) out.push(`  ${where(a)}${a.toolName ? `  ${a.toolName}${a.toolCallId ? ` [${a.toolCallId}]` : ''}` : ''}${a.startedBy ? dim(`  (started by ${a.startedBy.runId}, which has already ${a.startedBy.status === 'canceled' ? 'been canceled' : a.startedBy.status}${a.startedBy.status === 'failed' ? ': it reads the result only if it is started again' : ': the answer does not change its result'})`) : ''}`);
  }
  out.push(...notes);
  if (!p.blocking) out.push(green('nothing blocks a shutdown or an upgrade'));
  return out;
}

const toolOf = (config: GnlDevConfig, c: InDoubtCall): { recover?: (input: unknown, o: { idempotencyKey: string; toolCallId: string }) => Promise<unknown> } | undefined => {
  const tools = c.agent ? (config.agents?.[c.agent] as { tools?: unknown } | undefined)?.tools : undefined;
  return tools && typeof tools === 'object' && c.toolName ? (tools as Record<string, never>)[c.toolName] : undefined;
};

export interface SettleOptions {
  /** Ask a person (a terminal). Without, nothing is asked. */
  interactive: boolean;
  /** Wait while only running work blocks. */
  wait: boolean;
  /** How long to wait (`--timeout`); when it passes, the list is returned as it stands, `timedOut`. Default 10m. */
  timeoutMs?: number;
  /** @internal — tests move time themselves. */
  clock?: { now(): number; sleep(ms: number): Promise<void> };
  /** Print nothing (a caller that prints the result itself). */
  quiet?: boolean;
  /**
   * LIST ONLY (`gnl upgrade`, once no step of it waits for the work): nothing is asked, of a person or of a recover(),
   * nothing is waited for and nothing is written.
   */
  inform?: boolean;
}

/**
 * The flow `gnl pending` and `gnl upgrade` share: list, ask recover() about every call in doubt, let a
 * person decide what remains (interactive), wait for running work (`wait`), list again. Returns the
 * last list read — `blocking` is whether the shutdown or upgrade may go ahead.
 */
export async function settlePending(config: GnlDevConfig, d: typeof Durable, opts: SettleOptions): Promise<PendingWork & { timedOut?: true }> {
  if (typeof d.pendingWork !== 'function') throw new Error("gnl pending: this project's @gnldev/durable is older than the CLI — it has no pendingWork(). Upgrade @gnldev/durable.");
  const journal = getJournal(config, d) as unknown as Journal;
  const release = await establishLiveness(config, d, journal);
  const log = (l: string) => { if (!opts.quiet) console.log(l); };
  const notes: string[] = [];
  const idOf = (c: InDoubtCall) => `${where(c)}#${c.key}`;
  const leftToItsVersion = new Set<string>(); // a person chose: the version that started it finishes it — blocks
  const safeToRerun = new Set<string>(); // recover() said it never happened — the run re-runs it — does not block
  const clock = opts.clock ?? { now: () => Date.now(), sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) };
  const timeoutMs = opts.timeoutMs ?? parseDuration(DEFAULT_WAIT_TIMEOUT);
  const waitStarted = clock.now();
  let saidAt: number | undefined;
  let timedOut = false;
  try {
    for (;;) {
      const p = await d.pendingWork(journal);
      if (opts.inform) {
        if (!opts.quiet) for (const l of render(p, notes, true)) console.log(l);
        return p;
      }
      let acted = false;
      for (const c of p.inDoubt) {
        const id = idOf(c);
        if (leftToItsVersion.has(id) || safeToRerun.has(id)) continue;
        const r = await d.recoverInDoubt(journal, c, toolOf(config, c));
        if (r === 'happened') { notes.push(`${green('✓')} ${where(c)} ${callName(c)}: recover() found the effect — recorded as its result`); acted = true; continue; }
        if (r === 'moved') { acted = true; continue; }
        // Refused: the store knows its holder's process is alive — its body is running, no answer is taken (AI4, AI6).
        // It stays listed and blocks; a person is not asked a question whose answer would be refused too.
        if (r === false) continue;
        if (r === 'not-happened') { notes.push(`${green('✓')} ${where(c)} ${callName(c)}: recover() says it never happened — the run re-runs it, safely`); safeToRerun.add(id); continue; }
        if (!opts.interactive) continue;
        const choice = await selectPrompt([
          { id: 'done', label: 'It happened — record it as done', hint: 'your declaration is recorded with the result' },
          // For every call in doubt, one whose body threw included (AR1): a person who checked the outside system
          // and knows it did not happen can say so; the confirmation below is asked either way.
          { id: 'not-done', label: 'It did not happen — run it again', hint: `attempt ${c.attempts + 1}; if it dies too, you are asked again` },
          { id: 'cancel', label: 'Cancel the run' },
          { id: 'keep', label: 'Leave it — finish it with the version that started it', hint: 'the shutdown or upgrade waits' },
        // Starts on "Leave it" (K-12 AT1/AT4): Enter pressed without moving writes nothing — no answer is recorded blind,
        // whether or not the terminal is tall enough to show the choices. "It happened" means the work is never done again.
        ], { title: `${where(c)} ${callName(c)} — in doubt (${c.status}, attempt ${c.attempts})`, initial: 'keep' });
        if (choice === 'done') {
          const by = process.env.USER ?? 'operator';
          if (await d.declareInDoubtDone(journal, c, { by })) notes.push(`${green('✓')} ${where(c)} ${callName(c)}: recorded as done (declared by ${by})`);
          acted = true;
        } else if (choice === 'not-done') {
          const by = process.env.USER ?? 'operator';
          if (typeof d.declareInDoubtNotDone !== 'function') throw new Error("gnl pending: this project's @gnldev/durable is older than the CLI — it has no declareInDoubtNotDone(). Upgrade @gnldev/durable.");
          // Asked to confirm first (AM2): a wrong "it did not run" does the work a second time. Declined: nothing is
          // written, the call stays unanswered and blocks — as "leave it".
          const sure = await selectPrompt([
            { id: 'confirm', label: 'Yes — it did not happen: run it again' },
            { id: 'keep', label: 'No — leave it unanswered', hint: 'the work waits and is not lost; the shutdown or upgrade waits' },
          ], { title: confirmationOf(d), initial: 'keep' });
          if (sure !== 'confirm') { leftToItsVersion.add(id); continue; }
          if (await d.declareInDoubtNotDone(journal, c, { by })) notes.push(`${green('✓')} ${where(c)} ${callName(c)}: recorded as not done (declared by ${by}) — the run runs it again when it continues`);
          acted = true;
        } else if (choice === 'cancel') {
          const out = await d.cancelPendingRun(journal, c, 'canceled by an operator (gnl pending)');
          notes.push(out.canceled ? `${yellow('•')} ${where(c)}: canceled` : `${yellow('•')} ${where(c)}: had already ${out.ended} — nothing was changed`);
          acted = true;
        } else {
          leftToItsVersion.add(id);
        }
      }
      if (opts.interactive) {
        for (const s of p.stepsInDoubt ?? []) {
          const id = `step ${where(s)}#${s.stepKey}`;
          if (leftToItsVersion.has(id)) continue;
          const choice = await selectPrompt([
            { id: 'done', label: 'It happened — record what it returned', hint: 'the next step reads it' },
            { id: 'not-done', label: ended(s) ? 'It did not happen' : 'It did not happen — run it again', ...(ended(s) ? { hint: afterAnswer(s) } : {}) },
            ...(s.runStatus === 'canceled' ? [] : [{ id: 'cancel', label: s.runStatus === 'failed' ? 'Cancel the run for good' : 'Cancel the run' }]),
            { id: 'keep', label: 'Leave it unanswered', hint: ended(s) ? 'it stays listed and blocks nothing' : 'the shutdown or upgrade waits' },
          ], { title: `${where(s)} ${stepName(s)} — in doubt (${s.status}, run ${s.runStatus}, key ${s.idempotencyKey})${s.message ? `: ${s.message}` : ''}`, initial: 'keep' });
          if (choice === 'cancel') {
            const out = await d.cancelPendingRun(journal, s, 'canceled by an operator (gnl pending)');
            notes.push(out.canceled ? `${yellow('•')} ${where(s)}: canceled` : `${yellow('•')} ${where(s)}: had already ${out.ended} — nothing was changed`);
            acted = true;
            continue;
          }
          let verdict: Parameters<typeof d.resolveStepInDoubt>[2] | undefined;
          if (choice === 'done') {
            const said = outputOf(await askLine('What did it return? JSON, the next step reads it (null for nothing): '));
            if ('problem' in said) notes.push(`${yellow('•')} ${where(s)} ${stepName(s)}: ${said.problem} — nothing was recorded`);
            else verdict = { kind: 'landed', output: said.output };
          } else if (choice === 'not-done') {
            const sure = await selectPrompt([
              { id: 'confirm', label: 'Yes — it did not happen' },
              { id: 'keep', label: 'No — leave it unanswered', hint: 'the work waits and is not lost' },
            ], { title: confirmationOf(d), initial: 'keep' });
            if (sure === 'confirm') verdict = { kind: 'never-fired' };
          }
          leftToItsVersion.add(id); // asked once: unanswered, it stays as it is
          if (!verdict) continue;
          notes.push(stepAnswerLine(s, verdict.kind, await d.resolveStepInDoubt(journal, s, verdict)));
          acted = true;
        }
        for (const r of p.running) {
          const choice = await selectPrompt([
            { id: 'wait', label: 'Wait for it' },
            { id: 'cancel', label: 'Cancel the run', hint: 'it stops at its next step or tool' },
          ], { title: `${where(r)} — ${r.what}` });
          if (choice === 'cancel') {
            const out = await d.cancelPendingRun(journal, r, 'canceled by an operator (gnl pending)');
            if (!out.canceled) notes.push(`${yellow('•')} ${where(r)}: had already ${out.ended} — nothing was changed`);
            acted = true;
          }
        }
        for (const a of p.awaitingApproval) {
          if (!a.agent || !a.toolCallId) continue;
          const choice = await selectPrompt([
            { id: 'keep', label: 'Leave it waiting' },
            { id: 'reject', label: 'Reject it', hint: 'the run continues with the refusal' },
          ], { title: `${where(a)} ${a.toolName ?? ''} — awaiting approval` });
          if (choice === 'reject') { await resumeRunCore(config, d, a.runId, a.agent, { approvals: { [a.toolCallId]: false } }); acted = true; }
        }
      }
      if (acted) continue; // read again: a decision is never made on a list that may have moved
      // Blocking is what is left after recover() and the person: a call left to its version blocks.
      const settled: PendingWork = { ...p, inDoubt: p.inDoubt.filter((c) => !safeToRerun.has(idOf(c))) };
      const blockingSteps = (settled.stepsInDoubt ?? []).some((s) => !ended(s));
      settled.blocking = settled.inDoubt.length > 0 || settled.running.length > 0 || blockingSteps;
      const onlyRunning = settled.inDoubt.length === 0 && !blockingSteps && settled.running.length > 0;
      if (opts.wait && onlyRunning) {
        const now = clock.now();
        if (now - waitStarted < timeoutMs) {
          // Said when the wait starts and then every WAIT_PROGRESS_EVERY_MS — not at every read of the store.
          if (saidAt === undefined || now - saidAt >= WAIT_PROGRESS_EVERY_MS) {
            saidAt = now;
            log(dim(`waiting for ${settled.running.length} running…`));
          }
          await clock.sleep(Math.min(WAIT_POLL_MS, timeoutMs - (now - waitStarted)));
          continue;
        }
        // The bound passed: the list as it stands, blocking — the answer of the same call without --wait.
        timedOut = true;
        notes.push(yellow(`still running after ${durationText(timeoutMs)} (above). Nothing was canceled. Wait longer: --timeout 1h — or decide it in a terminal: gnl pending`));
      }
      if (!opts.quiet) for (const l of render(settled, notes)) console.log(l);
      return timedOut ? { ...settled, timedOut: true } : settled;
    }
  } finally {
    await release();
  }
}

/**
 * Whether a holder is alive is asked of its process — the store's liveness, as every process asks it. One per store
 * (process-liveness.ts): made here only when nothing answers for this store yet, and ended by the returned function.
 * When the store offers one and none could be established (a transaction-mode pooler URL, a session that could not be
 * opened), a holder whose claim is old is read as dead even if its process is alive: said ONCE, on stderr — so it never
 * mixes into a `--json` answer on stdout — on every path of this command, before the list or the answer (AR3, AS2).
 * Nothing is refused.
 */
async function establishLiveness(config: GnlDevConfig, d: typeof Durable, journal: Journal): Promise<() => Promise<void>> {
  const storage = config.storage as { processLiveness?: () => Durable.ProcessLiveness | undefined | Promise<Durable.ProcessLiveness | undefined> } | undefined;
  const live = d.livenessFor(journal) ? undefined
    : await d.storeLiveness(journal, { own: () => storage?.processLiveness?.() }).catch(() => undefined);
  if (typeof storage?.processLiveness === 'function' && d.livenessFor(journal) === undefined) {
    console.error(yellow('note: this tool could not establish process liveness for the store (a transaction-mode pooler URL, or a session that could not be opened), so a holder whose claim is old is read as dead even if its process is alive. Check the outside system before answering "it did not run", or give gnl.config a direct database URL.'));
  }
  return async () => {
    if (live) {
      d.unbindLiveness(journal);
      await live.close().catch(() => {});
    }
  };
}

/** The sentence shown before "it did not run" is taken (AM2): @gnldev/durable's, the one place it lives. */
function confirmationOf(d: typeof Durable): string {
  if (typeof d.DID_NOT_RUN_CONFIRMATION !== 'string') throw new Error("gnl pending: this project's @gnldev/durable is older than the CLI — it has no DID_NOT_RUN_CONFIRMATION. Upgrade @gnldev/durable.");
  return d.DID_NOT_RUN_CONFIRMATION;
}

/** The output a person typed or passed for "it happened": JSON, said on purpose (`null`: the step returned nothing). */
function outputOf(text: string): { output: unknown } | { problem: string } {
  if (!text.trim()) return { problem: '"it happened" needs what the step returned: JSON, or null when it returned nothing' };
  try { return { output: JSON.parse(text) as unknown }; } catch { return { problem: `'${text.trim().slice(0, 60)}' is not JSON (a text goes in quotes: "sent")` }; }
}

async function askLine(question: string): Promise<string> {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return await rl.question(question); } finally { rl.close(); }
}

const stepAnswerLine = (s: InDoubtStep, verdict: 'landed' | 'never-fired', written: boolean) => (written
  ? `${green('✓')} ${where(s)} ${stepName(s)}: recorded as ${verdict === 'landed' ? 'done, with its output' : 'not done'} — ${afterAnswer(s)}`
  : `${yellow('•')} ${where(s)} ${stepName(s)}: not taken — the step changed since it was listed, or its claim may still be at work`);

/** One step in doubt by its key (`--happened`, `--not-done`), answered; false when no such step is in doubt now. */
async function answerStep(d: typeof Durable, journal: Journal, key: string, verdict: Parameters<typeof d.resolveStepInDoubt>[2]): Promise<boolean> {
  const all = ((await d.pendingWork(journal)).stepsInDoubt ?? []).filter((x) => x.idempotencyKey === key || (x.scope !== undefined && `${x.scope}/${x.idempotencyKey}` === key));
  if (all.length > 1) throw new Error(`gnl pending: ${key} is in doubt in more than one organization (${all.map((x) => x.scope ?? 'the root').join(', ')}) — name it as <organization>/${key}. Nothing was answered.`);
  const s = all[0];
  if (!s) return false;
  const written = await d.resolveStepInDoubt(journal, s, verdict);
  if (!written) throw new Error(`gnl pending: the answer for ${key} was not taken — the step changed since it was listed, or its claim may still be at work. Nothing was written. See it again with: gnl pending`);
  console.log(stepAnswerLine(s, verdict.kind, written));
  return true;
}

/** `gnl pending --happened <step key> --output <json>`: "it happened" for one workflow step in doubt, without a terminal. */
async function answerHappened(configPath: string, key: string, output: string | undefined): Promise<void> {
  const said = outputOf(output ?? '');
  if ('problem' in said) throw new Error(`gnl pending --happened: ${said.problem}. Give --output '<json>'. Nothing was answered.`);
  const config = await loadConfig(configPath);
  try {
    const d = await loadDurable(projectDirOf(configPath));
    if (typeof d.resolveStepInDoubt !== 'function') throw new Error("gnl pending: this project's @gnldev/durable is older than the CLI — it has no resolveStepInDoubt(). Upgrade @gnldev/durable.");
    if (!(await answerStep(d, getJournal(config, d) as unknown as Journal, key, { kind: 'landed', output: said.output }))) throw new Error(`gnl pending --happened: ${key} is not a workflow step in doubt now — nothing was answered. See them with: gnl pending`);
  } finally {
    await (config.storage as { close?: () => Promise<void> } | undefined)?.close?.().catch(() => {});
  }
}

/**
 * `gnl pending --not-done <call key> --yes`: "it did not run" for one call in doubt, without a terminal (AM2, AP3). The
 * confirmation is stated by `--yes`; without it nothing is read or written and the command is refused with the sentence.
 * The call is the one listed in doubt under that key now; the answer is refused (nothing written) when the call is not
 * listed, or its record moved, or the store knows its holder is alive (the settler asks the store's liveness itself).
 */
async function answerNotDone(configPath: string, key: string, confirmed: boolean): Promise<void> {
  const config = await loadConfig(configPath);
  try {
    const d = await loadDurable(projectDirOf(configPath));
    const sentence = confirmationOf(d);
    if (!confirmed) throw new Error(`gnl pending --not-done: ${sentence} To answer "it did not run" for ${key}, add --yes.`);
    if (typeof d.declareInDoubtNotDone !== 'function') throw new Error("gnl pending: this project's @gnldev/durable is older than the CLI — it has no declareInDoubtNotDone(). Upgrade @gnldev/durable.");
    const journal = getJournal(config, d) as unknown as Journal;
    const release = await establishLiveness(config, d, journal);
    try {
      const c = (await d.pendingWork(journal)).inDoubt.find((x) => x.key === key);
      if (!c && typeof d.resolveStepInDoubt === 'function' && (await answerStep(d, journal, key, { kind: 'never-fired' }))) return;
      if (!c) throw new Error(`gnl pending --not-done: ${key} is not a call in doubt now — nothing was answered. See them with: gnl pending`);
      const by = process.env.USER ?? 'operator';
      if (!(await d.declareInDoubtNotDone(journal, c, { by }))) {
        throw new Error(`gnl pending --not-done: the answer for ${key} was not taken — its record changed since it was listed, or its holder's process is alive (its body may still be running). Nothing was written. See it again with: gnl pending`);
      }
      console.log(`${green('✓')} ${where(c)} ${callName(c)}: recorded as not done (declared by ${by}) — the run runs it again when it continues`);
    } finally { await release(); }
  } finally {
    await (config.storage as { close?: () => Promise<void> } | undefined)?.close?.().catch(() => {});
  }
}

export const pendingCommand: Command = {
  name: 'pending',
  group: 'operate',
  summary: 'What the store still has in hand: calls in doubt and running work block a shutdown or an upgrade; approvals do not',
  usage: 'gnl pending [--wait [--timeout 10m]] [--json] [--not-done <call or step key> --yes] [--happened <step key> --output <json>] [--config gnl.config.ts]',
  async run(ctx) {
    // Every `--` flag is read strictly (AR5, AR10): `--not-done=K` is `--not-done K`; a flag not listed here — `--done`
    // included, `gnl pending` has none — is refused with a sentence, and nothing is read or written.
    const argv = strictFlags('pending', ctx.argv, { value: ['config', 'timeout', 'not-done', 'happened', 'output'], bool: ['wait', 'json', 'yes'] });
    const configPath = flag(argv, 'config') ?? 'gnl.config.ts';
    const notDone = flag(argv, 'not-done');
    if (argv.includes('--not-done')) {
      if (!notDone || notDone.startsWith('--')) throw new Error('gnl pending --not-done: name the call — gnl pending --not-done <call key> --yes (the keys are in: gnl pending --json)');
      return answerNotDone(configPath, notDone, flagBool(argv, 'yes'));
    }
    if (argv.includes('--happened')) {
      const key = flag(argv, 'happened');
      if (!key || key.startsWith('--')) throw new Error("gnl pending --happened: name the workflow step — gnl pending --happened <step key> --output '<json>' (the keys are in: gnl pending)");
      return answerHappened(configPath, key, flag(argv, 'output'));
    }
    const json = flagBool(argv, 'json');
    const { wait, timeoutMs } = waitOptionsOf(argv); // a bad duration is refused before anything is read
    const config = await loadConfig(configPath);
    const d = await loadDurable(projectDirOf(configPath));
    const interactive = !json && Boolean(process.stdin.isTTY && process.stdout.isTTY);
    // The store this command opened is closed when it has answered, however it ends: an open Postgres
    // pool kept the process alive for its idle timeout (10 s) after the answer was printed.
    let p: Awaited<ReturnType<typeof settlePending>>;
    try {
      p = await settlePending(config, d, { interactive, wait, timeoutMs, quiet: json });
    } finally {
      await (config.storage as { close?: () => Promise<void> } | undefined)?.close?.().catch(() => {});
    }
    if (json) {
      const strip = <T extends object>(xs: T[]) => xs.map((x) => { const { record: _r, ...rest } = x as T & { record?: unknown }; return rest; });
      console.log(JSON.stringify({ blocking: p.blocking, ...(p.timedOut ? { timedOut: true } : {}), inDoubt: strip(p.inDoubt), stepsInDoubt: p.stepsInDoubt ?? [], erasedClaims: (p.erasedClaims ?? []).map((c) => ({ ...c, recover: recoverClaimLine(c) })), running: strip<RunningWork>(p.running), awaitingApproval: strip<AwaitingApproval>(p.awaitingApproval) }, null, 2));
    }
    if (p.blocking) process.exitCode = PENDING_BLOCKS_EXIT;
  },
};
