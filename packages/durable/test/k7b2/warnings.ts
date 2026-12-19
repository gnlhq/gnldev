// K-7b round 2 — the warning's text requirements for every place (B13: one wording, each place names its own
// identity and content): agent run (run id / input), workflow run (workflow run id / input), queue job (job id /
// payload), MCP call (idempotency key / arguments). B1: the channel is console.warn; capture (./capture.ts) still
// listens wider so a wrong channel shows up as "not warned", not as a crash.
import { expect } from 'vitest';
export { captureWarnings, isK7bWarning, type Captured } from './capture.js';

export interface Place {
  /** What the identity is called in the fix and in the example's field name. */
  identity: RegExp;
  /** The field the example sets, e.g. `id` for `enqueue(..., { id: 'x-v2' })`. */
  field: RegExp;
  /** What the content is called. */
  content: RegExp;
  /** The content word is plural (B29: the verb agrees). */
  plural?: boolean;
}
export const PLACES = {
  agent: { identity: /run\s?id/i, field: /runId/, content: /input/i },
  workflow: { identity: /run\s?id/i, field: /runId/, content: /input/i },
  queue: { identity: /(job\s?)?id\b/i, field: /\bid/, content: /payload/i },
  mcp: { identity: /idempotency\s?key|\bkey\b/i, field: /idempotencyKey|\bkey/, content: /arguments?|\bargs\b/i, plural: true },
} satisfies Record<string, Place>;

const src = (r: RegExp) => r.source;

/**
 * WHAT: names the identity value, says the content differs, says the first record answered.
 * WHY: what the identity is for (identity / idempotency / exactly-once / one request / dedup).
 * FIX: a new identity for new content.
 * EXAMPLE: a code-shaped `<field>: '<value>'` whose value is not this identity.
 * NO CONTENT (B5): neither side's content is printed.
 */
export function expectWarningFor(place: Place, message: string, identity: string, contents: string[] = [], seenOnWarn?: string[]): void {
  if (seenOnWarn) expect(seenOnWarn, 'B1: the warning is given with console.warn').toContain(message);
  expect(message, `WHAT: the warning names '${identity}'`).toContain(identity);
  expect(message, `WHAT: the warning says the ${src(place.content)} differs`).toMatch(new RegExp(`(${src(place.content)})[\\s\\S]{0,40}\\bdiffer|\\bdiffer\\w*\\b[\\s\\S]{0,40}(${src(place.content)})`, 'i'));
  expect(message, 'WHAT: the warning says the first record still answers (recorded / previous / earlier / first / original / stored / existing … answer, result, output, response, job, call, run; or "replay")')
    .toMatch(/\b(recorded|previous|earlier|first|original|stored|existing|old)\b[\s\S]{0,30}\b(answer|result|output|response|run|job|call|one|payload|arguments?)\b|\breplay|\bkept\b|\bwins\b/i);
  expect(message, 'WHY: the warning says what the identity is for').toMatch(/idempoten|exactly.once|\bidentit|\bidentif|one\s+request|one\s+job|one\s+call|dedup|same\s+(run\s?id|id|key|job)/i);
  expect(message, `FIX: the warning says to use a new ${src(place.identity)} for new content`).toMatch(new RegExp(`\\b(new|fresh|unique|different|another)\\b[\\s\\S]{0,20}(${src(place.identity)})`, 'i'));
  const example = [...message.matchAll(new RegExp(`(?:${src(place.field)})\\s*[:=]\\s*[\`'"]([^\`'"\\n]+)[\`'"]`, 'g'))].map((m) => m[1]!);
  expect(example.length, `EXAMPLE: a concrete example setting ${src(place.field)} to a fresh value`).toBeGreaterThan(0);
  expect(example.some((v) => v !== identity), `EXAMPLE: the example's value is fresh, not '${identity}' (found ${JSON.stringify(example)})`).toBe(true);
  for (const c of contents) expect(message, `NO CONTENT (B5): the warning must not print '${c}'`).not.toContain(c);
  // B29: the shared sentence is grammatical for every kind — a plural content ("arguments") takes a plural verb.
  if (place.plural) {
    expect(message, `B29: '${src(place.content)}' is plural — "new arguments … are ignored", never "… is ignored"`)
      .not.toMatch(new RegExp(`\\b(${src(place.content)})\\b[^.:]{0,60}?\\b(is|was|has been)\\s+(ignored|kept|dropped|used|not used|thrown away)\\b`, 'i'));
  }
}
