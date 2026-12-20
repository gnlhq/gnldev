import type { JournalReader } from './journal.js';
import { DEFAULT_PRICING, priceFor, costOf, effectivePricingTable, type ModelPricing } from './pricing.js';
import { flattenUsage, finishReasonText } from './sdk-compat.js';
import { refuseUnknownNames } from '@gnldev/options';
import { RUN_COST_NAMES } from './option-names.js';
import { portOfGiven } from './store/link.js';
import type { RunCostOptions } from './contract/store-shapes.js';
import { storeModelSteps } from './store-run-view.js';
export type { RunCostOptions } from './contract/store-shapes.js';

// Cost ledger & trace export — computed POST-HOC from the journal → exact, deterministic, replayable.
// (As opposed to a typical "approximate/async" cost guard: ours is derived verbatim from journaled usage.)

export interface RunCost {
  runId: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** Input tokens written to the provider's cache (billed at the row's `cacheWritePer1M`). */
  cacheWriteTokens: number;
  totalTokens: number;
  modelCalls: number;
  toolCalls: number;
  costUsd: number;
  byModel: Record<string, { calls: number; tokens: number; costUsd: number }>;
}


/** Usage+cost extracted from a single model-step record — factored out so `getRunCost`'s inner loop
 * AND limits.ts's O(1) incremental counting (see limits.ts `applyModelStep`) SHARE the SAME pricing
 *  logic (single source of truth — duplicating price computation in two places would risk DRIFT). */
export interface ModelStepUsage {
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  costUsd: number;
  modelId: string;
  /**
   * Was `modelId` actually found in the pricing table? When false, `costUsd` is 0 because nothing
   * could price it -- NOT because the step was free. Callers that enforce a spend ceiling have to
   * tell those apart; a run priced entirely at $0 will never cross `maxCostUsd`.
   */
  priced: boolean;
}

/**
 * Returns `undefined` if the record has no `usage` at all (e.g. an unexpected/corrupt record) —
 * the caller should interpret this as "this step does not contribute to the count" (SAME as
 * getRunCost's existing `continue`).
 */
/**
 * The three facts every reader needs off a model record, resolved for BOTH record shapes.
 *
 * A streamDurable record has the shape `{ parts, rest }` (durable-model.ts wrapStream): `usage` is not
 * at the top level but in the 'finish' part, `finishReason` sits beside it there, and the model's
 * identity arrives as a `response-metadata` part. The generateText shape (top-level `usage`,
 * `response.modelId`) is tried FIRST, so existing generate records behave exactly as before.
 *
 * This lives in one function because the last time the rule was written per-caller, only the caller
 * that was being fixed got it: the cost path learned the stream shape and `toTraceSpans` did not, so
 * the ceiling fired correctly while every OTel span for the same run still reported 0 tokens and an
 * undefined model. Two readers, one rule — a second reader must not be able to miss it again.
 */
export function modelRecordFacts(value: unknown): { usage: unknown; modelId: string | undefined; configuredModelId: string | undefined; finishReason: unknown } {
  const v: any = value;
  const parts: any[] | undefined = Array.isArray(v?.parts) ? v.parts : undefined;
  const finish = parts?.find((p: any) => p?.type === 'finish');
  return {
    usage: v?.usage ?? finish?.usage,
    modelId: v?.response?.modelId ?? v?.rest?.response?.modelId
      ?? parts?.find((p: any) => p?.type === 'response-metadata')?.modelId,
    // What the model was CONFIGURED with (durable-model.ts). Kept apart from `modelId` because it is the
    // weakest witness: the response's own id wins, and so does a caller's explicit `opts.modelId`.
    configuredModelId: typeof v?.configuredModelId === 'string' ? v.configuredModelId : undefined,
    finishReason: v?.finishReason ?? finish?.finishReason,
  };
}

