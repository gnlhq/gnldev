// A RUN AS ITS READER SEES IT — what `gnl.stream()` returns now that a run executes apart from the caller
// (detached.ts). It has the parts of a stream result a door reads — `fullStream`, `toUIMessageStream()`,
// `steps`, `text`, `finishReason`, `usage` — built from the run's event log through the one translation
// (event-codec.ts `decodeEvent`), so every door's encoder reads a followed run as it read the in-request
// stream: from any process, from any cursor.
//
// Ending this reader's follow (its `signal`, or cancelling its stream) ends the reading, not the run.
//
// A STEP PRODUCED AGAIN (`step-retry`, after a takeover): the log only grows, so a reader that was
// streaming the cut step has already received part of it. `steps` and `text` drop the cut attempt; a live
// `fullStream` cannot take back what it sent, so it shows at most one partial step before the new one.
import { toUIMessageStream, createUIMessageStreamResponse } from 'ai';
import type { DetachedRuns } from './detached.js';
import { readRunEvents, formatCursor, readCursor, type RunCursor, type RunEvent, type RunState } from './run-events.js';
import { DELTA_KINDS, decodeEvent, errorOf, type ErrorData } from './event-codec.js';
import type { Journal } from './journal.js';
import { RunCanceledError } from './cancel.js';
import { limitBreachFromSteps, blockedFromSteps } from './run.js';
import { LIMIT_ERROR_CODES, asRunFailure } from './errors.js';
import { markStepBoundBreach, type StepBoundBreach } from './recorded-protections.js';
import { readRunOutputOf } from './scoring.js';
import { interruptsFromSteps } from './agent-stream.js';

/** How a run ended for its reader: its last state, and what that state carries. */
/** `reason`: a canceled run's, as its cancel gave it. */
export interface RunEnding { state: RunState; interrupts?: unknown[]; error?: ErrorData; reason?: unknown }

/** The error a canceled run answers its reader and its caller with. @internal */
export function canceledOf(runId: string, ending: RunEnding): Error {
  return ending.error ? errorOf(ending.error) : new RunCanceledError(runId, ending.reason);
}

/**
 * The model library's refusals of the prompt it was given: an agent run's prompt is its request's (`messages`), so a run that
 * ended with one is the caller's to fix, and is not marked as the run's own failure.
 */
const PROMPT_REFUSALS = new Set(['AI_InvalidPromptError', 'AI_InvalidMessageRoleError', 'AI_MessageConversionError', 'AI_InvalidDataContentError']);

/** The error a failed run answers its reader and its caller with. @internal */
export function failureOf(runId: string, ending: RunEnding): Error {
  if (ending.error?.name !== undefined && PROMPT_REFUSALS.has(ending.error.name)) return errorOf(ending.error);
  const err = asRunFailure(ending.error ? errorOf(ending.error) : new Error(`run '${runId}' failed`));
  // Which run it ended, for whoever logs it (not enumerable: nothing a caller prints or sends changes).
  if (!('runId' in err)) Object.defineProperty(err, 'runId', { value: runId, enumerable: false, configurable: true, writable: true });
  return err;
}

export interface FollowedRun {
  runId: string;
  /** How the call that returned this found the run (`started`, `attached`, `finished`, `parked`, …). */
  state: string;
  /** Where this reader is (a door's `Last-Event-ID`): the last event's `seq`, or `seq.offset` mid-segment (run-events.ts). */
  cursor(): string;
  readonly fullStream: ReadableStream<any>;
  /** The answer's text, delta by delta (the AI SDK's `textStream`). */
  readonly textStream: ReadableStream<string>;
  readonly steps: Promise<any[]>;
  readonly text: Promise<string>;
  readonly finishReason: Promise<unknown>;
  readonly usage: Promise<unknown>;
  readonly totalUsage: Promise<unknown>;
  /** The run's ending as this reader saw it (undefined when the follow ended before the run did). */
  readonly ended: Promise<RunEnding | undefined>;
  toUIMessageStream(opts?: Record<string, unknown>): ReadableStream<any>;
  toUIMessageStreamResponse(opts?: Record<string, unknown> & { headers?: Record<string, string>; status?: number }): Response;
  toTextStreamResponse(init?: { headers?: Record<string, string>; status?: number }): Response;
  consumeStream(): Promise<void>;
}

const ENDINGS = new Set<RunState>(['completed', 'failed', 'canceled', 'waiting-approval', 'waiting-outcome']);

