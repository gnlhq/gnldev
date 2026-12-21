// Rollover — a first-class period-closing helper for the long-lived SINGLE run problem
// (mitigation for the core-hardening review risk #1). Since the journal is append-only it can't be
// trimmed, and replay always starts from the beginning; for an agent that lives for weeks, the
// solution is to split the run into LOGICAL PERIODS: at period close, the old run's materialized
// final state (messages) is carried over into a new runId's `:input` seed, and the new period
// continues from that context with a fresh journal. This file turns that user pattern into a
// deterministic + idempotent API. IT DELETES NOTHING — the old journal remains as-is
// (purge/sweep is a separate decision, see retention.ts).
//
// PATTERN (long-lived agent):
//   1. Period N runs:              await runDurable({ runId: 'assistant', journal, model, tools, ... })
//   2. Period close:               const r = await rolloverRun(journal, 'agent')          // → 'agent@2'
//   3. Period N+1 continuation (plain): await resumeRun(r.newRunId, { journal, model, tools }) // from :input seed
// or explicitly:            await runDurable({ runId: r.newRunId, journal, model, tools, messages: r.messages })
//
// INPUT-SEED CONTRACT: the seed is written to `runKeys.input(newRunId)` in the shape run.ts's
// `persistInput` writes (`{ messages, system? }`) → WITHOUT BREAKING `resumeRun`/`persistInput`
// semantics, the new run naturally inherits the input (persistInput sees the key already filled
// and skips it; resumeRun reads from there). IMPORTANT LIMIT: do NOT pass `messages` DIFFERENT
// from the seed to the new period's FIRST call — since `:input` is already filled, the difference
// is not written to the journal and a subsequent resume won't see those messages. If the new
// period needs extra instructions/a summary, do it inside `carry` (the seed and the live call
// always stay the same). For convenience, the seed messages are also returned in `RolloverResult.messages`.
//
// FORMAT NOTE (honest deviation): reconstructState's raw output is in journal-record shape —
// tool-result parts have no `toolName` and `output` is untyped; AI SDK v5's `generateText`
// VALIDATES messages against a schema (missing toolName → InvalidPromptError). Therefore the
// carried-over messages are normalized into ModelMessage shape while preserving CONTENT exactly
// (filling in toolName, typing `output` as `{type:'json'|'text', value}`, parsing the tool-call
// `input` JSON string into an object). "Carried over exactly" is at the content level, not the byte level.
import { runKeys } from './journal.js';
import { executionRunId, rawInputFingerprint } from './hash.js';
import { derivedRunIdBase, parseDerivedRunId } from './run-id-grammar.js';
import { upgradeFormat } from './format.js';
import { scopeOf } from './store-scope.js';
import { birthGate } from './run-identity.js';
import { reconstructState } from './time-travel.js';
import type { ReconstructSeed } from './time-travel.js';
import type { Journal, JournalReader } from './journal.js';
import { refuseUnknownNames } from '@gnldev/options';
import { ROLLOVER_NAMES } from './option-names.js';

export interface RolloverOptions {
  /**
   * New runId. Omitted → `nextRunIdCandidates` picks one, and WHICH SPELLING depends on the source:
   * `run1_<digest>#2` for an engine-derived run (the execution axis), `${runId}@2` for a raw one
   * (incrementing @N — existing ones are counted/skipped). See that function for why the two regimes
   * exist rather than one.
   */
  newRunId?: string;
  /** Summarize and carry over the old conversation: (messages) => messages to carry over. If not given, messages are carried over EXACTLY. */
  carry?: (messages: unknown[]) => unknown[] | Promise<unknown[]>;
}

export interface RolloverResult {
  newRunId: string;
  seededMessages: number;
  /** Messages seeded into the new run (identical to the `messages` of its frozen input). */
  messages: unknown[];
}

/**
 * The next period's id — TWO REGIMES, deliberately (§4, condition 5).
 *
 * DERIVED SOURCE (`run1_<digest>…`) → the engine's execution axis: `run1_<digest>#2`, `#3`, … The
 * `@N` spelling was invented here, before there was an axis, and the decision names it by file and
 * line as one of the two places GNL was breaking its own rule: a hash-free string minted inside a
 * namespace whose whole promise is that the engine owns the shape. `@N` is not merely off-style
 * there — `run1_<digest>@2` wears the prefix without the shape and `assertRunIdSafe` refuses it, so
 * a period handoff of derived work would have died at the next `resumeRun`.
 *
 * RAW SOURCE → `${runId}@2`, byte for byte, including the `agent@2 → agent@3` continuation. `#` is
 * unspellable outside `run1_` (assertRunIdSafe), so the two regimes cannot leak into each other, and
 * no journal already holding `agent@7` has to move. Two spellings for one concept is a cost paid on
 * purpose: the alternative is rewriting live ids.
 *
 * Both branches SKIP names that are already filled — a run with `:input` written is taken
 * (persistInput/forkRun/rollover all write it), so a second handoff never lands on a live period.
 *
 * HONEST BOUND on the derived branch: `#<n>` counts off the BASE, so handing over a run that carries
 * a DIFFERENT suffix (`#fork-1`, `#replay-3`) starts the search at `#2` and takes the first free
 * slot. One id carries one suffix, so "period 2 of fork 1" has no spelling; the seed still carries
 * the identity forward, which is what the next period actually reads.
 */
