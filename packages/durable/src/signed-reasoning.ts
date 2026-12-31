// A previous turn's signed Claude notes are bound to the conversation prefix. Working memory,
// a moving window or a changed tool list can invalidate them. Only project the history sent to
// the model. Never change the stored thread or a tool loop still in progress.
type Fields = Record<string, unknown>;
type Message = { role?: string; content?: unknown };
export type HistoryProviderOptions = { anthropic?: { thinking?: { blockBinding?: { prefixMismatchBehavior?: string } } } };

function signed(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const fields = value as Fields;
  return typeof fields.signature === 'string' || typeof fields.redactedData === 'string';
}

// The Anthropic SDK uses anthropic, and the Bedrock SDK writes the same payload under both
// bedrock and amazonBedrock. A signature in an unrelated namespace belongs to its provider.
function projectNote(part: Fields, nativeBinding: boolean): Fields | undefined {
  if (part?.type !== 'reasoning') return part;
  let projected = part;
  let hasRemainingMetadata = false;
  for (const key of ['providerOptions', 'providerMetadata']) {
    const byProvider = part[key];
    if (!byProvider || typeof byProvider !== 'object') continue;
    const entries = Object.entries(byProvider);
    const kept = entries.filter(([name, value]) => {
      if (name === 'anthropic') return nativeBinding || !signed(value);
      if (name === 'bedrock' || name === 'amazonBedrock') return !signed(value);
      return true;
    });
    if (kept.length) hasRemainingMetadata = true;
    if (kept.length !== entries.length) {
      projected = { ...projected };
      if (kept.length) projected[key] = Object.fromEntries(kept);
      else delete projected[key];
    }
  }
  return projected === part || hasRemainingMetadata ? projected : undefined;
}

export function withoutSignedReasoning<T extends Message>(history: readonly T[], options?: HistoryProviderOptions): T[] {
  // Honor the caller's explicit choice to let Anthropic keep valid blocks and drop mismatches.
  // Never opt a model into a beta feature or override a caller's thinking settings.
  const nativeBinding = options?.anthropic?.thinking?.blockBinding?.prefixMismatchBehavior === 'drop_block';
  return history.flatMap((message) => {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) return [message];
    let changed = false;
    const content: Fields[] = [];
    for (const part of message.content) {
      const projected = projectNote(part, nativeBinding);
      if (projected !== part) changed = true;
      if (projected !== undefined) content.push(projected);
    }
    if (!changed) return [message];
    return content.length ? [{ ...message, content }] : [];
  });
}
