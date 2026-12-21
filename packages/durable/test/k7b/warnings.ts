// K-7b test helper — the warning's text requirements (vitest). Capture lives in ./capture.ts (see there for
// where the warning is looked for); it is re-exported here so tests import one file.
import { expect } from 'vitest';
export { captureWarnings, isK7bWarning, type Captured } from './capture.js';

/**
 * The decision's text requirements for the warning, checked one by one so a failure names the missing part:
 *   WHAT  — it names the run, says the input differs, and says the earlier (recorded) answer was returned;
 *   WHY   — the run id is the identity of the work (one run id = one request / idempotency / exactly-once);
 *   FIX   — use a new run id for new content;
 *   EXAMPLE — a concrete, code-shaped example: `runId: '<something>'` with a value that is NOT this run's id
 *             (a fresh id, as the fix says).
 *   NO CONTENT — the input itself (either side) is not printed: engine messages reach logs and, on chat/AG-UI/
 *             MCP, end users whole (run.ts: the refusal carries fingerprints, never content). ASSUMED rule, see
 *             B5 in k7b-kararlar.md.
 */
export function expectExplanatoryWarning(message: string, runId: string, contents: string[] = [], seenOnWarn?: string[]): void {
  if (seenOnWarn) expect(seenOnWarn, 'B1: the warning is given with console.warn').toContain(message);
  expect(message, `WHAT: the warning names the run '${runId}'`).toContain(runId);
  expect(message, 'WHAT: the warning says the input differs').toMatch(/\binput\b[\s\S]{0,40}\bdiffer|\bdiffer\w*\b[\s\S]{0,40}\binput\b/i);
  expect(message, 'WHAT: the warning says the earlier answer was returned (recorded / previous / earlier / first / original / stored answer, result(s), output or response; or "replayed"; B84)')
    .toMatch(/\b(recorded|previous|earlier|first|original|stored|existing|old)\b[\s\S]{0,30}\b(answer|results?|output|response|run)\b|\breplay/i);
  expect(message, 'WHY: the warning says what a run id is (the identity of one request / idempotency / exactly-once)')
    .toMatch(/idempoten|exactly.once|\bidentit|\bidentif|one\s+run\s?id|one\s+request|same\s+run\s?id|dedup/i);
  expect(message, 'FIX: the warning says to use a new run id for new content').toMatch(/\b(new|fresh|unique|different|another)\b[\s\S]{0,20}\brun\s?id\b/i);
  const example = [...message.matchAll(/runId\s*[:=]\s*[`'"]([^`'"\n]+)[`'"]/g)].map((m) => m[1]!);
  expect(example.length, "EXAMPLE: the warning shows a concrete example, e.g. `runId: 'order-42-v2'`").toBeGreaterThan(0);
  expect(example.some((v) => v !== runId), `EXAMPLE: the example's runId is a fresh one, not '${runId}' itself (found: ${JSON.stringify(example)})`).toBe(true);
  for (const c of contents) expect(message, `NO CONTENT: the warning must not print the input itself ('${c}')`).not.toContain(c);
}
