/**
 * THE warning for "same identity, different content", when nothing refuses it.
 *
 * Four places keep the old answer silently when an id they already know comes back with other content: an
 * agent run (run id / input), a workflow run (run id / input), a queue job (job id / its type and payload) and an MCP
 * tool call (idempotency key / arguments). Each keeps its behaviour; this says what happened, why, and how
 * to fix it, once per identity per process, in one wording. A place supplies what its "identity" and its
 * "content" are called (`SameIdKind`); the sentence structure is shared. Each place has its kind here
 * (`agentRunKind`, `workflowRunKind`, `queueJobKind`, `mcpCallKind`) and calls the same function, passing what
 * only it knows (`SameIdWording`): the run's state, what differs, and — at a door that made the id itself — what
 * its caller holds instead of the id.
 *
 * It is only said for a request that BRINGS content for an identity already started (the places decide that); a
 * resume, an answer, a takeover never reaches here. It never prints the content (engine messages reach logs and,
 * on some surfaces, end users) and keeps no state outside this process: a restart may say it once more. It is
 * advice: printing it can never fail the work (`say`). `strictInput` exists only for agent runs, so only the agent
 * kind points at it.
 */
import type { Journal } from './journal.js';
import { sourceOf } from './run-tombstone.js';
import { orgScopeOf } from './organization.js';

/** What one place calls its identity and its content, and what it does with a repeat. */
export interface SameIdKind {
  /** What the id names, as it reads in the sentence: "run", "workflow run", "job". */
  thing: string;
  /** The id's name in the example: `runId`. */
  idName: string;
  /** What happened again: "started again" (default), "enqueued again", "called again". */
  again?: string;
  /** What differs: "input", "content" (a queue job's type and payload), "arguments". */
  content: string;
  /** `content` is a plural noun ("arguments"): the shared sentence says "are ignored", not "is ignored". */
  plural?: boolean;
  /** What a repeat of a FINISHED one returns instead of using the new content (or, for a place with no states, of any). */
  keeps: string;
  /** What a repeat of one NOT finished does instead (a run waiting for an answer, failed, or still going). */
  goesOn?: string;
  /**
   * For a state with its own measured outcome, the whole sentence saying what WILL happen, in place of "It goes on
   * with what it began with: …" — and whether the new content is USED then (it is not "ignored").
   */
  byState?: Partial<Record<SameIdState, { will: string; usesNew?: boolean }>>;
  /** What the id means to the engine, finishing "A <idName> is the identity of one request (...): a repeat of it means ...". */
  meaning: string;
  /** A fresh id, for the example. */
  example: string;
  /** An extra sentence (how to refuse instead), or none. */
  refuseHint?: string;
}

/**
 * The state of the thing an id names BEFORE this call (an agent run), as far as the sentence is concerned. A workflow
 * run says instead what the call did (`SameIdWording.happened`).
 */
export type SameIdState = 'finished' | 'open';

/**
 * What the caller holds when a DOOR made the id from it (A2A: `a2a:<messageId>`; the chat route:
 * `<conversation>:<message id>`): the sentence names this instead of the id, since that is what the caller can
 * change. `field` + `example` give a code-shaped example; without them there is none.
 */
export interface IdNamedBy {
  idName: string;
  field?: string;
  example?: string;
}

/** What only the place knows, for one warning. */
export interface SameIdWording {
  /** The run's state; a kind with `goesOn` says that when `'open'`, `keeps` otherwise. */
  state?: SameIdState;
  /** The door's own id word (B41). */
  namedBy?: IdNamedBy;
  /** Which part of the content differs, said after it, one sentence or more (a queue job: "the payload differs", …). */
  differs?: string;
  /**
   * What the call does with the new content, as far as is certain (a workflow run, K-7b B75/B82) — said in place of
   * "It goes on with what it began with: …"; `usedNew` when the new content may be used; `fix` replaces "To send new …".
   */
  happened?: { sentence: string; usedNew: boolean; fix?: string };
}

/** A queue job (`@gnldev/queue`): the job id the caller chose, its content = the job's type and payload (B15; `differs` says which). */
export const queueJobKind: SameIdKind = {
  thing: 'job',
  idName: 'id',
  again: 'enqueued again',
  content: 'content',
  keeps: 'the first job is the one that runs (or already ran), exactly as it was first enqueued',
  meaning: 'idempotency, one job per id',
  example: 'import-42-v2',
};

/** An MCP tool call (`@gnldev/mcp`): the idempotency key the client sent, the call's arguments. */
export const mcpCallKind: SameIdKind = {
  thing: 'tool call',
  idName: 'idempotencyKey',
  again: 'called again',
  content: 'arguments',
  plural: true,
  keeps: 'the first call\'s recorded answer is returned and the tool does not run again for the new arguments',
  meaning: 'idempotency, exactly-once',
  example: 'order-42-v2',
};

export const agentRunKind: SameIdKind = {
  thing: 'run',
  idName: 'runId',
  content: 'input',
  keeps: 'a finished run returns its recorded answer and the model is not called for the new input',
  goesOn: 'the run has not ended yet; it continues with the input it began with, the original run is the one that answers, and the new input is not used',
  meaning: 'idempotency, exactly-once',
  example: 'order-42-v2',
  refuseHint: 'To refuse this with an error (409 run_input_mismatch) instead of a warning, set strictInput: true. ',
};

