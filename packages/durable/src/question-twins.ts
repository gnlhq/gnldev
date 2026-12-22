// WHAT A QUESTION HAS SEEN (K-12, K12-34 … K12-38): the twins a suspended question has named, built in one place and read in one
// place. A twin is another call doing the same work (identical arguments, the same declared business identity in another
// channel, or similar work the semantic layer found). A question that names one tells the person "this work completed" or "this
// work has not finished, it may have run"; an approval answers the question as it was asked, so when it arrives the engine
// compares the twins as they are now against what the person was shown.
//
// Four rounds each missed one reader or one writer of the fields that hold this, because every site read and wrote a free-form
// object. So this module is the ONLY code that touches them (`only-one-module-reads-or-writes-what-a-question-has-seen.test.ts`
// fails on any other):
//   - `questionTwins` builds the twin part of every suspended question, in ONE shape;
//   - `seenTwinsOf` reads it, from that shape and from the older ones;
//   - small helpers answer the decisions the engine takes on it (`namesAnyTwin`, `lookedForTwins`, `seesTwin`), so no caller
//     reads a raw field.
//
// THE SHAPE (written): `twinCalls` is the complete seen list: every twin any question of the call's re-ask chain has named, each
// with the state it had when it was named. Every entry has the same fields: `runId`, `toolCallId`, `key` (where the twin's own
// call record is kept), `match`, `state`, plus the semantic decorations (`priorCanonical`, `priorHash`, `amountsDiffer`) when the
// twin was found that way. `twin` is the state of the twin this question names, or 'none' for a question that looked for a twin
// and found none (its approval still looks again: a twin can appear since). `twinCall` is no longer written.
//
// THE SHAPES (read):
//   - this one;
//   - before K12-34: one `twin` + one `twinCall`, no list — a list of one, in the state `twin` gave;
//   - 0.18: no twin fields at all — an empty list. A 0.18 duplicate question still looked for a twin (it is about one).
import type { Journal } from './journal.js';
import type { RepeatFacts } from './question-text.js';
import { callRecordKeyOf, type SideWork } from './call-standing.js';

/** The state a twin had when a question named it. */
export type TwinState = 'in-flight' | 'completed';
/** What a question says about the same work: none found, or the state of the twin it names. */
export type TwinStanding = 'none' | TwinState;
/** The call the same work stands under, and how it was recognised. */
export type TwinCall = { runId?: string; toolCallId: string; key?: string; match: RepeatFacts['match']; priorCanonical?: string; amountsDiffer?: string[]; priorHash?: string };
/** A twin a question named, with the state it had when it was named. */
export type NamedTwin = TwinCall & { state: TwinState };
/** The twin part of a suspended question, in any shape it was ever written in (read through this module only). */
export type QuestionTwins = { kind?: string; twin?: TwinStanding; twinCall?: TwinCall; twinCalls?: NamedTwin[] };

/** Two references to the same twin: the same call of the same run. */
export const sameTwin = (a: { runId?: string; toolCallId: string }, b: { runId?: string; toolCallId: string }): boolean =>
  a.toolCallId === b.toolCallId && (a.runId ?? '') === (b.runId ?? '');

/**
 * THE ONE READER: the twins the question has named (its whole re-ask chain), each in the state it had when it was named. A
 * question from before the list (one `twinCall`) is a list of one, in the state its `twin` gave; a question that named nothing,
 * or a 0.18 one, is the empty list.
 */
export function seenTwinsOf(sus: QuestionTwins | undefined): NamedTwin[] {
  if (!sus) return [];
  if (Array.isArray(sus.twinCalls) && sus.twinCalls.length > 0) return sus.twinCalls;
  return sus.twinCall ? [{ ...sus.twinCall, state: sus.twin === 'completed' ? 'completed' : 'in-flight' }] : [];
}

/** Did the question name any twin? */
export const namesAnyTwin = (sus: QuestionTwins | undefined): boolean => seenTwinsOf(sus).length > 0;

/**
 * Did the question look for a twin when it was asked? It named one; or it found none and said so ('none'); or it is the
 * semantic gate's or the duplicate policy's own question, which is about a twin by what it is (a 0.18 one carries no field).
 * A question that never looked (no conversation to look in, a plain question from before) is answered as it always was.
 */
