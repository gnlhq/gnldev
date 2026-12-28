// Dynamic multi-agent routing (common supervisor/`.network()` parity) — DETERMINISM PRESERVED.
// The router LLM decides on each turn which sub-agent runs; each decision is FROZEN into the
// journal via CAS (`<runId>:net:route:<i>`) → on resume/replay the router is NEVER CALLED AGAIN,
// the same path is followed (applying the "freeze the winner" pattern from withModelFallback to
// routing). The sub-agent result also freezes into `<runId>:net:step:<i>` → on parent resume, a
// completed sub-agent is skipped entirely (the same synergy as the two-level durable in
// agent-tool; the sub-agent's own journal separately handles mid-crash resume). The loop is
// bounded by `maxIterations` (default 6); once the limit is exceeded, the router is "forced to
// finalize" — an unbounded router loop is structurally impossible.
import { runRecordKey, composeRunId, minted, withMintOf } from './run-id-grammar.js';
import { generateText } from 'ai';
import type { Journal } from './journal.js';
import { scopeOf } from './store-scope.js';
import type { NetworkKey } from './store/records/types.js';
import type { Interrupt } from './guard.js';
import { toolDescriptionText } from './types.js';
import { admitRun, UNKNOWN } from './run-identity.js';
import type { Caller } from './identity-types.js';
import { refuseNetworkRunNames } from './option-names.js';
import { assertNotCanceled, RunCanceledError } from './cancel.js';
import { completeRunOnStore, currentAttemptEpoch, failRunOnStore, failsRun, leaveRunOnStore } from './outcome.js';
import { workOn } from './process-liveness.js';

/** The router's single-turn decision: either give a task to an agent OR write the final answer. */
export type RouteDecision =
  | { action: 'route'; agent: string; task: string }
  | { action: 'final'; answer: string };

/** A routable target: description text for the router + nested durable runner. */
export interface NetworkTarget {
  /** Definition the router sees when choosing an agent (if absent, only the name is listed). */
  description?: string;
  /** Durably runs the given task under a nested runId (the registry wires this to the engine's own agent run, one frame below the network run).
   * If `interrupts` is non-empty, the sub-agent is suspended — the network step does NOT FREEZE, the interrupt is propagated upward.
   *
   * `nestedRunId` (`net:<network run>:<step>`) is an id only the engine may begin. A target that begins
   * a run under it begins it with `child`, the network's run arguments for this step:
   * `runDurable({ ...child, journal, model, prompt: task })`. A target that runs no durable run under
   * it (a plain function) ignores both. */
  run(task: string, nestedRunId: string, child: NetworkChildRun): Promise<{ text: string; interrupts?: Interrupt[]; status?: 'completed' | 'failed'; failed?: Array<{ tool: string; kind: string; message: string }>; finishReason?: string }>;
}

/**
 * The run arguments a network hands its target for one step: the step's run id, carrying the engine's
 * mark for it (run-id-grammar.ts `minted`). Spread into the arguments of the run that begins it.
 */
export type NetworkChildRun = { readonly runId: string };

export interface RunNetworkOptions {
  runId: string;
  journal: Journal;
  /** Router model (materialized — the fallback chain is wrapped with withModelFallback in the registry). */
  routerModel: unknown;
  /** name → target. The router may only choose among these names. */
  agents: Record<string, NetworkTarget>;
  /** The task the network resolves. */
  task: string;
  /** Extra instructions for the router (domain knowledge, tone, constraints). */
  system?: string;
  /** Router turn cap (route count, not the total route+final decision count). Default 6. */
  maxIterations?: number;
  /**
   * P2-network optional visibility hooks into the router's
   * otherwise-silent blocking decisions. See `NetworkObserver` for the full replay-visibility + veto contract.
   */
  observer?: NetworkObserver;
  /**
   * Who is calling, as `runDurable`'s `caller`. The run's owner is recorded from it before the first
   * route row, and a run someone else owns is refused. Absent is `unknown`: never staff by omission.
   */
  caller?: Caller;
}

