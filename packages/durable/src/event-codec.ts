// THE RUN EVENT SCHEMA (v1) — how a detached run's stream is kept in its event log, and the ONE place it
// is translated to and from the AI SDK's stream parts.
//
// The log is persistent data: it outlives the library that produced it. Keeping the AI SDK's own part
// objects would tie every stored run to one release of that library — a renamed field, a new part type,
// and the runs written before it no longer read. So the log holds GNL's own small vocabulary, versioned
// (`v`), and this module is the only code that knows both sides: `encodePart` when the executor writes,
// `decodeEvent` when a reader rebuilds a stream a door's encoder (REST SSE, AG-UI, useChat) can read.
//
// The vocabulary keeps what a reader needs and nothing a provider sent for itself: text, reasoning, tool
// calls and their results (sentinels included — the doors' encoders hide them, as they always did), steps,
// sources, files (media type + base64), errors (message, name, code, detail, a provider failure's status,
// credential-free URL and a short masked body excerpt, and a bounded stack — never headers or a full body).

import * as EngineErrors from './errors.js';
import { RunCanceledError } from './cancel.js';
import { RunErasedError } from './erasure-fence.js';
import * as LimitErrors from './limits.js';
import type { RunOutcomeRecord } from './journal.js';
import { ProcessorTripwire, ProcessorRetry, RetryExhaustedByProcessorError } from './processor.js';

/** The schema version every event this module writes carries. */
export const RUN_EVENT_VERSION = 1;

/**
 * An error as an event keeps it: what a door classifies it by — name, code, detail, and for a provider's
 * failure its HTTP status and `Retry-After` (a door answers 429/502/504 from them), the URL it called
 * (origin + path, no query) and a short masked excerpt of its body — the clue a bare "Not Found" lacks.
 * `stack`: the error's own stack, bounded (STACK_LINES), so the error a caller catches points at the line
 * that threw — rebuilt from the event, it used to point at this file. Never a provider's other headers.
 * The message and the stack are masked (`maskSecrets`), as the body is: the event leaves the process.
 * `processor`: the processor that refused the run (a `ProcessorTripwire`'s and its kin's own field).
 */
export interface ErrorData { message: string; name?: string; code?: string; detail?: unknown; processor?: string; statusCode?: number; retryAfter?: string; url?: string; responseBody?: string; upstreamModel?: string; upstreamProvider?: string; stack?: string }

/** How much of a stack an event keeps: the frames that say where, not an unbounded trace. */
const STACK_LINES = 12;
const STACK_CHARS = 2500;
function boundedStack(stack: unknown): string | undefined {
  if (typeof stack !== 'string' || stack === '') return undefined;
  const cut = stack.split('\n').slice(0, STACK_LINES + 1).join('\n');
  return EngineErrors.maskSecrets(cut.length > STACK_CHARS ? cut.slice(0, STACK_CHARS) : cut);
}