export const workflowRunKind: SameIdKind = {
  thing: 'workflow run',
  idName: 'runId',
  content: 'input',
  keeps: 'a finished run returns its recorded output and no step runs again for the new input',
  meaning: 'idempotency, exactly-once',
  example: 'invoice-42-v2',
};

/**
 * THE ONE BOUNDED SET of identities already warned about, shared by the four places (agent run, workflow run,
 * queue job, MCP call). When it is full the oldest identity is forgotten, so one that was forgotten may warn
 * once more; memory never grows with the number of ids. Nothing is persisted: a restart starts it empty.
 */
export const MAX_WARNED_IDENTITIES = 1000;
const warnedIdentities = new Set<string>();
/** A number per store object (weak): an identity is an id inside ONE store — and, in a shared store, one organization (B22). */
const storeNumbers = new WeakMap<object, number>();
let storeCount = 0;

/** THE text, for every place (B13): what happened, why, how to fix it, with an example. Exported for tests of the wording only. */
export function sameIdDifferentContentMessage(kind: SameIdKind, id: string, wording: SameIdWording = {}): string {
  const idName = wording.namedBy?.idName ?? kind.idName;
  const content = kind.content;
  const plural = kind.plural === true;
  const field = wording.namedBy ? wording.namedBy.field : kind.idName;
  const given = wording.namedBy ? wording.namedBy.example : kind.example;
  const example = given === undefined || field === undefined ? undefined : given === id ? `${given}-b` : given;
  const article = /^[aeiou]/i.test(idName) ? 'An' : 'A';
  const special = wording.happened !== undefined ? { will: wording.happened.sentence, usesNew: wording.happened.usedNew } : wording.state !== undefined ? kind.byState?.[wording.state] : undefined;
  const what = wording.state !== undefined && wording.state !== 'finished' && kind.goesOn !== undefined ? kind.goesOn : kind.keeps;
  return (
    `@gnldev/durable: ${kind.thing} '${id}' was ${kind.again ?? 'started again'} with the same ${idName} but DIFFERENT ${content}${wording.differs !== undefined ? `: ${wording.differs}` : ''}. ` +
    (special ? `${special.will} ` : `It goes on with what it began with: ${what}. `) +
    `${article} ${idName} is the identity of one request (${kind.meaning}): a repeat of it means "retry that request"` +
    (special?.usesNew ? `, never "here is a new one". ` : `, so new ${content} under the same ${idName} ${plural ? 'are' : 'is'} ignored. `) +
    `${wording.happened?.fix ?? `To send new ${content}, use a new ${idName}`}${example !== undefined ? `, for example ${field}: '${example}'` : ''}. ` +
    (kind.refuseHint ?? '') +
    `This is said once per ${idName} per process; after many other ones it may be said again.`
  );
}

/**
 * Warn about this identity once per process (`console.warn`, one call). `shown` is what the message names when it
 * differs from the identity (the key a caller sent, not the id derived from it).
 */
export function warnSameIdDifferentContent(journal: Journal, kind: SameIdKind, id: string, shown: string = id, wording?: SameIdWording): void {
  if (firstTime(sourceOf(journal), orgScopeOf(journal), kind, id)) say(sameIdDifferentContentMessage(kind, shown, wording));
}

/**
 * The same, when the wording needs a read (the run's state): the read is made only for an identity not warned about
 * yet, so a repeat of a repeat costs nothing. A read that fails leaves the state unsaid (`keeps`).
 */
export async function warnSameIdDifferentContentAfter(journal: Journal, kind: SameIdKind, id: string, wording: () => Promise<SameIdWording>, shown: string = id): Promise<void> {
  if (!firstTime(sourceOf(journal), orgScopeOf(journal), kind, id)) return;
  let w: SameIdWording = {};
  try { w = await wording(); } catch { /* advice only: said without the state */ }
  say(sameIdDifferentContentMessage(kind, shown, w));
}

/** The same, for a place whose store is not a journal (the queue's work store); the id is already one per owner. */
export function warnSameIdDifferentContentIn(store: object, kind: SameIdKind, id: string, shown: string = id, wording?: SameIdWording): void {
  if (firstTime(store, undefined, kind, id)) say(sameIdDifferentContentMessage(kind, shown, wording));
}

/** Whether this identity is told now (and remembered as told): false for one already told and not yet forgotten. */
function firstTime(store: object, org: string | undefined, kind: SameIdKind, id: string): boolean {
  let no = storeNumbers.get(store);
  if (no === undefined) storeNumbers.set(store, (no = ++storeCount));
  const identity = `${no}\u0000${kind.thing}\u0000${org ?? ''}\u0000${id}`;
  if (warnedIdentities.has(identity)) return false;
  if (warnedIdentities.size >= MAX_WARNED_IDENTITIES) {
    const oldest = warnedIdentities.values().next().value;
    if (oldest !== undefined) warnedIdentities.delete(oldest);
  }
  warnedIdentities.add(identity);
  return true;
}

/** Best effort (B40): a `console.warn` that throws (a logger that is down, a test that fails on output) never fails the work. */
function say(message: string): void {
  try {
    console.warn(message);
  } catch {
    /* advice only */
  }
}