/** A delegation veto — returned from `onAgentStart` to skip a sub-agent's run entirely. */
export interface DelegationVeto {
  skip: true;
  /** Fed to the router's NEXT turn as if it were the sub-agent's own result. Default: ''. */
  replaceResult?: string;
}

/**
 * P2-network (GAP 5/7 — common network-routing observability parity: `routing-agent-*`/`agent-execution-*`
 * stream events + `onDelegationStart`/`onDelegationComplete`). The router's `generateText` call stays
 * BLOCKING and journaled/CAS-frozen exactly as before (see the file header) — these hooks ADD
 * visibility into an otherwise-silent wait, they do NOT change determinism or turn this into a stream.
 *
 * ALL hooks are OPTIONAL and BEST-EFFORT: each call is individually wrapped — a throwing observer is
 * caught and logged via `console.warn`, it can NEVER break the run (see the internal `notify()` helper).
 *
 * REPLAY-VISIBILITY CONTRACT (read this before wiring a UI): on a FRESH run every hook fires once,
 * live, in order `onRouteStart → onRouteDecision → [onAgentStart → onAgentFinish] → onFinal` per
 * iteration. On RESUME, every hook whose data is already FROZEN in the journal (route decision,
 * sub-agent result, veto) FIRES AGAIN — so a UI can reconstruct the full timeline from a resumed run —
 * but is marked cached and the underlying router/agent call is NEVER repeated:
 * `onRouteDecision`'s `fromCache` is `true` when the decision was read from the journal instead of freshly computed.
 * `onAgentStart`'s `fromCache` is `true` when the step (or its veto) was already frozen — in that
 *     case its return value is IGNORED: no new veto decision is solicited, the frozen outcome always wins.
 * `onAgentFinish` receives `{ cached: true }` (instead of the real result) when replaying a frozen step.
 */
export interface NetworkObserver {
  /** Fires right before the router is (re)consulted for iteration `iter`. `contextSummary` is the
   *  same steps-so-far digest the router itself is prompted with. */
  onRouteStart?(iter: number, contextSummary: string): void | Promise<void>;
  /** Fires once the routing decision for `iter` is known (route or final). `fromCache` is true on replay. */
  onRouteDecision?(iter: number, decision: RouteDecision, fromCache: boolean): void | Promise<void>;
  /**
   * Fires before a chosen sub-agent runs. Return `{ skip: true, replaceResult? }` (sync or async) to
   * VETO the delegation — the sub-agent is never invoked, and `replaceResult` (default '') is frozen
   * as this step's result, fed to the router's next turn exactly like a real sub-agent answer would be.
   * The veto decision is JOURNALED (`net:<runId>:veto:<iter>`, claim-keyed) so it replays deterministically.
   */
  onAgentStart?(
    iter: number,
    agentName: string,
    input: string,
    fromCache?: boolean,
  ): void | DelegationVeto | Promise<void | DelegationVeto>;
  /** Fires once a sub-agent step is resolved — a real `{ text }` result, or `{ cached: true }` on replay. */
  onAgentFinish?(iter: number, agentName: string, result: { text: string } | { cached: true }): void | Promise<void>;
  /** Fires once with the router's final answer (both the natural 'final' decision and the forced-final path). */
  onFinal?(text: string): void | Promise<void>;
}

/**
 * Best-effort observer invocation: awaits the callback (sync or async) and swallows any throw (logs
 * via console.warn instead) — an observer bug must NEVER break the run (P2-network).
 */
async function notify<A extends unknown[], R>(
  fn: ((...args: A) => R | Promise<R>) | undefined,
  ...args: A
): Promise<R | undefined> {
  if (!fn) return undefined;
  try {
    return await fn(...args);
  } catch (e) {
    console.warn(`@gnldev/durable network: observer callback threw — ignored (${String((e as Error)?.message ?? e)})`);
    return undefined;
  }
}