export function errorData(e: unknown): ErrorData {
  // A retry wrapper's own message says nothing; its last attempt's error is the failure.
  const r = e as { name?: unknown; lastError?: unknown } | null;
  const x = (r?.name === 'AI_RetryError' && r.lastError ? r.lastError : e) as { message?: unknown; name?: unknown; code?: unknown; detail?: unknown; statusCode?: unknown; responseHeaders?: Record<string, unknown>; url?: unknown; responseBody?: unknown; upstreamModel?: unknown; upstreamProvider?: unknown; stack?: unknown } | null;
  const retryAfter = x?.responseHeaders?.['retry-after'] ?? x?.responseHeaders?.['Retry-After'];
  const url = typeof x?.statusCode === 'number' ? EngineErrors.safeUpstreamUrl(x.url) : undefined;
  const responseBody = typeof x?.statusCode === 'number' ? EngineErrors.safeUpstreamBody(x.responseBody) : undefined;
  const stack = boundedStack(x?.stack);
  return {
    message: EngineErrors.maskSecrets(String(x?.message ?? e)),
    ...(typeof x?.name === 'string' && x.name !== 'Error' ? { name: x.name } : {}),
    ...(typeof x?.code === 'string' ? { code: x.code } : {}),
    ...(x?.detail !== undefined ? { detail: plain(x.detail) } : {}),
    ...(typeof (x as { processor?: unknown } | null)?.processor === 'string' ? { processor: (x as { processor: string }).processor } : {}),
    ...(typeof x?.statusCode === 'number' ? { statusCode: x.statusCode } : {}),
    ...(typeof retryAfter === 'string' ? { retryAfter } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(responseBody !== undefined ? { responseBody } : {}),
    // Which model raised it (withUpstreamModel): the one clue a URL like `/v1/responses` does not carry.
    ...(typeof x?.upstreamModel === 'string' ? { upstreamModel: x.upstreamModel } : {}),
    ...(typeof x?.upstreamProvider === 'string' ? { upstreamProvider: x.upstreamProvider } : {}),
    ...(stack !== undefined ? { stack } : {}),
  };
}

/** The engine's own error classes, by name: an error read back from the log is an instance of its class again. */
const ERROR_CLASSES = new Map<string, { prototype: Error }>(
  ([...Object.values(EngineErrors), RunCanceledError, RunErasedError, ProcessorTripwire, ProcessorRetry, RetryExhaustedByProcessorError, ...Object.values(LimitErrors)] as unknown[])
    .filter((v): v is { prototype: Error; name: string } => typeof v === 'function' && (v as { prototype?: unknown }).prototype instanceof Error)
    .map((c) => [c.name, c]),
);

/**
 * An event's error back as an Error: an instance of the engine's class of the same name when there is one
 * (a caller's `instanceof` keeps working), with its name, code and detail — a door classifies it as it
 * classified the original.
 */
export function errorOf(e: ErrorData | undefined): Error {
  const cls = e?.name ? ERROR_CLASSES.get(e.name) : undefined;
  const err = (cls ? Object.create(cls.prototype) : new Error(e?.message ?? 'error')) as Error & { code?: string; detail?: unknown };
  if (cls) Object.defineProperty(err, 'message', { value: e?.message ?? 'error', writable: true, configurable: true });
  if (e?.name) err.name = e.name;
  if (e?.code) err.code = e.code;
  if (e?.detail !== undefined) err.detail = e.detail;
  if (e?.processor !== undefined) Object.assign(err, { processor: e.processor });
  if (e?.statusCode !== undefined) Object.assign(err, { statusCode: e.statusCode, ...(e.retryAfter !== undefined ? { responseHeaders: { 'retry-after': e.retryAfter } } : {}), ...(e.url !== undefined ? { url: e.url } : {}), ...(e.responseBody !== undefined ? { responseBody: e.responseBody } : {}) });
  if (e?.upstreamModel !== undefined) Object.defineProperty(err, 'upstreamModel', { value: e.upstreamModel, writable: true, configurable: true });
  if (e?.upstreamProvider !== undefined) Object.defineProperty(err, 'upstreamProvider', { value: e.upstreamProvider, writable: true, configurable: true });
  // The original's stack, when the event kept one: the frame that threw, not `errorOf`.
  if (e?.stack) Object.defineProperty(err, 'stack', { value: e.stack, writable: true, configurable: true });
  return err;
}

/** A run's recorded failure (`readRunOutcome`) in an event's form: what the record keeps of the error it failed with. @internal */
export function failureDataOf(o: RunOutcomeRecord): ErrorData {
  return {
    message: o.error ?? 'the run failed',
    ...(o.errorName ? { name: o.errorName } : {}), ...(o.errorCode ? { code: o.errorCode } : {}), ...(o.errorStatus !== undefined ? { statusCode: o.errorStatus } : {}),
    ...(o.errorUrl ? { url: o.errorUrl } : {}), ...(o.errorBody ? { responseBody: o.errorBody } : {}),
    ...(o.errorModel ? { upstreamModel: o.errorModel } : {}), ...(o.errorProvider ? { upstreamProvider: o.errorProvider } : {}),
  };
}

/** A run's recorded failure as the error its caller got: what a door that only reads the run answers with (`endAnswerOf`, `publicEndingOf`). */
export function recordedFailure(o: RunOutcomeRecord): Error {
  return EngineErrors.asRunFailure(errorOf(failureDataOf(o)));
}

const plain = (v: unknown): any => (v === undefined ? undefined : JSON.parse(JSON.stringify(v, (_k, x) => (x instanceof Error ? errorData(x) : x instanceof Uint8Array ? undefined : x)) ?? 'null'));

/** The kinds of a stream's events (the executor adds `status`, `step-retry` and `tool-attempt`). Deltas are the coalescable ones. */
export const DELTA_KINDS = new Set(['text', 'reasoning', 'tool-input-delta']);

/** A stream part as an event (`kind`, `data`), or undefined for a part the log does not keep. */
export function encodePart(part: any): { kind: string; data: Record<string, unknown> } | undefined {
  switch (part?.type) {
    case 'start': return { kind: 'start', data: {} };
    case 'start-step': return { kind: 'step-start', data: {} };
    case 'text-start': return { kind: 'text-start', data: { id: part.id } };
    case 'text-delta': return { kind: 'text', data: { id: part.id, text: part.text ?? part.delta ?? '' } };
    case 'text-end': return { kind: 'text-end', data: { id: part.id } };
    case 'reasoning-start': return { kind: 'reasoning-start', data: { id: part.id } };
    case 'reasoning-delta': return { kind: 'reasoning', data: { id: part.id, text: part.text ?? part.delta ?? '' } };
    case 'reasoning-end': return { kind: 'reasoning-end', data: { id: part.id } };
    case 'tool-input-start': return { kind: 'tool-input-start', data: { id: part.id ?? part.toolCallId, toolName: part.toolName } };
    case 'tool-input-delta': return { kind: 'tool-input-delta', data: { id: part.id ?? part.toolCallId, text: part.delta ?? '' } };
    case 'tool-input-end': return { kind: 'tool-input-end', data: { id: part.id ?? part.toolCallId } };
    case 'tool-call': return { kind: 'tool-call', data: { toolCallId: part.toolCallId, toolName: part.toolName, input: plain(part.input), ...(part.dynamic ? { dynamic: true } : {}) } };
    case 'tool-result': return { kind: 'tool-result', data: { toolCallId: part.toolCallId, toolName: part.toolName, input: plain(part.input), output: plain(part.output), ...(part.preliminary ? { preliminary: true } : {}), ...(part.dynamic ? { dynamic: true } : {}) } };
    case 'tool-error': return { kind: 'tool-error', data: { toolCallId: part.toolCallId, toolName: part.toolName, input: plain(part.input), error: errorData(part.error), ...(part.dynamic ? { dynamic: true } : {}) } };
    case 'source': return { kind: 'source', data: plain({ ...part, type: undefined }) };
    case 'file': return { kind: 'file', data: { mediaType: part.file?.mediaType, base64: part.file?.base64 } };
    case 'finish-step': return { kind: 'step-finish', data: { finishReason: plain(part.finishReason), usage: plain(part.usage) } };
    case 'finish': return { kind: 'finish', data: { finishReason: plain(part.finishReason), totalUsage: plain(part.totalUsage) } };
    case 'error': return { kind: 'error', data: { error: errorData(part.error) } };
    default: return undefined; // 'abort', 'raw' and anything unknown: transport-internal or the provider's own
  }
}

const NO_RESPONSE = { id: '', timestamp: new Date(0), modelId: '' };

/** An event as the stream part a door's encoder reads, or undefined for an executor event (status, step-retry, tool-attempt). */
export function decodeEvent(kind: string, data: any): any {
  switch (kind) {
    case 'start': return { type: 'start' };
    case 'step-start': return { type: 'start-step', request: {}, warnings: [] };
    case 'text-start': return { type: 'text-start', id: data.id };
    case 'text': return { type: 'text-delta', id: data.id, text: data.text };
    case 'text-end': return { type: 'text-end', id: data.id };
    case 'reasoning-start': return { type: 'reasoning-start', id: data.id };
    case 'reasoning': return { type: 'reasoning-delta', id: data.id, text: data.text };
    case 'reasoning-end': return { type: 'reasoning-end', id: data.id };
    case 'tool-input-start': return { type: 'tool-input-start', id: data.id, toolName: data.toolName };
    case 'tool-input-delta': return { type: 'tool-input-delta', id: data.id, delta: data.text };
    case 'tool-input-end': return { type: 'tool-input-end', id: data.id };
    case 'tool-call': return { type: 'tool-call', toolCallId: data.toolCallId, toolName: data.toolName, input: data.input, ...(data.dynamic ? { dynamic: true } : {}) };
    case 'tool-result': return { type: 'tool-result', toolCallId: data.toolCallId, toolName: data.toolName, input: data.input, output: data.output, ...(data.preliminary ? { preliminary: true } : {}), ...(data.dynamic ? { dynamic: true } : {}) };
    case 'tool-error': return { type: 'tool-error', toolCallId: data.toolCallId, toolName: data.toolName, input: data.input, error: errorOf(data.error), ...(data.dynamic ? { dynamic: true } : {}) };
    case 'source': return { type: 'source', ...data };
    case 'file': return { type: 'file', file: { mediaType: data.mediaType, base64: data.base64 } };
    case 'step-finish': return { type: 'finish-step', finishReason: data.finishReason, usage: data.usage, response: NO_RESPONSE, providerMetadata: undefined };
    case 'finish': return { type: 'finish', finishReason: data.finishReason, totalUsage: data.totalUsage };
    case 'error': return { type: 'error', error: errorOf(data.error) };
    default: return undefined;
  }
}
