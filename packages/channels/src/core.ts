import {
  createGnl, scopeConfigToOrg, sealRequestContext, sealFieldsOf, user, withIdempotency, requestRefusal,
  type CreateGnlConfig, type Storage, type Interrupt, type Answerer,
} from '@gnldev/durable';
import type { JobCtx, QueueWorkerOptions } from '@gnldev/queue';

/** A tool the reply is posted through: `execute` posts; `recover`, when the platform can tell, settles a post cut off mid-flight. */
export interface ReplyTool {
  description: string;
  execute(args: { text: string; blocks?: unknown; markup?: unknown }, options: Record<string, unknown>): Promise<unknown>;
  recover?(input: unknown, o: { idempotencyKey: string; toolCallId: string }): Promise<{ done: true; output: unknown } | { done: false }>;
}

/** What every channel shares: the config it runs, a GNL instance per organization, and the store its jobs live in. */
export interface ChannelRuntime {
  storage: Storage;
  work: NonNullable<Storage['work']>;
  /** One instance per organization, over that organization's partition — as every door does. */
  gnlFor(org: string | undefined): ReturnType<typeof createGnl>;
}

/** Checks a channel's agent and store (its config's names are checked by the channel), and builds what every channel shares. @internal — channel plumbing. */
export function channelRuntime(where: string, config: CreateGnlConfig, agent: string): ChannelRuntime {
  if (!config.agents?.[agent]) throw new TypeError(`@gnldev/channels: ${where}'s agent '${agent}' is not in the config's \`agents\``);
  const storage = (config as { storage?: Storage }).storage;
  if (!storage?.work) throw new TypeError(`@gnldev/channels: ${where} needs a config with \`storage\` — its messages are queue jobs in the store`);
  const gnls = new Map<string, ReturnType<typeof createGnl>>();
  return {
    storage,
    work: storage.work,
    gnlFor(org) {
      const key = org ?? '';
      let g = gnls.get(key);
      if (!g) gnls.set(key, (g = createGnl(org ? scopeConfigToOrg(config, org).config : config)));
      return g;
    },
  };
}

/**
 * Runs — or, with `approvals`, continues — a message's run for its sender, in their organization. The run
 * is named by the platform's id for the message (`workKey`), so a job retried after a crash, or a
 * decision on an approval, lands on the same run. @internal — channel plumbing.
 */
export async function runFor(rt: ChannelRuntime, agent: string, m: {
  workKey: string; threadId: string; subject: string; org?: string; prompt?: string; approvals?: Record<string, boolean>;
  /** WHO is answering `approvals` (the person who clicked), in the channel's own spelling of a person. Absent: the run's subject, as the requester. */
  answerer?: Answerer;
}): Promise<{ runId: string; text?: string; interrupts: Interrupt[] }> {
  const caller = user(m.subject, m.org);
  const result = await rt.gnlFor(m.org).run(agent, {
    workKey: m.workKey,
    ...(m.prompt !== undefined ? { prompt: m.prompt } : {}),
    threadId: m.threadId,
    caller,
    context: sealRequestContext({}, sealFieldsOf(caller, m.org)),
    ...(m.approvals ? { approvals: m.approvals } : {}),
    // Every call says who is speaking: the sender (a message starts the run: `startedBy`) or whoever clicked. The engine decides what that may answer.
    answerer: m.answerer ?? { answeredBy: m.subject, answeredAs: 'requester' },
  }) as { runId: string; text?: string; interrupts?: Interrupt[] };
  return { runId: result.runId, text: result.text, interrupts: result.interrupts ?? [] };
}

/**
 * What a channel tells the person whose click the engine refused as not theirs to give (a yes to an approve
 * question from somebody who is not authorised): the engine's own answer (`approval_not_permitted`), said in
 * the thread instead of failing the job — a retry could not change it. `undefined` for any other error.
 * @internal — channel plumbing.
 */
export function approvalRefusalNotice(e: unknown): string | undefined {
  const refusal = requestRefusal(e);
  if (refusal?.status !== 403) return undefined;
  return "That needs an authorised person's approval, and it cannot be given from here: approve it in Studio, or ask an authorised person. (A no is always accepted.)";
}

/**
 * The platform could not be asked whether a cut-off post was taken (its read failed). An ordinary failure of the
 * job's attempt, so the job is retried and asks again. The engine's own OutcomeUnknownError would end the job as
 * one that waits for a person, and here nobody is asked: the reply would be lost without a word.
 * @internal — channel plumbing.
 */
export class PostUnconfirmedError extends Error {
  override readonly name = 'PostUnconfirmedError';
}

/** How long a job waits before it asks the platform again: a read limit is counted per minute. @internal — channel plumbing. */
export const UNCONFIRMED_RETRY_MS = 60_000;

/** The worker's options, with that wait when the host names no `retryDelayMs` of its own. @internal — channel plumbing. */
export function withUnconfirmedRetry(opts: QueueWorkerOptions | undefined): QueueWorkerOptions {
  if (opts?.retryDelayMs !== undefined) return opts;
  return { ...opts, retryDelayMs: (_attempt, err) => (err instanceof PostUnconfirmedError ? UNCONFIRMED_RETRY_MS : 0) };
}

/**
 * Posts once, under `key`: a recorded tool call in the job's journal. A post cut off mid-flight is settled
 * by the tool's `recover` when it has one (asked again on the job's next attempt when it could not answer), and
 * left in doubt when it has not — never sent twice.
 * @internal — channel plumbing.
 */
export async function postOnce(ctx: JobCtx, tool: ReplyTool, key: string, message: { text: string; blocks?: unknown; markup?: unknown }): Promise<void> {
  const { reply } = withIdempotency({ reply: tool } as never, { journal: ctx.journal, window: 'run', runId: ctx.runId, key: () => key, caller: ctx.caller });
  try {
    await (reply as { execute: (a: unknown, o: unknown) => Promise<unknown> }).execute(message, { toolCallId: key, messages: [] });
  } catch (e) {
    if ((e as { name?: string } | null)?.name !== 'OutcomeUnknownError') throw e;
    // No `cause`: the queue reads an OutcomeUnknownError behind an error as a wait too, and would end the job.
    if (tool.recover) {
      throw new PostUnconfirmedError(`@gnldev/channels: the connection was cut while a reply was posted, and the platform could not be asked whether it took it; nothing was posted again (${key})`);
    }
    // Nothing to ask and nobody waiting: the job ends here, so it is said once.
    console.error(`@gnldev/channels: the connection was cut while a reply was posted, and this platform cannot be asked whether it took it; it is not posted again (${key})`);
  }
}
