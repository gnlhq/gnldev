// Journal history → `useChat({ messages: … })`-shaped `UIMessage[]`. Built on @gnldev/durable's
// `reconstructState` (packages/durable/src/time-travel.ts) — a PURE walk over `JournalEntry[]` that
// already solves the hard part (matching tool-calls to tool-results, including the args-mode
// idempotency dedup cases documented at the top of time-travel.ts). We deliberately do NOT touch
// time-travel.ts (shared, sensitive file with its own test suite) — this module only re-derives what it
// needs ON TOP of `reconstructState`'s output.
//
// V1 HONESTY NOTE (documented limitation, not silently dropped): `reconstructState`'s own assistant-
// message shape only special-cases `type: 'text'` and `type: 'tool-call'` content parts (see
// time-travel.ts ~151-153) — it drops `reasoning` parts. To recover reasoning (and to correctly handle
// STREAMED runs, whose journal shape is `{ parts, rest }` rather than `{ content }` — see
// durable-model.ts's wrapStream/wrapGenerate split), this module re-reads the RAW `model` journal entries
// itself (paired 1:1, in order, with reconstructState's assistant-role messages — see `seedLen` below)
// instead of relying on reconstructState's simplified content. Files/sources ARE dropped for v1 (no
// `file`/`source` UIMessage parts are produced) — a real limitation, called out here rather than papered
// over.
import { reconstructState, settleModelContent, readRunInput, readRunAnswer } from '@gnldev/durable';
import type { Interrupt, JournalEntry, JournalReader, ReconstructSeed } from '@gnldev/durable';
import type { UIMessage } from 'ai';
import { maskSentinelOutput } from './sentinel-mask.js';
import { refuseUnknownNames, optionNames } from '@gnldev/options';

export interface ToUIMessagesOptions {
  /**
   * The run's invisible `:input` record (see persistInput/runKeys.input in run.ts — NOT returned by
   * `journal.readRun()`), fetched separately by the caller and passed through unchanged: same shape as
   * `reconstructState`'s own `seed` parameter.
   */
  seed?: ReconstructSeed;
  /**
   * Prefix for deterministic UIMessage ids (`${runId}:msg:${i}`). Defaults to the run the entries belong to
   * (`entries[0].runId`), so two runs never share ids; `'run'` only when there are no entries at all.
   */
  runId?: string;
  /**
   * What the run RETURNED, when it is not its last step's text: the text its output processors made of it, shown in that
   * step's place, or `null` when the run returned no text at all (it failed or was canceled), and none is shown there. The
   * entries hold only what the model wrote. `readUIMessages` reads it from the run's record; absent: the model's text is shown.
   */
  returnedText?: string | null;
}

function parseToolInput(input: unknown): unknown {
  if (typeof input !== 'string') return input;
  try {
    return JSON.parse(input);
  } catch {
    return input; // best-effort — see time-travel.ts's own `parseModelInput` for the same fallback policy
  }
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((p: any) => p?.type === 'text').map((p: any) => p.text ?? '').join('');
  return '';
}

// F2 — durability review: the local `contentFromModelValue` copy was verified byte-for-byte
// semantically identical to durable's `settleModelContent` (both settle `{content}` AND streamed
// `{parts,rest}` records, both emit text/reasoning/tool-call) — so the copy was deleted and the
// shared implementation is imported above. One source; the two can no longer drift.

/**
 * Reconstructs `useChat`-compatible `UIMessage[]` from a run's journal entries (`journal.readRun(runId)`).
 * Mapping: user/assistant text → `text` parts; assistant tool-call + its resolved tool-result → ONE
 * `tool-${toolName}` part (`state: 'output-available'`, sentinel-masked the SAME way as the live stream
 * see sentinel-mask.ts); an assistant tool-call with NO tool-result yet → `state: 'input-available'`;
 * Reasoning content parts → `reasoning` parts. `tool`-role journal-derived messages are never emitted as
 * their own `UIMessage` — they're merged into the owning assistant message's tool part.
 */
