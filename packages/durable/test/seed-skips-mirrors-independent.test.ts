// The first-encounter seed reconstructs a run's tool budget from its history. A shadow is a copy of a
// record whose authoritative key is NOT run-scoped, so counting it charges a run for work it did not
// do — and the run it charges is the one that DEDUPED, i.e. the one that executed nothing at all.
//
// These probes go at `seedFromHistory` through its real entry point (`checkToolGate`, which is what
// durable-tool.ts calls before a tool truly runs) with a hand-seeded history, so each case is exactly
// one record shape and the two directions can be separated:
//
//   * a shadow must NOT count      — the change under test;
//   * a NON-shadow must STILL count — the guard against an over-broad skip. `if (true) continue`
//     silently disables budget reconstruction for every run in the product, and a test that only
//     asserts the first direction stays green while it happens.
//
// The loop-detection chain is reconstructed by the same scan and is asserted for the same two
// directions, because it is the half a maxToolCalls-only test does not touch.
import { describe, it, expect } from 'vitest';
import { stepCountIs } from 'ai';
import { InMemoryJournal } from '../src/index.js';
import { runDurable } from '../src/run.js';
import { checkToolGate } from '../src/limits.js';
import { argsHash } from '../src/hash.js';
import { scopeOf } from '../src/store-scope.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { seedModelStep, seedToolCall } from './store-seed.js';
import { callRecordsOnStore } from './store-side-rows.js';

// CHANGELOG: the journal's keys are gone, so a hand-written `<run>:tool:<id>` record (with or without `mirrorOf`) cannot be
// seeded. A real call is a call row the store counts on its `request_totals` when it succeeds (`seedToolCall`: what the engine
// writes); a SHADOW is what a cross-run deduplication hit leaves: the run executes nothing, the store keeps a mirror row of the
// window it copies (`mirrorOf` of the record read back). The shadows below are made the way production makes them: a second run
// asks for the same work (`idempotency: 'args'`, `idempotencyWindow: 'cross-run'`) after the first has done it.
const HEX = argsHash({ sku: 'abc' });
const ARGS = { sku: 'abc' };

/** A side-effect tool whose work is shared across runs by its arguments; `state.n` counts the bodies that really ran. */
const chargeTool = (state: { n: number }) => ({
  description: 'charge', sideEffect: true, idempotency: 'args' as const, idempotencyWindow: 'cross-run' as const,
  execute: async () => { state.n++; return { charged: 100 }; },
});
/** A model that asks for `charge` `times` times (one per step), then answers. */
const asking = (times: number) => createMockModel(async ({ prompt }: any) => {
  const done = countToolResults(prompt);
  return done < times ? toolCallResult('charge', `call-${done}`, ARGS) : finalTextResult('done');
});
const drive = (journal: InMemoryJournal, runId: string, state: { n: number }, times: number, limits?: object) =>
  runDurable({ runId, journal, model: asking(times), tools: { charge: chargeTool(state) }, prompt: 'go', stopWhen: stepCountIs(times + 2), ...(limits ? { limits } : {}) } as never);

/** A run that really executes the shared work once. */
async function doTheWork(journal: InMemoryJournal, runId: string, state: { n: number }): Promise<void> {
  await drive(journal, runId, state, 1);
  expect(state.n, `setup: ${runId} really ran the body`).toBe(1);
}
/** A run whose calls all hit the work another run did: shadows, no body. Its mirror rows are asserted to be there. */
async function shadowsOnly(journal: InMemoryJournal, runId: string, state: { n: number }, times: number, limits?: object): Promise<void> {
  const before = state.n;
  await drive(journal, runId, state, times, limits);
  expect(state.n, `setup: ${runId} executed nothing (its calls were deduplicated)`).toBe(before);
  const mine = (await callRecordsOnStore(journal, runId)).flatMap((r) => ((r.resolvedBy ?? []) as Array<{ runId: string; toolCallId: string }>).map((b, i) => ({ by: b.runId, id: b.toolCallId, first: i === 0 })));
  expect(new Set(mine.filter((b) => b.by === runId).map((b) => b.id)).size, `setup: ${runId}'s ${times} calls are resolved by a record it did not execute`).toBe(times);
  expect(mine.filter((b) => b.by === runId && b.first), `setup: none of them is the run that executed it`).toEqual([]);
}
/** The calls of `runId` whose record names `runId` as the run that executed it. */
const ranHere = async (journal: InMemoryJournal, runId: string) =>
  (await callRecordsOnStore(journal, runId)).filter((r) => ((r.resolvedBy ?? [])[0] as { runId?: string } | undefined)?.runId === runId);

const gate = (journal: InMemoryJournal, runId: string, limits: object, toolName = 'other', hash = 'h-other') =>
  checkToolGate(journal as never, runId, toolName, hash, limits as never);
const succeeded = async (journal: InMemoryJournal, runId: string) =>
  (await (await scopeOf(journal, 'seed-skips')).store.toolCalls.readCounters({ ...(await scopeOf(journal, 'seed-skips')).at, runId } as never)).request?.succeededToolCalls ?? 0;