export const lookedForTwins = (sus: QuestionTwins | undefined): boolean =>
  sus !== undefined && (namesAnyTwin(sus) || sus.twin !== undefined || sus.kind === 'semantic' || sus.kind === 'duplicate');

/** Has the question shown the person this call (`runId`/`toolCallId`) as a twin? */
export const seesTwin = (sus: QuestionTwins | undefined, ref: { runId?: string; toolCallId: string }): boolean =>
  seenTwinsOf(sus).some((c) => sameTwin(c, ref));

/** Has the question shown the person a twin that had not finished when it was named? */
export const seesUnfinishedTwin = (sus: QuestionTwins | undefined): boolean => seenTwinsOf(sus).some((c) => c.state === 'in-flight');

/** The question with its twin part taken out: what a question asked again keeps of the one before (the new one is built here). */
export function withoutTwins<T extends QuestionTwins>(sus: T): Omit<T, 'twin' | 'twinCall' | 'twinCalls'> {
  const { twin: _twin, twinCall: _twinCall, twinCalls: _twinCalls, ...rest } = sus;
  return rest;
}

/** The work a twin stands for, in each form its side record can be stored under (call-standing.ts `SideWork`, the AG3 rule). */
export type TwinWorks = (c: TwinCall) => Promise<readonly SideWork[]>;

/** One entry of the list: the same fields on every path, `key` found where the path did not carry it. */
async function entryOf(journal: Journal, c: NamedTwin, worksOf?: TwinWorks): Promise<NamedTwin> {
  // The key is where the twin's own record is kept, found as the standing read finds it (its own key, a mirror, a window
  // claim). A path that read an in-flight marker or id did not carry it. An entry carries `key` only when it names a record
  // of THIS call's own work: no record (a twin whose record is not there to name), and a record there of OTHER work (a run
  // id used again after its records were swept, AG3), read the same — no key; the twin is read by its run and call id.
  let key = c.key;
  if (key === undefined && c.runId) {
    try { key = await callRecordKeyOf(journal, { runId: c.runId, toolCallId: c.toolCallId }, worksOf ? await worksOf(c) : undefined); } catch { key = undefined; }
  }
  return {
    ...(c.runId !== undefined ? { runId: c.runId } : {}),
    toolCallId: c.toolCallId,
    ...(key !== undefined ? { key } : {}),
    match: c.match,
    state: c.state,
    ...(c.priorCanonical !== undefined ? { priorCanonical: c.priorCanonical } : {}),
    ...(c.priorHash !== undefined ? { priorHash: c.priorHash } : {}),
    ...(c.amountsDiffer !== undefined && c.amountsDiffer.length > 0 ? { amountsDiffer: c.amountsDiffer } : {}),
  };
}

/** `list` with `c` in its state now: it replaces the same twin, or joins the list. */
const withTwin = (list: readonly NamedTwin[], c: NamedTwin): NamedTwin[] =>
  list.some((x) => sameTwin(x, c)) ? list.map((x) => (sameTwin(x, c) ? c : x)) : [...list, c];

/**
 * THE ONE CONSTRUCTOR of the twin part of a suspended question. `seen`: what the person has seen so far (the decided question's
 * `seenTwinsOf`, or nothing for a fresh call). `names`: the twin this question names, in its state now — it replaces the same twin
 * in `seen` (a twin that worsened), or joins the list (a twin that appeared since). `also`: a completed twin the question tells
 * of beside the one it names — a success recorded on the named holder's marker while it runs (K12-40) — joined the same way. No
 * `names`: the question looked for a twin and found none. `worksOf`: the work each twin stands for, so a `key` is pinned only
 * from a record of that work (AG3). The result is spread into the question.
 */
export async function questionTwins(journal: Journal, q: { seen?: readonly NamedTwin[]; names?: NamedTwin; also?: NamedTwin }, worksOf?: TwinWorks): Promise<{ twin: TwinStanding; twinCalls?: NamedTwin[] }> {
  const seen = q.seen ?? [];
  const named = q.names;
  if (!named && seen.length === 0) return { twin: 'none' };
  const withAlso = named !== undefined && q.also !== undefined && !sameTwin(q.also, named) ? withTwin(seen, q.also) : [...seen];
  const list = named === undefined ? withAlso : withTwin(withAlso, named);
  const twinCalls = await Promise.all(list.map((c) => entryOf(journal, c, worksOf)));
  return { twin: named ? named.state : twinCalls[twinCalls.length - 1]!.state, twinCalls };
}