export interface NetworkStep {
  i: number;
  agent: string;
  task: string;
  text: string;
  /** The sub-agent's outcome, read from its tool outcomes (agent-tool.ts childOutcome) — not its prose:
   *  a sub-agent whose tool failed and whose model wrote "I handled it" is 'failed'. Absent on a vetoed
   *  step and on steps recorded by an earlier version. */
  status?: 'completed' | 'failed';
  failed?: Array<{ tool: string; kind: string; message: string }>;
  /** Why the sub-agent's model stopped, when it did not end its answer itself (`'length'`: the text was cut at the output limit). */
  finishReason?: string;
}

export interface NetworkResult {
  runId: string;
  /** The router's final answer (empty if suspended). */
  text: string;
  /** The sub-agent steps that ran (dynamic tree — the studio Networks view reads this). */
  steps: NetworkStep[];
  /** How many routing turns ran. */
  iterations: number;
  /** Set if the limit was exceeded and the router was forced to finalize. */
  stopped?: 'max-iterations';
  /** Approval interrupts propagated up from a sub-agent (same contract as runDurable; empty = no interrupt). */
  interrupts: Interrupt[];
  /** If interrupts is non-empty, which step is suspended — after approval, calling again with the SAME
   *  runId resumes where it left off (the route decision is frozen, the sub-agent resumes from its own journal). */
  suspended?: { i: number; agent: string; task: string };
}

/** A network's 0.18 journal keys (its records are the store's `steps` rows now; `gnl upgrade` moves these) and its step runs' ids. */
export const netKeys = {
  route: (runId: string, i: number | 'final') => runRecordKey(runId, 'net', `route:${i}`),
  step: (runId: string, i: number) => runRecordKey(runId, 'net', `step:${i}`),
  /** The runId of the sub-agent's own journal (deterministic — NOT tied to toolCallId).
   * NOTE: this nested run appears in listRuns/Studio Runs as a SEPARATE top-level run
   *  (nested-run ontology — see the core-hardening review). */
  nestedRunId: (runId: string, i: number) => composeRunId('net', runId, i),
  /** P2-network: a delegation veto (`onAgentStart` returning `{skip:true}`) — claim-keyed, frozen
   * BEFORE the step itself so a crash between the two claims still replays the SAME veto on resume
   *  (mirrors the `route`/`step` two-record freezing pattern above). */
  veto: (runId: string, i: number) => runRecordKey(runId, 'net', `veto:${i}`),
} as const;

/** Steps-so-far digest — shared by the router prompt AND the observer's `onRouteStart` notification. */
function summarizeHistory(history: NetworkStep[]): string {
  return history.length
    ? history.map((h) => `[${h.i}] agent=${h.agent} task="${h.task}" → ${h.status === 'failed' ? `FAILED (${(h.failed ?? []).map((f) => `${f.tool}: ${f.message}`).join('; ')}), ` : ''}result${h.finishReason ? ` (unfinished, finish reason '${h.finishReason}')` : ''}: ${h.text}`).join('\n')
    : '(no steps yet)';
}

/** Router prompt: target list + task + history; strict JSON is requested. */
function routerPrompt(opts: RunNetworkOptions, history: NetworkStep[], force: 'final' | null): string {
  const agentList = Object.entries(opts.agents)
    .map(([name, t]) => { const d = toolDescriptionText(t); return `- ${name}${d ? `: ${d}` : ''}`; })
    .join('\n');
  const past = summarizeHistory(history);
  const actions = force === 'final'
    ? `Iteration limit reached. MANDATORY: write the final answer from the results at hand:\n{"action":"final","answer":"<answer>"}`
    : `Choose ONE of these two actions and respond with ONLY a single line of JSON:\n` +
      `{"action":"route","agent":"<agent name>","task":"<clear task to give that agent>"}\n` +
      `{"action":"final","answer":"<final answer for the user>"}`;
  return (
    `You are a router (supervisor) agent. Solve the task by splitting it across sub-agents.\n` +
    (opts.system ? `${opts.system}\n` : '') +
    `\nAvailable agents:\n${agentList}\n` +
    `\nMain task: ${opts.task}\n` +
    `\nSteps so far:\n${past}\n\n${actions}`
  );
}