describe('maxToolCalls, seeded from a run whose history holds ONE record', () => {
  // The live rule only counts a call that ended `succeeded` here. A cross-run dedup hit returns without executing, so it
  // counts nothing — but it does leave a shadow. Counting it would make the run die having executed zero tools.
  it('a shadow does not spend the budget', async () => {
    const journal = new InMemoryJournal(); const state = { n: 0 };
    await doTheWork(journal, 'runA', state);
    await shadowsOnly(journal, 'runB', state, 1);
    expect(await succeeded(journal, 'runB'), 'the store counted a call runB never executed').toBe(0);

    const breach = await gate(journal, 'runB', { maxToolCalls: 1 });
    expect(breach, 'the run was charged for a call it never executed').toBeUndefined();
  });

  // The other direction, and the one that catches an over-broad skip.
  it('a real tool record still does', async () => {
    const journal = new InMemoryJournal();
    const epoch = await seedModelStep(journal, 'runA', { content: [] }, { end: 'open' });
    await seedToolCall(journal, 'runA', epoch, 'call-A', { charged: 100 }); // no mirror
    expect(await succeeded(journal, 'runA'), 'setup: the store counts the real call').toBe(1);

    const breach = await gate(journal, 'runA', { maxToolCalls: 1 });
    expect(breach?.kind, 'budget reconstruction is disabled — a resumed run gets its whole budget back')
      .toBe('maxToolCalls');
  });

  // A run's call that carries no mirror at all (what a call written before shadows existed is: a row with no `source`) is a
  // real call. The case "a record carrying `mirrorOf: undefined` is not a shadow" is the same fact: a row's mirror is its
  // `source` column, present or null, so there is no third shape to pin (CHANGELOG: no journal keys).
  it('a real call with no mirror (a call written before shadows existed) still does', async () => {
    const journal = new InMemoryJournal(); const state = { n: 0 };
    await doTheWork(journal, 'old', state); // the engine's own execution: a row with no mirror
    expect((await ranHere(journal, 'old')).length, 'setup: the record is its own execution, not a copy of another run\'s').toBe(1);

    const breach = await gate(journal, 'old', { maxToolCalls: 1 });
    expect(breach?.kind).toBe('maxToolCalls');
  });

  // Mixed history: the real call is counted, the shadow is not. A skip that also dropped the real
  // record would leave the budget untouched and this test would fail.
  it('counts only the real record when both shapes are present', async () => {
    const journal = new InMemoryJournal(); const state = { n: 0 };
    await doTheWork(journal, 'first', state);
    // 'mix' did its own work (another argument) and also hit the shared one
    const other = createMockModel(async ({ prompt }: any) => {
      const done = countToolResults(prompt);
      return done === 0 ? toolCallResult('charge', 'call-shadow', ARGS) : done === 1 ? toolCallResult('charge', 'call-real', { sku: 'xyz' }) : finalTextResult('done');
    });
    await runDurable({ runId: 'mix', journal, model: other, tools: { charge: chargeTool(state) }, prompt: 'go', stopWhen: stepCountIs(5) } as never);
    expect(state.n, 'setup: mix executed one body of its own').toBe(2);
    expect((await callRecordsOnStore(journal, 'mix')).length, 'setup: two records, one shared and one its own').toBe(2);
    expect((await ranHere(journal, 'mix')).length, 'setup: one of them is its own execution').toBe(1);
    expect(await succeeded(journal, 'mix')).toBe(1);

    expect(await gate(journal, 'mix', { maxToolCalls: 2 }),
      'the shadow was counted — the run is one call short of its budget').toBeUndefined();
    expect((await gate(journal, 'mix', { maxToolCalls: 1 }))?.kind,
      'the real call was skipped too').toBe('maxToolCalls');
  });
});

describe('loop detection: the chain the store keeps (the run row\'s `loop_*`), moved by each outcome', () => {
  // The chain is no longer rebuilt from the run's history (design §8 "the loop chain at a tool outcome": no seeding;
  // it is moved by the live rule at every outcome the run writes). Three shadows of one shared cross-run action are
  // calls the run never wrote an outcome for (a dedup hit writes no terminal), so they must not look like repeats;
  // three real outcomes must.
  const LOOP = { loopDetection: { maxRepeats: 2 } };
  it('shadows do not build a repeat chain', async () => {
    const journal = new InMemoryJournal(); const state = { n: 0 };
    await doTheWork(journal, 'runA', state);
    await shadowsOnly(journal, 'runB', state, 3, LOOP); // the run itself was not stopped for looping either

    const breach = await gate(journal, 'runB', LOOP, 'charge', HEX);
    expect(breach, 'a run was accused of looping on a tool it never called').toBeUndefined();
  });

  it('real repeats still do', async () => {
    const journal = new InMemoryJournal(); const state = { n: 0 };
    // Three REAL executions of one call (no shared window: each body runs); the engine's own live rule moves the chain.
    const real = { description: 'charge', sideEffect: false, execute: async () => { state.n++; return { charged: 100 }; } };
    await runDurable({ runId: 'runA', journal, model: asking(3), tools: { charge: real }, prompt: 'go', stopWhen: stepCountIs(6), limits: LOOP } as never).catch(() => undefined);
    expect(state.n, 'setup: the bodies really ran (the chain is the live rule\'s)').toBeGreaterThanOrEqual(2);

    const breach = await gate(journal, 'runA', LOOP, 'charge', HEX);
    expect(breach?.kind, 'loop detection no longer sees real repeats').toBe('loop');
  });
});
