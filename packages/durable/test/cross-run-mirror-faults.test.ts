// The call's pointer on the run is NOT a convenience the engine may lose quietly.
//
// A cross-run tool step is pointed at from its run (`pointWindow`) before the window row's claim, so the run reads as
// busy while the call executes and the operator has something to click. The pointer, the window row's insert and the
// run's mirror of it are ONE transaction of the store: the pointer guards erasure (an erased run takes no pointer), so a
// failing pointer write THROWS. It is never swallowed, and "the window record is there but the run's copy is lost"
// cannot occur: either the call is pointed, claimed and recorded whole, or nothing of it exists.
//
// What these cells hold, for a store write that fails (a Postgres connection reset, a statement timeout, ENOSPC):
//   - the failure surfaces to the caller (the model is handed the tool's error; the effect did NOT run),
//   - nothing half-written remains: no window row, no call row, no claim poisoned (nothing to release), and
//   - the next attempt runs the effect exactly once; a replay of a recorded charge never re-charges and never touches
//     the authoritative record.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { z } from 'zod';
import { InMemoryJournal } from '../src/journal.js';
import { runDurable } from '../src/run.js';
import { withIdempotency } from '../src/idempotent-tools.js';
import { gnlTool } from '../src/types.js';
import { scopeOf } from '../src/store-scope.js';
import { hookCalls } from './fixtures/hook-writes.js';
import { windowScopesOnStore, windowOnStore } from './store-window-rows.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';

/**
 * The pointer write (`pointWindow`, the store write that places the call under its run) is the one that fails; the window
 * row's claim is a different write. `failing: 'once'` is a transient blip on the first pointer write, `'always'` a backend
 * that refuses every one, `'after-first'` one whose first pointer write lands and every later one fails.
 */
async function hostileJournal(failing: 'once' | 'always' | 'after-first', op = 'toolCalls.pointWindow') {
  const journal = new InMemoryJournal();
  const state = { mirrorAttempts: 0 };
  let armed = true;
  await hookCalls(journal, (call, next) => {
    if (call.name === op) {
      state.mirrorAttempts++;
      if (failing === 'always' || (failing === 'once' && armed) || (failing === 'after-first' && state.mirrorAttempts > 1)) { armed = false; throw new Error('ECONNRESET: journal write failed'); }
    }
    return next();
  }, { scopeOf });
  return Object.defineProperty(journal, 'mirrorAttempts', { get: () => state.mirrorAttempts }) as InMemoryJournal & { readonly mirrorAttempts: number };
}

/** The window row of a call: its scope and tool come from the store's listing, its digest from the run's pointer rows. */
async function windowRecord(journal: InMemoryJournal, scope: { scopeKind: 'request' | 'thread' | 'org'; scopeId: string; toolName: string }) {
  const s = await scopeOf(journal, 'test');
  for (const runId of ['r1', 'r2']) {
    for (const r of await s.store.toolCalls.listRunCalls({ ...s.at, runId } as never)) {
      if (r.source && r.source.scopeKind === scope.scopeKind && r.source.toolName === scope.toolName) return windowOnStore(journal, r.source);
    }
  }
  return undefined;
}

/** What the model was handed as the tool's result (the error text when the call failed), per model built. */
const told: string[] = [];
const model = (toolCallId: string) =>
  createMockModel(async ({ prompt }: never) => {
    if (countToolResults(prompt as never) === 0) return toolCallResult('charge', toolCallId, { orderId: 'o-1' });
    told.push(JSON.stringify((prompt as unknown as Array<{ role: string; content: unknown }>).filter((m) => m.role === 'tool')));
    return finalTextResult('done');
  });
/** The calls of a run as the store lists them, and the number of window rows: what a failed attempt must not leave behind. */
async function leftBehind(journal: InMemoryJournal, runId: string) {
  const s = await scopeOf(journal, 'test');
  return { calls: (await s.store.toolCalls.listRunCalls({ ...s.at, runId } as never)).length, windows: (await windowScopesOnStore(journal, {})).length };
}

const chargeTool = (onExec: () => void) => gnlTool({
  description: 'charge',
  inputSchema: z.object({ orderId: z.string() }),
  idempotency: 'args',
  idempotencyWindow: 'cross-run',
  execute: async () => { onExec(); return { charged: 100 }; },
} as never);

afterEach(() => { vi.restoreAllMocks(); told.length = 0; });