export function usageAndCostFromModelValue(value: unknown, opts: RunCostOptions = {}): ModelStepUsage | undefined {
  refuseUnknownNames('usageAndCostFromModelValue', opts, RUN_COST_NAMES);
  const table = opts.pricing ?? DEFAULT_PRICING;
  const facts = modelRecordFacts(value);
  if (!facts.usage) return undefined;
  const { usage } = facts;
  // Through the compat layer, not field-by-field: this is the one funnel every token/cost read
  // passes, so reading the raw object here is what silently disabled every spend ceiling.
  const flat = flattenUsage(usage);
  const { inputTokens: inp, outputTokens: outp, cachedTokens: cached, cacheWriteTokens: written, totalTokens: total } = flat;
  // Measured against a live provider: a generate record's `response` carries
  // ["id","modelId","timestamp","headers","body"] while a stream record's carries ONLY ["headers"], so
  // every streamDurable step used to price as 'unknown' — priceFor returned nothing, costUsd was 0 and
  // maxCostUsd could not fire at ANY threshold on the streaming path. One real call, same model, same
  // table, 158 vs 161 tokens: generate $0.303, stream $0.
  // A response that names no model (a proxy, a middleware, a local server) used to leave 'unknown' here:
  // priced $0, so a `maxCostUsd` over it could never fire. The configured id is the last witness.
  const modelId = facts.modelId ?? opts.modelId ?? facts.configuredModelId ?? 'unknown';
  const pricing = priceFor(modelId, table);
  // costOf reads FLAT fields, so it must be handed the flattened object — a nested usage would
  // price every step at zero.
  const costUsd = pricing ? costOf(flat, pricing) : 0;
  // Reported, not warned about. This funnel also serves plain cost REPORTING, where an unpriced
  // model is unremarkable -- every mock model in a test suite is unpriced and always will be. The
  // warning belongs where the silence is actually dangerous: at a configured maxCostUsd ceiling
  // (see limits.ts). Warning here instead meant an ordinary durable run printed to stderr, which
  // is how test/suspend-cross-process.test.ts caught it.
  return { inputTokens: inp, outputTokens: outp, cachedTokens: cached, cacheWriteTokens: written, totalTokens: total, costUsd, modelId, priced: !!pricing };
}

/** Approximate token count: the char/4 heuristic the engine's other packages use (`approxTokens` in @gnldev/memory and @gnldev/processors); not a tokenizer. */
export function approxTokens(text: string): number {
  return Math.ceil((text?.length ?? 0) / 4);
}

/**
 * What a streamed step cost when the process that made it died before the stream finished (its record is still
 * `partial`). Never 0: a step whose usage is unknown is not a free step.
 *  1. the usage the record itself carries, if it has any;
 *  2. else the LARGEST step this run recorded before it (`prior`: tokens and cost each, separately) — the run
 *     has shown what one of its steps can cost;
 *  3. else (the run has no earlier step) an estimate: the input tokens of the request it sent
 *     (`estimatedInputTokens`, written with the first checkpoint) plus the output it recorded, by the char/4
 *     heuristic, priced by the table.
 * The known limit (either way): a cut step that really cost more than its charge lets the run pass `maxTokens` /
 * `maxCostUsd` by SEVERAL steps, a first step or a later one; only `maxSteps` bounds it.
 * `undefined` for a record that is not partial.
 */
export function partialStepUsage(value: unknown, opts: RunCostOptions = {}, prior?: { totalTokens: number; costUsd: number; modelId?: string }): ModelStepUsage | undefined {
  const v: any = value;
  if (v?.partial !== true) return undefined;
  const known = usageAndCostFromModelValue(value, opts);
  if (known) return known;
  const modelId = modelRecordFacts(value).modelId ?? opts.modelId ?? (typeof v.configuredModelId === 'string' ? v.configuredModelId : prior?.modelId ?? 'unknown');
  if (prior) return { inputTokens: prior.totalTokens, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, totalTokens: prior.totalTokens, costUsd: prior.costUsd, modelId, priced: true };
  const parts: any[] = Array.isArray(v.parts) ? v.parts : [];
  let out = 0;
  for (const p of parts) {
    if (typeof p?.delta === 'string') out += approxTokens(p.delta);
    else if (typeof p?.text === 'string') out += approxTokens(p.text);
    else if (p?.type === 'tool-call') out += approxTokens(String(p.toolName ?? '')) + approxTokens(typeof p.input === 'string' ? p.input : JSON.stringify(p.input ?? ''));
  }
  const inp = typeof v.estimatedInputTokens === 'number' ? v.estimatedInputTokens : 0;
  const pricing = priceFor(modelId, opts.pricing ?? DEFAULT_PRICING);
  const flat = { inputTokens: inp, outputTokens: out, cachedTokens: 0, cacheWriteTokens: 0, totalTokens: inp + out };
  return { ...flat, costUsd: pricing ? costOf(flat as never, pricing) : 0, modelId, priced: !!pricing };
}

/**
 * The cost of many runs at once (`gnl runs`' cost column): each run's model steps read in one store read per page
 * (`storeModelSteps`), priced as `getRunCost` prices them, by the table given or the store's price table read once.
 * Only the model-step figures (no tool count). @internal — plumbing for the CLI.
 */
