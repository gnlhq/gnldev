// A failed cross-run claim must have a way back that does not mean wiping every claim.
//
// A side-effecting tool that threw is deliberately not re-run: the failure may have happened AFTER
// the charge, so re-running could double it — its outcome is unknown, and the call asks the outcome
// question (OutcomeUnknownError). That refusal is right. What was missing is the exit. In the
// cross-run window the claim key carries no runId, so one transient network error on order o-1 wrote
// `{status:'failed'}` under a GLOBAL key and every later attempt — any run, forever — was refused.
//
// The refusal once named `approvals[<toolCallId>] = true`, which cannot be used from there: withIdempotency
// runs outside runDurable and has no approvals channel, and the toolCallId in the message is a fresh
// one each attempt, so nothing could have pre-approved it. The only documented escape was
// `journal.deletePrefix('xrun:')` — discard every cross-run dedup record to recover one order.
//
// releaseFailedClaim releases exactly one, and only when it failed. Refusing to release a SUCCEEDED
// claim is the important half: that record IS the exactly-once guarantee, and a helper that could
// remove it would be a double-charge waiting for a tired operator at 3am.
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { InMemoryJournal } from '../src/journal.js';
import { withIdempotency, releaseFailedClaim } from '../src/idempotent-tools.js';
import { OutcomeUnknownError, declareInDoubtNotDone } from '../src/index.js';
import { argsHash } from '../src/hash.js';
import { recordOfWindow } from '../src/window-row.js';
import { scopeOf } from '../src/store-scope.js';
import { hookCalls } from './fixtures/hook-writes.js';
import { crossRunWindow, windowOnStore, windowScopesOnStore } from './store-window-rows.js';

/** A charge that fails `failTimes` times, then succeeds. Counts REAL executions. */
function chargeTool() {
  const state = { attempts: 0, failTimes: 1 };
  const tools = {
    charge: {
      description: 'charge an order',
      inputSchema: z.object({ orderId: z.string() }),
      execute: async () => {
        state.attempts++;
        if (state.attempts <= state.failTimes) throw new Error('transient network error');
        return { ok: true, attempt: state.attempts };
      },
    },
  };
  return { tools, state };
}

const call = (t: never, id: string, args: unknown) =>
  (t as { charge: { execute: (a: unknown, c: unknown) => Promise<unknown> } })
    .charge.execute(args, { toolCallId: id });