describe('a failing pointer write', () => {
  it('surfaces and leaves nothing half-written: no charge, no orphan row, and the next attempt charges once', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const journal = await hostileJournal('once');
    let executed = 0;
    const charge = chargeTool(() => { executed++; });

    await runDurable({ runId: 'r1', journal, model: model('call-1'), tools: { charge }, prompt: 'go' } as never);
    expect(journal.mirrorAttempts, 'the pointer was never attempted — this test proves nothing').toBe(1);
    expect(told.join(' '), 'the failure did not surface to the caller').toMatch(/ECONNRESET/);
    expect(executed, 'the effect ran although its pointer was lost').toBe(0);
    expect(await leftBehind(journal, 'r1'), 'a failed pointer left a call row or a window row behind').toEqual({ calls: 0, windows: 0 });

    // The retry the operator would run: nothing was poisoned, so the effect runs, once.
    await runDurable({ runId: 'r2', journal, model: model('call-2'), tools: { charge }, prompt: 'go' } as never);
    expect(executed, 'the next attempt did not run the effect once').toBe(1);
    const [authoritative] = await windowScopesOnStore(journal, { scopeKind: 'org', toolName: 'charge' });
    expect((await windowRecord(journal, authoritative!))?.state).toBe('succeeded');
    await runDurable({ runId: 'r3', journal, model: model('call-3'), tools: { charge }, prompt: 'go' } as never);
    expect(executed, 'the side effect ran a second time').toBe(1);
  });

  it('does not fail a pure dedup replay, which needs no pointer and has nothing to lose', async () => {
    // A replay executes nothing and writes nothing under its run: it is answered from the window row's record. A store
    // that now refuses pointer writes cannot take a successful no-op down, and cannot cause a second charge.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const journal = await hostileJournal('after-first');
    let executed = 0;
    const charge = chargeTool(() => { executed++; });

    await runDurable({ runId: 'r1', journal, model: model('call-1'), tools: { charge }, prompt: 'go' } as never);
    expect(executed).toBe(1);
    const second = await runDurable({ runId: 'r2', journal, model: model('call-2'), tools: { charge }, prompt: 'go' } as never);

    expect((second as { text?: string }).text, 'a dedup replay failed because of a pointer write').toBe('done');
    expect(told.join(' '), 'the replay was handed an error instead of the earlier result').not.toMatch(/ECONNRESET/);
    expect(executed, 'the replay charged again').toBe(1);
  });

  it('leaves the authoritative record alone — a later run under a failing pointer write does not touch it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const journal = await hostileJournal('after-first');
    const charge = chargeTool(() => {});
    await runDurable({ runId: 'r1', journal, model: model('call-1'), tools: { charge }, prompt: 'go' } as never);
    await runDurable({ runId: 'r2', journal, model: model('call-2'), tools: { charge }, prompt: 'go' } as never);

    const [authoritative] = await windowScopesOnStore(journal, { scopeKind: 'org', toolName: 'charge' });
    expect(authoritative, 'the window row was never written').toBeTruthy();
    const record = await windowRecord(journal, authoritative!);
    expect(record?.state).toBe('succeeded');
    expect(record?.result).toEqual({ charged: 100 });
  });

  it('is not permanent: a question whose write failed is recorded whole, and visible, on the next attempt', async () => {
    // A lost pointer must not leave the run invisible forever, nor a claim poisoned (a suspended or running claim that
    // `releaseFailedClaim` refuses). Measured before: one transient failure on a run waiting for approval left the run
    // `running` with no tool record, Studio's inbox empty, and the claim stuck. Now the failed attempt leaves NOTHING, so
    // the next attempt of the same run writes the pointer with the claim and the question, whole.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // The question a guard asks is written with the window row (`decideWindow`), the pointer and the row in one transaction.
    const journal = await hostileJournal('once', 'toolCalls.decideWindow');
    const guard = async () => ({ action: 'require-approval' as const, reason: 'big' });
    const charge = chargeTool(() => {});

    await runDurable({ runId: 'r1', journal, model: model('call-1'), tools: { charge }, guard, prompt: 'go' } as never);
    expect(journal.mirrorAttempts, 'the write was never attempted — this test proves nothing').toBe(1);
    expect(await leftBehind(journal, 'r1'), 'the failed write left a row behind — a claim nobody can release').toEqual({ calls: 0, windows: 0 });

    // The next time anything replays this run, the call is pointed and recorded. The FIRST call completed the run (the model was told the
    // tool's error), and a run that ended reads its own ending: so the question is in what this call returned, the step is `suspended`,
    // and `listRuns` reads `completed`, not `suspended`.
    const second = await runDurable({ runId: 'r1', journal, model: model('call-1'), tools: { charge }, guard, prompt: 'go' } as never) as { interrupts?: Array<{ toolCallId?: string }> };
    expect(second.interrupts?.length, 'the second call carries the question').toBe(1);

    const step = (await journal.readRun('r1')).find((e) => e.kind === 'tool');
    expect(step, 'the call was never recorded — the run stays invisible to the approvals inbox forever').toBeTruthy();
    expect((step?.value as { status?: string })?.status).toBe('suspended');
    const runs = await journal.listRuns();
    expect(runs.find((r) => r.runId === 'r1')?.status,
      'a run that ended reads its own ending').toBe('completed');
  });

  it('does not turn a withIdempotency dedup HIT into a journal write', async () => {
    // withIdempotency runs outside runDurable, where ctx.runId is a placeholder shared by every call in
    // the process. Mirroring there invented a run: one business key called 1000 times grew the journal
    // to 1001 rows and listRuns reported a single run with 1000 tool calls. The dedup hit is this API's
    // hot path — it wrote nothing before, and must write nothing now.
    const journal = new InMemoryJournal();
    let executed = 0;
    const tools = {
      charge: {
        description: 'charge an order',
        inputSchema: z.object({ orderId: z.string() }),
        execute: async () => { executed++; return { ok: true }; },
      },
    };
    const wrap = () => withIdempotency(tools as never, { journal, window: 'cross-run' });
    const call = (id: string) =>
      (wrap() as unknown as { charge: { execute: (a: unknown, c: unknown) => Promise<unknown> } })
        .charge.execute({ orderId: 'o-1' }, { toolCallId: id });

    for (let i = 0; i < 25; i++) await call(`c${i}`);

    expect(executed, 'the claim did not dedup').toBe(1);
    const sc = await scopeOf(journal, 'test');
    expect(await sc.store.toolCalls.listRunCalls({ ...sc.at, runId: 'ambient' } as never).catch(() => []), 'each dedup hit wrote a shadow record').toEqual([]);
    expect(await windowScopesOnStore(journal, { scopeKind: 'org', toolName: 'charge' }), 'one window row, however many hits').toHaveLength(1);
  });
});