export async function getRunCosts(
  reader: JournalReader,
  runIds: readonly string[],
  opts: RunCostOptions = {},
): Promise<Map<string, Omit<RunCost, 'toolCalls'>>> {
  refuseUnknownNames('getRunCosts', opts, RUN_COST_NAMES);
  portOfGiven(reader, 'getRunCosts');
  const resolved: RunCostOptions = opts.pricing ? opts : { ...opts, pricing: await effectivePricingTable(reader as never) };
  const steps = await storeModelSteps(reader as object, runIds);
  const out = new Map<string, Omit<RunCost, 'toolCalls'>>();
  for (const runId of runIds) {
    const c: Omit<RunCost, 'toolCalls'> = { runId, inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, totalTokens: 0, modelCalls: 0, costUsd: 0, byModel: {} };
    for (const value of steps.get(runId) ?? []) {
      const u = usageAndCostFromModelValue(value, resolved);
      if (!u) continue;
      c.modelCalls++;
      c.inputTokens += u.inputTokens;
      c.outputTokens += u.outputTokens;
      c.cachedTokens += u.cachedTokens;
      c.cacheWriteTokens += u.cacheWriteTokens;
      c.totalTokens += u.totalTokens;
      c.costUsd += u.costUsd;
      const bm = c.byModel[u.modelId] ?? { calls: 0, tokens: 0, costUsd: 0 };
      bm.calls++;
      bm.tokens += u.totalTokens;
      bm.costUsd += u.costUsd;
      c.byModel[u.modelId] = bm;
    }
    out.set(runId, c);
  }
  return out;
}

export async function getRunCost(
  reader: JournalReader,
  runId: string,
  opts: RunCostOptions = {},
): Promise<RunCost> {
  refuseUnknownNames('getRunCost', opts, RUN_COST_NAMES);
  // The store's pricing document (`__pricing__`), when the caller did not hand us a table. Provider list prices
  // change on their own schedule, and a table compiled into this package can only be corrected by
  // shipping a release — the wrong loop for someone whose ceiling is mispriced today.
  // `effectivePricingTable`/`readPricing` were exported and documented for exactly this, and NOTHING in
  // the product ever called them: measured, a `__pricing__` doc naming a model still produced costUsd 0,
  // so the escape hatch the docs point at did not exist.
  // The stored table is read through the reader's store port: a hand-made reader has none and is refused, the
  // refusal naming both ways out (a `pricing` table of the caller's own, or a reader the store made).
  if (!opts.pricing) portOfGiven(reader, 'getRunCost (with no `pricing` option, it reads the stored price table; pass `pricing` to price with your own)');
  const resolved: RunCostOptions = opts.pricing ? opts : { ...opts, pricing: await effectivePricingTable(reader as never) };
  const entries = await reader.readRun(runId);
  const out: RunCost = {
    runId, inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, totalTokens: 0,
    modelCalls: 0, toolCalls: 0, costUsd: 0, byModel: {},
  };
  for (const e of entries) {
    if (e.kind === 'tool') {
      out.toolCalls++;
      continue;
    }
    const u = usageAndCostFromModelValue(e.value, resolved);
    if (!u) continue;
    out.modelCalls++;
    out.inputTokens += u.inputTokens;
    out.outputTokens += u.outputTokens;
    out.cachedTokens += u.cachedTokens;
    out.cacheWriteTokens += u.cacheWriteTokens;
    out.totalTokens += u.totalTokens;
    out.costUsd += u.costUsd;
    const bm = out.byModel[u.modelId] ?? { calls: 0, tokens: 0, costUsd: 0 };
    bm.calls++;
    bm.tokens += u.totalTokens;
    bm.costUsd += u.costUsd;
    out.byModel[u.modelId] = bm;
  }
  return out;
}

export interface TraceSpan {
  name: string;
  kind: 'model' | 'tool';
  runId: string;
  seq: number;
  attributes: Record<string, unknown>;
  /** Entry write time (created_at) — for OTLP exporter timing (undefined if absent; backward-compatible extra field). */
  ts?: number;
}

/** Converts the journal into an OpenTelemetry gen_ai semantic-convention-compatible span list (can be fed to an OTel exporter). */
export async function toTraceSpans(reader: JournalReader, runId: string): Promise<TraceSpan[]> {
  const entries = await reader.readRun(runId);
  return entries.map((e) => {
    const v: any = e.value;
    if (e.kind === 'model') {
      // Through modelRecordFacts, not field-by-field: reading `v.usage` / `v.response.modelId` here
      // was correct only for the generate shape, so every span of a STREAMED run reported 0 input,
      // 0 output and an undefined model while the cost report for the same run was right.
      const { usage, modelId, finishReason } = modelRecordFacts(v);
      const flat = flattenUsage(usage);
      return {
        name: 'llm.generate',
        kind: 'model' as const,
        runId,
        seq: e.seq,
        ts: e.ts,
        attributes: {
          'gen_ai.response.finish_reason': finishReasonText(finishReason),
          // gen_ai's convention wants integers; a v7 record's usage.inputTokens is an OBJECT, which
          // every backend either drops or renders as junk.
          'gen_ai.usage.input_tokens': flat.inputTokens,
          'gen_ai.usage.output_tokens': flat.outputTokens,
          'gen_ai.response.model': modelId,
        },
      };
    }
    return {
      name: 'tool.execute',
      kind: 'tool' as const,
      runId,
      seq: e.seq,
      ts: e.ts,
      attributes: { 'tool.status': v?.status },
    };
  });
}