/**
 * Extracts the FIRST balanced JSON object in the text (string/escape aware). A greedy `\{[\s\S]*\}`
 * regex would break by capturing from the first '{' to the LAST '}' if the router echoes two template objects at once.
 */
function firstJsonObject(text: string): string | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (esc) { esc = false; continue; }
    if (inStr) {
      if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return text.slice(start, i + 1);
  }
  return null; // unbalanced — the caller retries
}

/** Extracts + validates the first JSON object from the router's response. Throws Error if invalid (the caller retries). */
function parseDecision(text: string, agents: Record<string, NetworkTarget>, force: 'final' | null): RouteDecision {
  const raw = firstJsonObject(text);
  if (!raw) throw new Error(`no JSON in router response: ${text.slice(0, 200)}`);
  let obj: any;
  try {
    obj = JSON.parse(raw);
  } catch {
    throw new Error(`router JSON could not be parsed: ${raw.slice(0, 200)}`);
  }
  if (obj.action === 'final' && typeof obj.answer === 'string') return { action: 'final', answer: obj.answer };
  if (force === 'final') throw new Error(`router was forced to final but did not return 'final': ${raw.slice(0, 200)}`);
  if (obj.action === 'route' && typeof obj.agent === 'string' && typeof obj.task === 'string') {
    if (!agents[obj.agent]) {
      throw new Error(`router picked an unknown agent: '${obj.agent}'. Valid: ${Object.keys(agents).join(', ')}`);
    }
    return { action: 'route', agent: obj.agent, task: obj.task };
  }
  throw new Error(`router decision not recognized: ${raw.slice(0, 200)}`);
}

/** Calls the router LLM and parses the decision; if the first attempt is malformed, feeds the error back and retries ONCE more.
 *  (Retries happen INSIDE a single frozen step → only the final decision is written to the journal, determinism is not broken.) */
