// Ruling R15 (K-1, round 3): when a job's run waits on a call's OUTCOME question, the queue's `ctx.run`
// hands back a result (the job ends its delivery like a run suspended on an approval) carrying an
// `outcomeUnknown` field that says what waits. That field must be part of the result's TYPE and
// documented — today it is attached with a cast (`as unknown as DurableResult`), so a handler that reads
// it gets a compile error, and one that does not know about it cannot find it.
//
// Type-level, like public-types.test.ts next to this file: it runs the compiler against the published
// declarations (dist). Every negative case is the positive case with ONE mutation and asserts the exact
// TypeScript error code.
//
// PROPOSED SURFACE (minimal, as R15 says; the proper surface is K-4): the value `ctx.run` resolves to has
// an OPTIONAL field `outcomeUnknown` whose type is not `any` and has at least `message: string`.
// Absent on every other result.
import { describe, it, expect, beforeAll } from 'vitest';
import { typeDiagnostics, mutate, type TypeDiagnostic } from '../../../test/support/type-diagnostics.js';

const codes = (d: TypeDiagnostic[]) => d.map((x) => x.code);
const TIMEOUT = 60_000;

const HANDLER = `
import { createWorker } from '@gnldev/queue';
import { InMemoryStorage } from '@gnldev/durable';
import type { RunDurableArgs } from '@gnldev/durable';
type IsAny<T> = 0 extends 1 & T ? true : false;
declare const model: RunDurableArgs['model'];
const storage = new InMemoryStorage();

createWorker(storage, {
  pay: async (_payload, ctx) => {
    const result = await ctx.run({ model, prompt: 'Pay order A-1' });
    const waits = result.outcomeUnknown;
    const notAny: IsAny<typeof waits> = false;
    const optional: undefined extends typeof waits ? true : false = true;
    const message: string | undefined = waits?.message;
    return { notAny, optional, message, text: result.text };
  },
});
`;

describe("the queue's ctx.run result names a waiting outcome question in its type", () => {
  let d: Record<string, TypeDiagnostic[]>;
  beforeAll(() => {
    d = typeDiagnostics(__dirname, {
      handler: HANDLER,
      // Optional: reading it without checking is "possibly undefined".
      unchecked: mutate(HANDLER, 'waits?.message', 'waits.message'),
      // Typed: a field it does not have is an error, which `any` would hide.
      unknownField: mutate(HANDLER, 'waits?.message', 'waits?.notAField'),
    });
  }, TIMEOUT);

  it('a handler reads result.outcomeUnknown?.message: an optional, typed field, not any', () => {
    expect(d.handler, `ctx.run's result has no typed outcomeUnknown field: ${JSON.stringify(d.handler)}`).toEqual([]);
  });
  it('reading it without checking is a compile error (TS18048): the field is optional', () => {
    expect(codes(d.unchecked)).toEqual([18048]);
  });
  it('a field outcomeUnknown does not have is a compile error (TS2339): the field is typed', () => {
    expect(codes(d.unknownField)).toEqual([2339]);
    expect(d.unknownField[0]!.message, 'the error must be about the missing sub-field, not about outcomeUnknown itself').toContain("'notAField'");
  });
});