/** The steps of a run rebuilt from its events: per step, its text, tool calls, results and finish. A retried step is dropped. */
export function stepsFromEvents(events: RunEvent[]): any[] {
  const steps = new Map<number, { text: string; content: any[]; finishReason?: unknown; usage?: unknown }>();
  for (const ev of events) {
    if (ev.kind === 'step-retry') {
      const from = (ev.data as { step: number }).step;
      for (const k of [...steps.keys()]) if (k >= from) steps.delete(k);
      continue;
    }
    if (ev.step < 0) continue;
    const s = steps.get(ev.step) ?? { text: '', content: [] };
    steps.set(ev.step, s);
    const d = ev.data as any;
    if (ev.kind === 'text') s.text += d.text ?? '';
    else if (ev.kind === 'tool-call' || ev.kind === 'tool-result' || ev.kind === 'tool-error') s.content.push(decodeEvent(ev.kind, d));
    else if (ev.kind === 'step-finish') { s.finishReason = d.finishReason; s.usage = d.usage; }
  }
  return [...steps.entries()].sort((a, b) => a[0] - b[0]).map(([, s]) => ({
    content: [...(s.text ? [{ type: 'text', text: s.text }] : []), ...s.content],
    text: s.text,
    toolCalls: s.content.filter((c) => c.type === 'tool-call'),
    toolResults: s.content.filter((c) => c.type === 'tool-result'),
    finishReason: s.finishReason,
    usage: s.usage,
  }));
}

/** The text a run answers with: what its output processors returned, else its last step's. */
export async function returnedText(journal: Journal, runId: string, steps: readonly any[]): Promise<string> {
  return (await readRunOutputOf(journal, runId)) ?? steps[steps.length - 1]?.text ?? '';
}

/** Every event of a run after `after`, page by page. */
export async function allRunEvents(journal: Journal, runId: string, after = 0): Promise<RunEvent[]> {
  const out: RunEvent[] = [];
  for (let cursor = after; ;) {
    const page = await readRunEvents(journal, runId, cursor);
    if (!page.length) return out;
    out.push(...page);
    cursor = page[page.length - 1]!.seq;
  }
}

/** The ending a run's events record (its last ending status), if it has one. */
export function endingOf(events: RunEvent[]): RunEnding | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    if (ev.kind === 'status' && ENDINGS.has((ev.data as RunEnding).state)) return ev.data as RunEnding;
  }
  return undefined;
}

/**
 * Follows a detached run as a stream result. `after` is the reader's cursor (0: from the start); every
 * access to `fullStream` follows from where this reader is. The follow ends when the run ends or waits on
 * a human (`untilPause`), or when `signal` aborts. `admit`: asked at the first read; what it throws is what the reader gets.
 *
 * @internal — the registry and the doors build it from a run they admitted; a host reads `gnl.follow`.
 */