async function decideOnce(opts: RunNetworkOptions, history: NetworkStep[], force: 'final' | null): Promise<RouteDecision> {
  const base = routerPrompt(opts, history, force);
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await assertNotCanceled(opts.journal, opts.runId); // the second call is new spend too
    const prompt = attempt === 0 ? base : `${base}\n\nYour previous answer was invalid (${String((lastErr as Error)?.message)}). Respond with only a single line of valid JSON.`;
    const { text } = await generateText({ model: opts.routerModel as any, prompt });
    try {
      return parseDecision(text, opts.agents, force);
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(`@gnldev/durable network: router could not produce a valid decision — ${String((lastErr as Error)?.message)}`);
}

/**
 * Runs the dynamic agent network: route decision → sub-agent → append to history → repeat; until
 * the router says 'final' or `maxIterations` is exhausted. Every decision and every step result
 * freezes into the journal → calling again with the same runId (resume) returns the same result without an LLM (exactly-once).
 */
export async function runNetwork(opts: RunNetworkOptions): Promise<NetworkResult> {
  refuseNetworkRunNames(opts);
  requireAgents(opts);
  // A run birth like every other (run-identity.ts admitRun): the owner is recorded before the first
  // row, a run someone else owns is refused, and a re-entry acts for the recorded owner. Without it
  // this exported primitive wrote route rows under no owner record (read as staff's, not recorded).
  const { attemptEpoch } = await admitRun(opts.journal, opts.runId, opts.caller ?? UNKNOWN, withMintOf({ network: '' }, opts), { startsBirth: true });
  return endsNetworkRun(opts.journal, opts.runId, attemptEpoch, () => runNetworkAdmitted(opts));
}

/**
 * A network run's ENDING, written when its loop ends (the status never lies): `completed` when the router answers (or
 * the iteration limit forces its answer), `failed` with the error when the loop throws a run failure, nothing while a
 * member waits on a person (the run stays `running`, its member reads `suspended`) or for an error that is not the
 * run's failure (a cancel, an erasure, a refused caller: their own write stands). A RUN CANCELED WHILE IT WORKED answers
 * `RunCanceledError`, as an agent's and a workflow's door do, whatever the loop came back with (an answer, a waiting
 * member, a member its cascade stopped, a failure): the recorded outcome decides, read only when this call wrote no
 * ending of its own. Each ending is the store's ending
 * transaction (`completeRun` / `failRun`: the outcome and its counts, `org_run_counts` and the daily stats, as an agent
 * run's), fenced by this entry's attempt (`attemptEpoch`, the admission's; else the run's current one, read before the
 * loop). A canceled run keeps `canceled` (the ending answers `ended`). Two calls on one network run: outcome.ts says which
 * of them ends it; a failure is written by the last one of this process to leave.
 * @internal — `runNetwork` and `gnl.runNetwork` end their run through it.
 */
export function endsNetworkRun(journal: Journal, runId: string, attemptEpoch: number | undefined, body: () => Promise<NetworkResult>): Promise<NetworkResult> {
  return workOn(journal, runId, (call) => endsHeld(journal, runId, attemptEpoch, body, call));
}
async function endsHeld(journal: Journal, runId: string, attemptEpoch: number | undefined, body: () => Promise<NetworkResult>, call: object): Promise<NetworkResult> {
  /** True when this call's ending is the one written. */
  const end = async (write: (e: number) => Promise<string>, ending: 'completed' | 'failed'): Promise<boolean> => {
    const at = attemptEpoch ?? (await currentAttemptEpoch(journal, runId));
    return at !== undefined && (await write(at)) === ending;
  };
  const refuseCanceled = () => refuseEndedCanceled(journal, runId);
  let result: NetworkResult;
  try {
    result = await body();
  } catch (err) {
    if (err instanceof RunCanceledError && err.runId === runId) throw err;
    const failed = failsRun(err, runId) && (await end((e) => failRunOnStore(journal, runId, e, err, call), 'failed'));
    if (!failed) { await leaveRunOnStore(journal, runId, call); await refuseCanceled(); }
    throw err;
  }
  const completed = result.interrupts.length === 0 && (await end((e) => completeRunOnStore(journal, runId, e), 'completed'));
  if (!completed) await refuseCanceled();
  return result;
}

/** Throws `RunCanceledError` when the run's recorded outcome is `canceled`. */
async function refuseEndedCanceled(journal: Journal, runId: string): Promise<void> {
  const s = await scopeOf(journal, 'runNetwork');
  if ((await s.store.reads.readRunOutcome({ ...s.at, runId }))?.status !== 'canceled') return;
  throw new RunCanceledError(runId, (await s.store.reads.agentRunCanceled({ ...s.at, runId }))?.reason);
}

function requireAgents(opts: RunNetworkOptions): void {
  if (Object.keys(opts.agents).length === 0) {
    throw new Error('@gnldev/durable network: at least one agent is required');
  }
}

/**
 * The network loop for a run that is ALREADY admitted — `gnl.runNetwork` admits with the registered
 * network's name, actor and thread, then calls this. Not exported from the package: every other
 * caller goes through `runNetwork`, which admits first.
 */
export async function runNetworkAdmitted(opts: RunNetworkOptions): Promise<NetworkResult> {
  requireAgents(opts);
  const maxIterations = opts.maxIterations ?? 6;
  const steps: NetworkStep[] = [];
  const obs = opts.observer;
  // The network's route, veto and step records are the run's `steps` rows on the store ("a network's route, veto and
  // step records", store/records): a route or a step is stored first-wins (a lost insert returns the winner's), a veto
  // is one insert. A journal with no store port is refused (StorePortMissingError). A 0.18 store's `<runId>:net:…` keys
  // are moved by `gnl upgrade`; nothing here reads them.
  const s = await scopeOf(opts.journal, 'runNetwork');
  const runId = opts.runId;
  const read = async <T>(key: NetworkKey): Promise<{ v: T } | undefined> =>
    (await s.store.records.readNetworkRecord({ ...s.at, runId, key })) as { v: T } | undefined;
  const frozen = <T>(key: NetworkKey, compute: () => Promise<T>): Promise<T> =>
    s.store.records.networkRecord<T>({ ...s.at, runId, key, compute });
  // A CANCEL STOPS THE LOOP at its next piece of NEW work (a router call, a member's run, the final answer it has just
  // been given). A frozen record is replayed without asking, as an agent's recorded steps are: a completed run answers.
  const notCanceled = () => assertNotCanceled(opts.journal, runId);
  // THE ANSWER IS TOLD ONLY OF A RUN THAT IS NOT CANCELED: `onRouteDecision` ran just before and may have canceled it. Asked of
  // a frozen answer too (an attempt that stopped before its ending), by the outcome, so a completed run's is told again.
  const tellFinal = async (answer: string): Promise<void> => {
    if (!obs?.onFinal) return;
    await refuseEndedCanceled(opts.journal, runId);
    await notify(obs.onFinal, answer);
  };

  for (let i = 0; i < maxIterations; i++) {
    const routeKey: NetworkKey = { kind: 'route', iteration: i };
    const routeFromCache = (await read(routeKey)) !== undefined;
    if (obs) await notify(obs.onRouteStart, i, summarizeHistory(steps));
    if (!routeFromCache) await notCanceled();
    const decision = await frozen(routeKey, () => decideOnce(opts, steps, null));
    if (!routeFromCache) await notCanceled();
    if (obs) await notify(obs.onRouteDecision, i, decision, routeFromCache);
    if (decision.action === 'final') {
      await tellFinal(decision.answer);
      return { runId: opts.runId, text: decision.answer, steps, iterations: i, interrupts: [] };
    }
    // If the frozen decision's agent is no longer registered, fail clearly (instead of silently drifting).
    const target = opts.agents[decision.agent];
    if (!target) {
      throw new Error(`@gnldev/durable network: frozen decision requires agent '${decision.agent}' but it is not registered`);
    }
    // The step result freezes CONDITIONALLY: if the sub-agent was suspended (interrupts is
    // non-empty) it is NOT FROZEN — otherwise an empty/half-finished text would become permanent
    // and even resume couldn't fix it. On calling again with the same runId after approval: the
    // route decision is frozen (the router does not run), the sub-agent resumes from its own
    // journal, and once it completes, the step freezes then.
    const stepKey: NetworkKey = { kind: 'step', iteration: i };
    const stepHit = await read<Omit<NetworkStep, 'i'>>(stepKey);
    let res: Omit<NetworkStep, 'i'>;
    if (stepHit !== undefined) {
      // Already fully resolved (executed OR vetoed) in an earlier attempt — pure replay: notify with
      // the cached markers, do NOT re-invoke the delegation callback for a decision, no re-execution.
      res = stepHit.v;
      if (obs) {
        await notify(obs.onAgentStart, i, decision.agent, decision.task, true);
        await notify(obs.onAgentFinish, i, decision.agent, { cached: true });
      }
    } else {
      // P2-network: a veto may have been journaled in an earlier attempt that crashed BEFORE the step
      // itself froze (the two-claim window) — replay that SAME veto instead of asking again.
      const vetoHit = await read<{ replaceResult?: string }>({ kind: 'veto', iteration: i });
      // NOTHING IS TOLD AS STARTED AFTER A CANCEL: `onRouteDecision` ran just before and may have canceled the run. Read only
      // for an observer that is told of a start; the member itself is asked for below, whoever listens.
      if (obs?.onAgentStart) await notCanceled();
      let vetoed: boolean;
      let replaceResult: string | undefined;
      if (vetoHit !== undefined) {
        vetoed = true;
        replaceResult = vetoHit.v.replaceResult;
        if (obs) await notify(obs.onAgentStart, i, decision.agent, decision.task, true);
      } else {
        const verdict = obs
          ? ((await notify(obs.onAgentStart, i, decision.agent, decision.task, false)) as DelegationVeto | void | undefined)
          : undefined;
        vetoed = !!(verdict && (verdict as DelegationVeto).skip === true);
        if (vetoed) {
          replaceResult = (verdict as DelegationVeto).replaceResult;
          await s.store.records.recordNetworkVeto({ ...s.at, runId, iteration: i, replaceResult });
        }
      }
      if (vetoed) {
        const vetoedRes: Omit<NetworkStep, 'i'> = { agent: decision.agent, task: decision.task, text: replaceResult ?? '' };
        res = await frozen(stepKey, async () => vetoedRes); // a lost insert returns the race winner's
        if (obs) await notify(obs.onAgentFinish, i, decision.agent, { text: res.text });
      } else {
        // The observer's answer above may have taken long, and a frozen route asked nothing: asked right before the member runs.
        await notCanceled();
        // The step's run is the engine's: the target begins it with these marked arguments.
        const child: NetworkChildRun = minted({ runId: netKeys.nestedRunId(opts.runId, i) });
        const r = await target.run(decision.task, child.runId, child);
        if (r.interrupts && r.interrupts.length > 0) {
          return {
            runId: opts.runId, text: '', steps, iterations: i,
            interrupts: r.interrupts, suspended: { i, agent: decision.agent, task: decision.task },
          };
        }
        const ran: Omit<NetworkStep, 'i'> = { agent: decision.agent, task: decision.task, text: r.text, ...(r.status ? { status: r.status } : {}), ...(r.failed ? { failed: r.failed } : {}), ...(r.finishReason ? { finishReason: r.finishReason } : {}) };
        res = await frozen(stepKey, async () => ran); // a lost insert returns the race winner's
        if (obs) await notify(obs.onAgentFinish, i, decision.agent, { text: res.text });
      }
    }
    steps.push({ i, ...res });
  }

  // Limit exhausted → the router is forced to finalize (that decision also freezes). If the router
  // still can't produce a final in 2 attempts, best-effort INSTEAD OF CRASHING: the last step's text (derived from frozen steps → deterministic).
  let answer: string;
  try {
    const finalKey: NetworkKey = { kind: 'route', iteration: 'final' };
    const finalFromCache = (await read(finalKey)) !== undefined;
    if (obs) await notify(obs.onRouteStart, maxIterations, summarizeHistory(steps));
    if (!finalFromCache) await notCanceled();
    const forced = await frozen(finalKey, () => decideOnce(opts, steps, 'final'));
    if (!finalFromCache) await notCanceled();
    if (obs) await notify(obs.onRouteDecision, maxIterations, forced, finalFromCache);
    answer = forced.action === 'final' ? forced.answer : (steps[steps.length - 1]?.text ?? '');
  } catch (e) {
    if (e instanceof RunCanceledError) throw e;
    answer = steps[steps.length - 1]?.text ?? '';
  }
  await tellFinal(answer);
  return { runId: opts.runId, text: answer, steps, iterations: maxIterations, stopped: 'max-iterations', interrupts: [] };
}

/**
 * Extracts a network run's dynamic tree from the store (studio Networks view / observability). The loop writes route
 * `i` before step `i` and reaches iteration `i + 1` only after step `i` froze, so the routes are `0…n` with no gap:
 * they are read up to the first one absent, each with its step (absent while suspended), then the final route.
 * A journal with no store port is refused (StorePortMissingError).
 */
export async function getNetworkTrace(
  journal: Journal,
  runId: string,
): Promise<{ routes: { i: number | 'final'; decision: RouteDecision }[]; steps: NetworkStep[] }> {
  const s = await scopeOf(journal, 'getNetworkTrace');
  const read = (key: NetworkKey) => s.store.records.readNetworkRecord({ ...s.at, runId, key });
  const routes: { i: number | 'final'; decision: RouteDecision }[] = [];
  const steps: NetworkStep[] = [];
  for (let i = 0; ; i++) {
    const route = await read({ kind: 'route', iteration: i });
    if (route === undefined) break;
    routes.push({ i, decision: route.v as RouteDecision });
    const step = await read({ kind: 'step', iteration: i });
    if (step !== undefined) steps.push({ i, ...(step.v as Omit<NetworkStep, 'i'>) });
  }
  const final = await read({ kind: 'route', iteration: 'final' });
  if (final !== undefined) routes.push({ i: 'final', decision: final.v as RouteDecision });
  return { routes, steps };
}
