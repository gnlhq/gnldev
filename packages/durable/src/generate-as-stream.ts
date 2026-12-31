// A MODEL THAT CAN ONLY GENERATE, STREAMED.
//
// A registry run executes on the stream path (detached.ts, design decision D5). A provider streams; a
// hand-written model (a test double, an in-house adapter) may implement only `doGenerate`. Such a model is
// streamed from its generate result — the answer arrives in one piece instead of word by word, and nothing
// else changes. A model that has a `doStream` is used as it is.

import type { LanguageModelV4GenerateResult, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { streamOfStep } from './model-step-conversion.js';

/** `model` itself when it can stream; else the same model whose `doStream` streams its `doGenerate` answer. */
export function streamable<M>(model: M): M {
  const m = model as unknown as { doStream?: unknown; doGenerate?: (o: unknown) => PromiseLike<LanguageModelV4GenerateResult> };
  if (typeof m.doStream === 'function' || typeof m.doGenerate !== 'function') return model;
  return Object.assign(Object.create(Object.getPrototypeOf(model)), model, {
    doStream: async (options: unknown) => {
      const { parts, rest } = streamOfStep(await m.doGenerate!(options));
      const stream = new ReadableStream<LanguageModelV4StreamPart>({
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
        },
      });
      return { stream, ...rest };
    },
  }) as M;
}