export function followedRun(runs: DetachedRuns, req: { runId: string; scope?: string; journal: Journal; after?: RunCursor | number; signal?: AbortSignal; state: string; pending?: Promise<{ from: number }>; admit?: () => Promise<void> }): FollowedRun {
  // A caller's cursor is read by `readCursor` (run-events.ts) where it arrived — refused there, before a
  // run was started or joined, when it is not one. A plain `seq` (where `start` said to read from) is read
  // by the same grammar here.
  const start = typeof req.after === 'number' ? readCursor(req.after) : req.after ?? readCursor(0);
  let cursor = start.seq;
  let offset = start.offset;
  let ending: RunEnding | undefined;
  let streamed = false;
  let left = false; // the reader cancelled its stream before the run's end
  let resolveStreamed!: () => void;
  const streamOver = new Promise<void>((r) => { resolveStreamed = r; });
  const scope = req.scope !== undefined ? { scope: req.scope } : {};
  // THE START IS STILL WAITING (`pending`): the run's holder is gone and its takeover waits out a grace. The
  // reader exists already and is TOLD so first (`waiting-takeover`), instead of reading nothing until the
  // answer; where it reads from is known when the start settles (its own cursor, when it brought one).
  let ready: Promise<void> | undefined;
  const settled = (): Promise<void> => (ready ??= req.pending ? req.pending.then((s) => { if (req.after === undefined) { cursor = s.from; offset = 0; } }) : req.admit ? req.admit() : Promise.resolve());
  let told = req.pending === undefined;

  // HOW A FAILED RUN'S STREAM ENDS: with its error, once and last. The log holds the provider's `error` event, what the
  // model's stream still said after it (`step-finish`, `finish`), then the run's `failed` with the same error: the event is
  // held until the ending tells it, and a `finish` until the run is known not to have failed. A limit or a block is the
  // exception: its stream did finish, and the steps tell it (run.ts, the post-scan contract). A run its step bound stopped has
  // nothing in its parts that tells it, so it ends like any failure: with its error, and no `finish`.
  const makeStream = (): ReadableStream<any> => {
    streamed = true;
    let it: AsyncGenerator<RunEvent> | undefined;
    let heldError: any;
    let heldFinish: any;
    let stopped = false; // a limit's or a block's sentinel went by
    const send = (c: ReadableStreamDefaultController<any>, part: any): boolean => { if (part) c.enqueue(part); return part !== undefined; };
    return new ReadableStream<any>({
      async pull(c) {
        try {
          if (!told) { told = true; c.enqueue({ type: 'gnl-status', state: 'waiting-takeover' }); return; }
          await settled();
          it ??= runs.follow({ runId: req.runId, ...scope, after: cursor, ...(offset ? { afterOffset: offset } : {}), ...(req.signal ? { signal: req.signal } : {}), untilPause: true });
          for (;;) {
            const { value: ev, done } = await it.next();
            if (done) {
              // The follow ended with no ending of the run (the reader's signal, a run deleted meanwhile): what is held is told.
              const last = heldError ?? heldFinish;
              heldError = heldFinish = undefined;
              if (send(c, last)) return;
              c.close(); resolveStreamed(); return;
            }
            // ONE PLACE, ONE ID: a delta segment is placed by its characters (after event `seq - 1`, holding `n` of
            // the segment event `seq`), live or read back. Live, the follow hands it as `seq - 1` with `offset`;
            // committed, the same segment is event `seq` and gets the same place, so a reader's `Last-Event-ID` is
            // the same on both paths and resumes at the same point (a resume from it reads event `seq` minus what it holds).
            const text = (ev.data as { text?: unknown } | undefined)?.text;
            if (ev.offset === undefined && DELTA_KINDS.has(ev.kind) && typeof text === 'string' && text !== '') {
              const held = ev.seq === cursor + 1 ? offset : 0;
              cursor = ev.seq - 1;
              offset = held + text.length;
            } else {
              cursor = ev.seq;
              offset = ev.offset ?? 0;
            }
            if (ev.kind === 'status') {
              const st = ev.data as RunEnding;
              if (ENDINGS.has(st.state)) {
                ending = st;
                const [error, finish] = [heldError, heldFinish];
                heldError = heldFinish = undefined;
                if (st.state === 'failed' && !(stopped && finish)) { c.enqueue(st.error || !error ? { type: 'error', error: failureOf(req.runId, st) } : error); return; }
                // A canceled run is told the same way: the reader of a run that was canceled mid-flight is
                // not left with a bare `done` (the ending it reads is the one `run()` throws for).
                if (st.state === 'canceled') { c.enqueue({ type: 'error', error: canceledOf(req.runId, st) }); return; }
                if (send(c, finish)) return;
              }
              continue;
            }
            const part = decodeEvent(ev.kind, ev.data);
            // Another execution took the run over and writes the step again: what the cut one said of its end is not the run's.
            if (ev.kind === 'step-retry') heldError = heldFinish = undefined;
            if (!part) continue;
            if (part.type === 'error') { heldError = part; continue; }
            if (part.type === 'finish') { heldFinish = part; continue; }
            if (part.type === 'tool-result' && (part.output?.__gnl_limit_exceeded || part.output?.__gnl_blocked)) stopped = true;
            c.enqueue(part);
            return;
          }
        } catch (e) {
          resolveStreamed();
          c.error(e);
        }
      },
      async cancel() { left = true; await it?.return(undefined); resolveStreamed(); },
    // Nothing read ahead: `cursor()` is the place of the part the reader holds, not of one queued behind it
    // (a door stamps it on the event it writes — a reconnect must resume after THAT event).
    }, { highWaterMark: 0 });
  };

  // What a reader asks after the stream: built once, from the whole log.
  let summary: Promise<{ steps: any[]; finish: any }> | undefined;
  const summarize = () => (summary ??= (async () => {
    if (streamed) await streamOver;
    // A reader that stopped reading stopped no run: its promises tell the run's end, as an in-request stream's do, not
    // what was written when it left.
    if (!streamed || (left && !ending)) {
      await settled();
      for await (const ev of runs.follow({ runId: req.runId, ...scope, after: cursor, ...(offset ? { afterOffset: offset } : {}), ...(req.signal ? { signal: req.signal } : {}), untilPause: true })) {
        // The follow's own ending too (a run whose takeover failed, detached.ts): it is not in the log read below.
        if (ev.kind === 'status' && ENDINGS.has((ev.data as RunEnding).state)) ending = ev.data as RunEnding;
      }
    }
    const events = await allRunEvents(req.journal, req.runId);
    ending ??= endingOf(events);
    const finish = [...events].reverse().find((e) => e.kind === 'finish');
    const steps = stepsFromEvents(events);
    // A question asked where no event was written (a direct call on the run, detached.ts `recordPastLog`) is in the ending alone;
    // every door reads the questions from the steps, so it is put where its call's result stands.
    if (ending?.state === 'waiting-approval' && ending.interrupts?.length && !interruptsFromSteps(steps).length) {
      if (!steps.length) steps.push({ content: [], text: '', toolCalls: [], toolResults: [] });
      const parts = (ending.interrupts as Array<{ toolCallId?: unknown; toolName?: unknown; args?: unknown }>).map((q) => ({ type: 'tool-result', toolCallId: q.toolCallId, toolName: q.toolName, input: q.args, output: { __gnl_suspend: q } }));
      steps[steps.length - 1].content.push(...parts);
      steps[steps.length - 1].toolResults.push(...parts);
    }
    // A run its step bound stopped has no sentinel among its calls: the ending names it, and its last step is marked again (run.ts composeStopWhen).
    const stop = ending?.state === 'failed' ? ending.error : undefined;
    const detail = stop?.detail as StepBoundBreach['detail'] | undefined;
    if (stop?.code === LIMIT_ERROR_CODES.runLimitExceeded && detail?.kind === 'maxSteps' && steps.length) markStepBoundBreach(steps[steps.length - 1], { kind: 'maxSteps', message: stop.message, detail });
    return { steps, finish: finish?.data };
  })());

  const ofEnd = <T>(read: (s: { steps: any[]; finish: any }) => T | Promise<T>): Promise<T> => {
    const p = summarize().then((s) => {
      if (ending?.state === 'canceled') throw canceledOf(req.runId, ending);
      // A limit or a block is told in the steps, whose stream did finish: they stay readable (only `text` rejects).
      if (ending?.state === 'failed' && !limitBreachFromSteps(s.steps) && !blockedFromSteps(s.steps)) throw failureOf(req.runId, ending);
      return read(s);
    });
    p.catch(() => { /* told to whoever awaits it: a result read for its stream alone is no unhandled rejection */ });
    return p;
  };

  const result: FollowedRun = {
    runId: req.runId,
    state: req.state,
    cursor: () => formatCursor(cursor, offset),
    get fullStream() { return makeStream(); },
    get textStream() {
      return makeStream().pipeThrough(new TransformStream<any, string>({ transform(p, c) { if (p.type === 'text-delta' && p.text) c.enqueue(p.text); } }));
    },
    // THE PROMISES THAT DESCRIBE THE RUN'S END reject when it was canceled or failed, with the error its stream ended
    // with: what was streamed before is not the run's answer (run.ts STREAM_END_PROPS, the same rule and why).
    get steps() { return ofEnd((s) => s.steps); },
    // What the run RETURNED (its output processors' text), as `gnl.run` answers it; no processor changed it: as the AI SDK's
    // result, the text of the LAST step (the answer), not of every step.
    // A run that ended in an error rejects its text, as the in-request stream's did — a reader awaiting
    // the answer learns that there is none (and why), instead of reading an empty one.
    get text() { return ofEnd((s) => { if (ending?.state === 'failed') throw failureOf(req.runId, ending); return returnedText(req.journal, req.runId, s.steps); }); },
    get finishReason() { return ofEnd((s) => s.finish?.finishReason); },
    get usage() { return ofEnd((s) => s.finish?.totalUsage); },
    get totalUsage() { return ofEnd((s) => s.finish?.totalUsage); },
    get ended() { return summarize().then(() => ending); },
    toUIMessageStream(opts = {}) {
      // The AI SDK's converter knows no `gnl-status` part: it is taken out of the parts and written as a
      // transient data chunk (`data-gnl-status`, never kept in the message) the moment it arrives — before
      // the converter has anything to say, which is the whole point of telling a waiting reader.
      let note: ((state: unknown) => void) | undefined;
      const parts = makeStream().pipeThrough(new TransformStream<any, any>({ transform(p, c) { if (p?.type === 'gnl-status') note?.(p.state); else c.enqueue(p); } }));
      const reader = (toUIMessageStream({ stream: parts, ...opts } as any) as ReadableStream<any>).getReader();
      return new ReadableStream<any>({
        start(c) { note = (state) => c.enqueue({ type: 'data-gnl-status', data: { state }, transient: true }); },
        async pull(c) { const { done, value } = await reader.read(); if (done) c.close(); else c.enqueue(value); },
        cancel(reason) { return reader.cancel(reason); },
      });
    },
    toUIMessageStreamResponse(opts = {}) {
      const { headers, status, ...rest } = opts;
      return createUIMessageStreamResponse({ stream: result.toUIMessageStream(rest), ...(headers ? { headers } : {}), ...(status ? { status } : {}) } as any);
    },
    toTextStreamResponse(init = {}) {
      return new Response(result.textStream.pipeThrough(new TextEncoderStream()), { status: init.status ?? 200, headers: { 'content-type': 'text/plain; charset=utf-8', ...(init.headers ?? {}) } });
    },
    async consumeStream() { const r = makeStream().getReader(); while (!(await r.read()).done) { /* drain */ } },
  };
  return result;
}
