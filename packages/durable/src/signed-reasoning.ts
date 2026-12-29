// WHAT OF AN EARLIER TURN'S REASONING GOES BACK TO THE MODEL.
//
// Claude signs its reasoning, and the signature holds for the conversation it was made in: sent back after anything before it
// has changed (a system prompt that carries working memory, a window that moved, a tool added), the API refuses the whole request
// ("Invalid `signature` in `thinking` block"), so a thread answered its first message and failed every later one. The API lets an
// earlier turn go without its reasoning, so a thread's history is sent without the signed notes. The thread keeps them as they were.
//
// Only signed (or redacted) notes: another provider's reasoning may be asked for by what follows it (OpenAI's items name each
// other), and stays. And only a thread's HISTORY: inside a run the notes go back untouched, as a tool loop needs them.

/** Signed or redacted, whichever provider name it is under (`anthropic`, `bedrock`, a custom one). */
function isSigned(part: any): boolean {
  if (part?.type !== 'reasoning') return false;
  return [part.providerOptions, part.providerMetadata].some((by) => by !== null && typeof by === 'object'
    && Object.values(by).some((o: any) => typeof o?.signature === 'string' || typeof o?.redactedData === 'string'));
}

/** `history` without signed reasoning. A message with none is the same object; one that held nothing else is left out. */
export function withoutSignedReasoning(history: readonly any[]): any[] {
  return history.flatMap((m) => {
    if (m?.role !== 'assistant' || !Array.isArray(m.content) || !m.content.some(isSigned)) return [m];
    const content = m.content.filter((p: any) => !isSigned(p));
    return content.length ? [{ ...m, content }] : [];
  });
}