function nextRunIdCandidates(runId: string): (n: number) => string | undefined {
  // Both branches SKIP names already taken: the store's `lineage.rolloverRun` takes the first candidate it holds no run for.
  const derivedBase = derivedRunIdBase(runId);
  if (derivedBase !== undefined) {
    const start = (parseDerivedRunId(runId)?.execution ?? 1) + 1;
    return (n) => (n <= 10_000 ? executionRunId(derivedBase, start + n - 1) : undefined);
  }
  const m = /^(.*)@(\d+)$/.exec(runId); // handoff of 'agent@2' → start searching from 'agent@3'
  const base = m ? m[1]! : runId;
  const start = m ? Number(m[2]) + 1 : 2;
  return (n) => (n <= 10_000 ? `${base}@${start + n - 1}` : undefined);
}

function parseMaybeJson(s: unknown): unknown {
  if (typeof s !== 'string') return s;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

// Type the raw tool output as AI SDK v5's `LanguageModelV2ToolResultOutput` (leave untouched if already typed).
function toTypedToolOutput(v: unknown): unknown {
  if (
    v !== null &&
    typeof v === 'object' &&
    'value' in (v as any) &&
    ['text', 'json', 'error-text', 'error-json', 'content'].includes((v as any).type)
  ) {
    return v; // already typed (e.g. coming from a period that was already normalized and carried over)
  }
  return typeof v === 'string' ? { type: 'text', value: v } : { type: 'json', value: v ?? null };
}

/** Normalizes reconstructState's output into the ModelMessage shape `generateText` accepts (pure). */
export function toModelMessages(raw: unknown[]): unknown[] {
  const toolNames = new Map<string, string>(); // toolCallId → toolName (from assistant tool-calls)
  const out: unknown[] = [];
  for (const msg of raw as any[]) {
    if (msg?.role === 'assistant' && Array.isArray(msg.content)) {
      out.push({
        role: 'assistant',
        content: msg.content.map((p: any) => {
          if (p?.type !== 'tool-call') return p;
          if (p.toolCallId && p.toolName) toolNames.set(p.toolCallId, p.toolName);
          return { type: 'tool-call', toolCallId: p.toolCallId, toolName: p.toolName, input: parseMaybeJson(p.input) };
        }),
      });
    } else if (msg?.role === 'tool' && Array.isArray(msg.content)) {
      out.push({
        role: 'tool',
        content: msg.content.map((p: any) =>
          p?.type === 'tool-result'
            ? {
                type: 'tool-result',
                toolCallId: p.toolCallId,
                toolName: p.toolName ?? toolNames.get(p.toolCallId) ?? 'unknown',
                output: toTypedToolOutput(p.output),
              }
            : p,
        ),
      });
    } else {
      out.push(msg); // user/system (from the seed) — as-is
    }
  }
  return out;
}

/**
 * Period handoff, on the store (`lineage.rolloverRun`, design §8 "hand a run over to its next period"): carries the old
 * run's FINAL state (`reconstructState` over its steps and calls, after `carry`) into a new run's frozen input.
 * Deterministic + idempotent + non-destructive:
 *
 * **Deterministic target:** the source's row names its next period (`rolled_over_to`), written once: the same old run
 *   CANNOT be handed off a SECOND time (even with a different `newRunId`) — the decided target is returned. Of two
 *   concurrent rollovers, only one determines the target.
 * **Idempotent seed:** the next period is BORN with its seed (its frozen input, first write wins): a second call returns
 *   the same result. This also freezes the non-deterministic `carry` (e.g. an LLM summary) exactly once.
 * **The identity and the protections travel:** the next period's owner, thread, work key, actor, origin and limit
 *   columns are the source's (the store copies them in the birth's transaction); its seed carries a fingerprint.
 * **No deletion:** the old run is untouched; trimming/purge is a separate decision (retention.ts).
 */
export async function rolloverRun(journal: Journal, runId: string, opts?: RolloverOptions): Promise<RolloverResult> {
  refuseUnknownNames('rolloverRun', opts, ROLLOVER_NAMES);
  const readRun = (journal as Partial<JournalReader>).readRun;
  if (typeof readRun !== 'function') {
    throw new Error(
      `@gnldev/durable: rolloverRun requires 'readRun' (JournalReader) — this journal does not provide a read surface. ` +
        `Use an adapter like InMemoryJournal / SqliteStorage.runs / PostgresStorage.runs.`,
    );
  }
  const s = await scopeOf(journal, 'rolloverRun');
  // The next period's id when the caller names none (see nextRunIdCandidates): the first free candidate, the engine's mark on it.
  const candidates = nextRunIdCandidates(runId);
  const gate = birthGate(journal, { ...(opts?.newRunId === undefined ? { mint: (id: string) => id } : {}), refuseErased: true });
  const r = await s.store.lineage.rolloverRun({
    ...s.at, sourceRunId: runId, ...(opts?.newRunId !== undefined ? { newRunId: opts.newRunId } : {}), candidates, gate,
    seed: async (src) => {
      // The run's entries as the run reads them (its steps and calls on the store, a windowed call's record beside them).
      const entries = await readRun.call(journal, runId);
      const oldInput = upgradeFormat(src.input as ReconstructSeed | undefined, runKeys.input(runId)); // H13
      const state = reconstructState(entries, entries.length, oldInput);
      let messages = toModelMessages(state.messages);
      if (opts?.carry) messages = await opts.carry(messages);
      // THE SEED'S FINGERPRINT (§5): the same formula as `persistInput`'s (`rawInputFingerprint`), over the seed's own
      // content — a later call to the next period with other content is refused, its own content continues it.
      const system = (oldInput as { system?: unknown } | undefined)?.system;
      return { messages, inputHash: { hash: rawInputFingerprint({ messages, ...(system !== undefined ? { system } : {}) }), form: 'request' } };
    },
  });
  return { newRunId: r.newRunId, seededMessages: r.seededMessages, messages: r.messages };
}
