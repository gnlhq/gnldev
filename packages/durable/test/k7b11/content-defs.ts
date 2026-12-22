// K-7b B70 — the request shapes whose fingerprint the base computed one way and the sixth pass another: JSON `null` beside
// real content, and a class instance with `toJSON` inside the content. Shared by the generator (base code) and the test.
import { createMockModel, finalTextResult } from '../mock.js';

/** A value with its own JSON form and a method (a date/number library object, a database id…). */
export class WithToJSON {
  constructor(public v: string) {}
  toJSON() { return { kind: 'custom', v: this.v }; }
  describe() { return 'method'; }
}

export const SHAPES: Record<string, () => Record<string, unknown>> = {
  promptNullWithMessages: () => ({ prompt: null, messages: [{ role: 'user', content: 'K7B11 hi' }] }),
  messagesNullWithPrompt: () => ({ prompt: 'K7B11 hi', messages: null }),
  allNullButPrompt: () => ({ prompt: 'K7B11 hi', messages: null, system: null }),
  classInstanceWithToJSON: () => ({ messages: [{ role: 'user', content: 'K7B11 x', providerOptions: { meta: new WithToJSON('a') } }] }),
};

/** A model that keeps what it was given: the user message's providerOptions value and the whole prompt, as JSON. */
export function seeingModel() {
  const seen: { prompt?: string; metaCtor?: string; metaHasMethod?: string } = {};
  const model = createMockModel(async ({ prompt }: any) => {
    seen.prompt = JSON.stringify(prompt);
    const meta = prompt.find((m: any) => m.role === 'user')?.providerOptions?.meta;
    if (meta !== undefined) { seen.metaCtor = meta?.constructor?.name; seen.metaHasMethod = typeof meta?.describe; }
    return finalTextResult('ok');
  });
  return { seen, model };
}

/**
 * The K-2 protection fields of an `:input` record (`protectionFields` in run.ts). S0 ruling: the byte comparison with the
 * base's record leaves out these and only these; the base (2cf7b992) predates K-2.
 */
const PROTECTION_FIELDS = ['limits', 'toolPolicy', 'exclusiveModelStep', 'replayDisclosure', 'maxSteps'] as const;

/** What a run's `:input` record holds, without the clock and without the K-2 protection fields. */
export function recordOf(rec: Record<string, unknown> | undefined): string {
  if (!rec) return 'undefined';
  const { at: _at, ...rest } = rec as Record<string, unknown>;
  for (const f of PROTECTION_FIELDS) delete rest[f];
  return JSON.stringify(rest);
}