describe('releasing a failed cross-run claim', () => {
  it('the refusal is permanent until released — the behaviour that made this necessary', async () => {
    const journal = new InMemoryJournal();
    const { tools, state } = chargeTool();
    const wrap = () => withIdempotency(tools as never, { journal, window: 'cross-run' });

    // R12: a side-effecting body that throws is an unknown outcome — the outcome question, naming the cause.
    await expect(call(wrap() as never, 'c1', { orderId: 'o-1' })).rejects.toThrow(OutcomeUnknownError);
    // A second attempt asks the same question — not re-run. Correct, and permanent.
    await expect(call(wrap() as never, 'c2', { orderId: 'o-1' })).rejects.toThrow(OutcomeUnknownError);
    expect(state.attempts, 'the side effect must not have been attempted twice').toBe(1);
  });

  it('the refusal names a remedy that works from here', async () => {
    const journal = new InMemoryJournal();
    const { tools, state } = chargeTool();
    const wrap = () => withIdempotency(tools as never, { journal, window: 'cross-run' });
    await expect(call(wrap() as never, 'c1', { orderId: 'o-2' })).rejects.toThrow();

    const err = await call(wrap() as never, 'c2', { orderId: 'o-2' }).catch((e: Error) => e);
    // The outcome question names the answers (not approvals, which do not exist on this path)…
    expect(err).toBeInstanceOf(OutcomeUnknownError);
    expect((err as Error).message).toContain('declareInDoubtNotDone');
    expect((err as Error).message).not.toContain("approvals['c2']");
    // …and the answer works from here: the call runs once more, exactly once.
    const digest = argsHash({ orderId: 'o-2' });
    const row = await windowOnStore(journal, crossRunWindow('charge', digest));
    expect(row, 'the failed claim is the cross-run window row').toBeTruthy();
    const key = `xrun:args-charge-${digest}`; // the record's identity as declareInDoubtNotDone names it
    const record = recordOfWindow(row)!; // the failed record as the engine reads it off the window's row
    expect(record.status).toBe('failed');
    expect(await declareInDoubtNotDone(journal, { runId: row!.ranBy?.runId ?? 'ambient', key, status: 'failed', attempts: row!.attempts ?? 1, record }, { by: 'operator' })).toBe(true);
    expect(await call(wrap() as never, 'c3', { orderId: 'o-2' })).toMatchObject({ ok: true });
    expect(state.attempts).toBe(2);
  });

  it('after releasing, the same arguments run again — exactly once', async () => {
    const journal = new InMemoryJournal();
    const { tools, state } = chargeTool();
    const wrap = () => withIdempotency(tools as never, { journal, window: 'cross-run' });

    await expect(call(wrap() as never, 'c1', { orderId: 'o-3' })).rejects.toThrow();
    expect(await releaseFailedClaim(journal, { toolName: 'charge', args: { orderId: 'o-3' } })).toBe(true);

    const result = await call(wrap() as never, 'c2', { orderId: 'o-3' });
    expect(result).toMatchObject({ ok: true });
    expect(state.attempts).toBe(2); // one failure, one success

    // And the retry did not disable dedup: a further call replays rather than charging again.
    await call(wrap() as never, 'c3', { orderId: 'o-3' });
    expect(state.attempts, 'dedup stopped protecting the tool after a release').toBe(2);
  });

  it('refuses to release a SUCCEEDED claim — that record is the exactly-once guarantee', async () => {
    const journal = new InMemoryJournal();
    const { tools, state } = chargeTool();
    state.failTimes = 0; // succeeds immediately
    const wrap = () => withIdempotency(tools as never, { journal, window: 'cross-run' });

    await call(wrap() as never, 'c1', { orderId: 'o-4' });
    await expect(releaseFailedClaim(journal, { toolName: 'charge', args: { orderId: 'o-4' } }))
      .rejects.toThrow(/would let the side effect run a second time/);
  });

  it('releasing something that was never claimed is a no-op, not an error', async () => {
    const journal = new InMemoryJournal();
    expect(await releaseFailedClaim(journal, { toolName: 'charge', args: { orderId: 'never' } })).toBe(false);
  });

  it('releases only the named claim, leaving other orders\' claims intact', async () => {
    const journal = new InMemoryJournal();
    const { tools, state } = chargeTool();
    state.failTimes = Infinity; // BOTH orders must fail — otherwise the second one never gets a claim
    const wrap = () => withIdempotency(tools as never, { journal, window: 'cross-run' });

    await expect(call(wrap() as never, 'a1', { orderId: 'o-5' })).rejects.toThrow();
    // A second order also fails, so there are two poisoned records.
    await expect(call(wrap() as never, 'b1', { orderId: 'o-6' })).rejects.toThrow();

    await releaseFailedClaim(journal, { toolName: 'charge', args: { orderId: 'o-5' } });
    // Two records remain, not one: a release is now a compare-and-set to a 'released' tombstone rather
    // than a deletion (see releaseFailedClaim). o-5's record still exists, it just no longer refuses.
    // The claims themselves; each also has an `xrun:owner-` companion saying whose it is, untouched.
    const remaining = await windowScopesOnStore(journal, { scopeKind: 'org', toolName: 'charge' });
    expect(remaining.length, `the release touched more than its own record: ${JSON.stringify(remaining)}`).toBe(2);
    // The owner of each claim (the `xrun:owner-` companion) is its row's owner columns, untouched.
    for (const o of ['o-5', 'o-6']) expect((await windowOnStore(journal, crossRunWindow('charge', argsHash({ orderId: o }))))?.ownerKind, `the owner of ${o} is left alone`).not.toBeNull();
    const released = await windowOnStore(journal, crossRunWindow('charge', argsHash({ orderId: 'o-5' })));
    expect(released?.state).toBeDefined();
    // ...and the survivor is still refusing, i.e. o-6 was not quietly released too.
    await expect(call(wrap() as never, 'b2', { orderId: 'o-6' })).rejects.toThrow(OutcomeUnknownError);
  });

  it('refuses to release a claim that SUCCEEDED while it was being released', async () => {
    // The double charge this prevents, reproduced. The first version read the record, saw 'failed', then
    // deleted — and a concurrent retry can succeed in that gap. Deleting then removes a SUCCEEDED claim,
    // so the next call runs the side effect again. Measured before the fix: 3 real charges where 2 were
    // correct. The tool is `idempotent: true` because that is what makes an automatic retry possible at
    // all; without it nothing could have raced.
    const journal = new InMemoryJournal();
    let charges = 0;
    const tools = {
      charge: {
        description: 'charge an order',
        inputSchema: z.object({ orderId: z.string() }),
        idempotent: true,
        execute: async () => { charges++; if (charges === 1) { stop.abort(); throw new Error('transient'); } return { ok: true }; },
      },
    };
    const wrap = () => withIdempotency(tools as never, { journal, window: 'cross-run' });
    const fire = (id: string) => call(wrap() as never, id, { orderId: 'o-race' });
    // Q6.1: an idempotent call is attempted again inside its own step, so its first failure would end as a
    // success and leave no failed claim to race over. A stopped call is not retried (the engine stops at a
    // cancel): the first call is cancelled by its own body, so it ends with exactly one failed attempt.
    const stop = new AbortController();
    const fireStopped = () => (wrap() as { charge: { execute: (a: unknown, c: unknown) => Promise<unknown> } })
      .charge.execute({ orderId: 'o-race' }, { toolCallId: 'c1', abortSignal: stop.signal });

    await fireStopped().catch(() => {});                  // fails once, not retried → the claim says 'failed'
    // Slip a successful retry between releaseFailedClaim's read and its write.
    let slipped = false;
    await hookCalls(journal, async (c, next) => {
      const v = await next();
      if (!slipped && c.name === 'toolCalls.readWindow') { slipped = true; await fire('c2'); }
      return v;
    }, { scopeOf });

    await expect(releaseFailedClaim(journal, { toolName: 'charge', args: { orderId: 'o-race' } }))
      .rejects.toThrow(/changed while it was being released/);

    await fire('c3'); // must replay the success, not charge again
    expect(charges, 'the release destroyed a succeeded claim and the side effect ran twice').toBe(2);
  });

  it('needs a journal that can compare-and-set, and says so rather than racing', async () => {
    // Fail closed: a journal that is not a store's own has no compare-and-set, so the release cannot tell a
    // still-failed claim from one that just succeeded, and doing it anyway is the double charge above.
    const noCas = { get: async () => undefined, put: async () => undefined };
    await expect(releaseFailedClaim(noCas as never, { toolName: 'charge', args: { orderId: 'o-7' } }))
      .rejects.toThrow(/compareAndSet/);
  });
});