export function toUIMessages(entries: JournalEntry[], opts: ToUIMessagesOptions = {}): UIMessage[] {
  refuseUnknownNames('toUIMessages', opts, optionNames<ToUIMessagesOptions>()(['seed', 'runId', 'returnedText']));
  const runId = opts.runId ?? entries[0]?.runId ?? 'run';
  const { messages } = reconstructState(entries, entries.length, opts.seed);

  // Mirrors reconstructState's OWN seed-prepend rule (time-travel.ts) so we know which leading slice of
  // `messages` came from the seed (pre-existing/rolled-over history — no raw provider parts available
  // for it here) vs. which came from actually walking `entries` (and can be paired with a raw `model`
  // journal entry below).
  const seedLen = Array.isArray(opts.seed?.messages) ? opts.seed!.messages!.length : typeof opts.seed?.prompt === 'string' ? 1 : 0;

  const modelEntries = entries.filter((e) => e.kind === 'model');
  let modelIdx = 0;

  // ToolCallId -> raw (unmasked) tool-result output. Built once from every 'tool'-role message
  // ReconstructState produced — position doesn't matter, toolCallId is unique within a run. A SUSPENDED
  // tool-call still gets an entry here (reconstructState renders a 'tool' message for it too — see
  // time-travel.ts PASS 3 — with `output` being the raw `__gnl_suspend` sentinel), which is exactly what
  // lets the masking below apply to suspended-in-history tool calls, not just live ones.
  const toolOutputs = new Map<string, unknown>();
  for (const m of messages) {
    if (m.role !== 'tool') continue;
    for (const p of (m.content as any[]) ?? []) {
      if (p?.type === 'tool-result') toolOutputs.set(p.toolCallId, p.output);
    }
  }

  const out: UIMessage[] = [];
  messages.forEach((m: any, i: number) => {
    if (m.role === 'tool') return; // merged into the owning assistant message's tool part (see toolOutputs above)
    const id = `${runId}:msg:${i}`;
    if (m.role !== 'assistant') {
      out.push({
        id,
        role: m.role === 'system' ? 'system' : 'user',
        parts: [{ type: 'text', text: textFromContent(m.content) }],
      } as UIMessage);
      return;
    }
    const rawContent = i >= seedLen ? settleModelContent(modelEntries[modelIdx++]?.value) : undefined;
    let contentForParts: any[] = rawContent ?? (Array.isArray(m.content) ? m.content : []);
    if (opts.returnedText !== undefined && rawContent !== undefined && modelIdx === modelEntries.length) contentForParts = withReturnedText(contentForParts, opts.returnedText);
    const parts: UIMessage['parts'] = [];
    for (const p of contentForParts) {
      if (p?.type === 'text' && p.text) {
        parts.push({ type: 'text', text: p.text, state: 'done' });
      } else if (p?.type === 'reasoning' && p.text) {
        parts.push({ type: 'reasoning', text: p.text, state: 'done' });
      } else if (p?.type === 'tool-call') {
        const toolCallId: string = p.toolCallId;
        const toolName: string = p.toolName;
        const input = parseToolInput(p.input);
        if (toolOutputs.has(toolCallId)) {
          const { display } = maskSentinelOutput(toolOutputs.get(toolCallId), toolName);
          parts.push({ type: `tool-${toolName}`, toolCallId, state: 'output-available', input, output: display } as any);
        } else {
          // No tool-result journaled at all yet (still mid-flight — distinct from a SUSPENDED record,
          // which DOES have an entry in `toolOutputs`, see the note above).
          parts.push({ type: `tool-${toolName}`, toolCallId, state: 'input-available', input } as any);
        }
      }
    }
    if (parts.length === 0) parts.push({ type: 'text', text: '', state: 'done' });
    out.push({ id, role: 'assistant', parts } as UIMessage);
  });

  return out;
}

/** The run's last step with the text it returned in place of the model's; its reasoning and tool calls stay. */
function withReturnedText(content: any[], returned: string | null): any[] {
  const at = content.findIndex((p) => p?.type === 'text');
  const rest = content.filter((p) => p?.type !== 'text');
  if (returned === null) return rest;
  // No text of the model's to replace: after the reasoning, before the calls.
  const place = at >= 0 ? content.slice(0, at).filter((p) => p?.type !== 'text').length : rest.filter((p) => p?.type === 'reasoning').length;
  return [...rest.slice(0, place), { type: 'text', text: returned }, ...rest.slice(place)];
}

/**
 * What the run's record says it returned, for `toUIMessages`: its output processors' text; `null` for a run that ended
 * with no answer and whose last step reads as one (it called no tool), text its caller was never given (a processor that
 * refused it, a limit, a cancel); undefined otherwise: no processor changed the text, or the run has not ended.
 */
async function returnedOf(journal: Pick<JournalReader, 'readRun'>, runId: string, entries: JournalEntry[]): Promise<string | null | undefined> {
  const { status, processedText } = await readRunAnswer(journal, runId);
  if (status === 'failed' || status === 'canceled') {
    const last = entries.filter((e) => e.kind === 'model').at(-1);
    const content = last ? settleModelContent(last.value) ?? [] : [];
    return (content as any[]).some((p) => p?.type === 'tool-call') ? undefined : null;
  }
  return processedText;
}

/**
 * The conversation of ONE run as `useChat` messages, user bubble included — what a page reload needs.
 *
 * `toUIMessages(readRun(runId))` alone cannot show what the user wrote: that text is the run's
 * frozen input, which `readRun` does not return. This reads both from the run's store and
 * hands the input to `toUIMessages` as its seed, so the caller does not have to know the record exists.
 * Ids are prefixed with `runId`, so the messages of several runs of one thread can be concatenated.
 *
 * The answer shown is the one the run RETURNED (`returnedText`): what its output processors made of the model's text. A run
 * that failed or was canceled with an answer it never returned shows none. A run that has not ended (it waits on a person,
 * it is still working) is shown as its record has it, in the model's own words: no output processor has run on it yet. So
 * are the texts of the steps before the last.
 */
export async function readUIMessages(journal: Pick<JournalReader, 'readRun'>, runId: string): Promise<UIMessage[]> {
  const [entries, input] = await Promise.all([
    journal.readRun(runId),
    readRunInput(journal, runId) as Promise<ReconstructSeed | undefined>,
  ]);
  const returnedText = await returnedOf(journal, runId, entries);
  return toUIMessages(entries, { runId, seed: input ?? undefined, ...(returnedText !== undefined ? { returnedText } : {}) });
}

// Re-exported for callers who want to inspect a raw Interrupt shape alongside toUIMessages' output
// (e.g. to render an approval banner keyed by toolCallId) without a separate @gnldev/durable import.
export type { Interrupt };
