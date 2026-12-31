// One recorded model step can be resumed through either AI SDK entry point. This conversion
// is for execution. The conversation summary in time-travel.ts is deliberately narrower.
import type {
  LanguageModelV4Content as Content,
  LanguageModelV4GenerateResult as Generated,
  LanguageModelV4StreamPart as Part,
  LanguageModelV4Text,
  LanguageModelV4Reasoning,
} from '@ai-sdk/provider';

/** Generate-only adapters and recorded generate steps use the same stream representation. */
export function streamOfStep(result: Generated) {
  const { content, warnings, finishReason, usage, providerMetadata, ...rest } = result;
  const parts: Part[] = [{ type: 'stream-start', warnings: warnings ?? [] }];
  if (rest.response) {
    // Keep transport data (headers and body) out of the stream.
    const { id, modelId, timestamp } = rest.response;
    if (id != null || modelId != null || timestamp != null) parts.push({ type: 'response-metadata', id, modelId, timestamp });
  }
  let n = 0;
  for (const block of content ?? []) {
    if (block.type !== 'text' && block.type !== 'reasoning') {
      parts.push(block);
      continue;
    }
    const id = (block.type === 'text' ? 't' : 'r') + n++;
    const metadata = block.providerMetadata == null ? {} : { providerMetadata: block.providerMetadata };
    parts.push({ type: `${block.type}-start`, id, ...metadata });
    parts.push({ type: `${block.type}-delta`, id, delta: block.text });
    if (block.type === 'text') {
      parts.push({ type: 'text-end', id, ...(block.citations != null ? { citations: block.citations } : {}) });
    } else {
      parts.push({ type: 'reasoning-end', id });
    }
  }
  parts.push({ type: 'finish', finishReason, usage, ...(providerMetadata != null ? { providerMetadata } : {}) });
  return { parts, rest };
}

/** Read the model's answer, including who executed each tool. The SDK executes a tool
 * locally when providerExecuted is absent, so never rebuild a call from selected fields. */
export function generateFromStep(parts: readonly Part[], rest: Record<string, unknown> = {}) {
  const content: Content[] = [];
  // A provider may interleave blocks and use the same id for text and reasoning.
  const text = new Map<string, LanguageModelV4Text>();
  const reasoning = new Map<string, LanguageModelV4Reasoning>();
  let response = rest.response as Generated['response'];
  let warnings: Generated['warnings'] = [];
  let finish: Extract<Part, { type: 'finish' }> | undefined;

  for (const part of parts) {
    switch (part.type) {
      case 'stream-start': warnings = part.warnings ?? []; break;
      case 'response-metadata':
        response = { ...response };
        if (part.id != null) response.id = part.id;
        if (part.modelId != null) response.modelId = part.modelId;
        if (part.timestamp != null) response.timestamp = part.timestamp;
        break;
      case 'finish': finish = part; break;
      case 'text-start':
      case 'reasoning-start': {
        const metadata = part.providerMetadata == null ? {} : { providerMetadata: part.providerMetadata };
        if (part.type === 'text-start') {
          const block: LanguageModelV4Text = { type: 'text', text: '', ...metadata };
          text.set(part.id, block);
          content.push(block);
        } else {
          const block: LanguageModelV4Reasoning = { type: 'reasoning', text: '', ...metadata };
          reasoning.set(part.id, block);
          content.push(block);
        }
        break;
      }
      case 'text-delta':
      case 'reasoning-delta':
      case 'text-end':
      case 'reasoning-end': {
        const blocks = part.type === 'text-delta' || part.type === 'text-end' ? text : reasoning;
        const block = blocks.get(part.id);
        if (!block) break;
        // Match streamText: the last supplied metadata wins, including a signature on the end.
        if (part.providerMetadata != null) block.providerMetadata = part.providerMetadata;
        if (part.type === 'text-delta' || part.type === 'reasoning-delta') block.text += part.delta ?? '';
        else {
          if (part.type === 'text-end' && block.type === 'text' && part.citations != null) block.citations = part.citations;
          blocks.delete(part.id);
        }
        break;
      }
      case 'tool-result':
        // streamText only retains the final result. A preview must never become a second answer.
        if (!part.preliminary) content.push(part);
        break;
      case 'tool-call':
      case 'tool-approval-request':
      case 'source':
      case 'file':
      case 'reasoning-file':
      case 'custom':
        content.push(part);
        break;
      // Input fragments are superseded by tool-call. The other transport events aren't content.
      case 'tool-input-start':
      case 'tool-input-delta':
      case 'tool-input-end':
      case 'raw':
      case 'ping':
      case 'error':
        break;
    }
  }
  return {
    ...rest, content, warnings, finishReason: finish?.finishReason, usage: finish?.usage,
    ...(response != null ? { response } : {}),
    ...(finish?.providerMetadata != null ? { providerMetadata: finish.providerMetadata } : {}),
  };
}
