// AUDIT A3: markRunTainted used to SWALLOW a write failure. The common shape is a single untrusted fetch
// then act — no "next" untrusted output to retry the mark — so one transient blip left the run
// permanently un-tainted and the injection defense disarmed. It now retries and, on final failure,
// surfaces the loss LOUDLY (without throwing — the mark runs at the untrusted tool's invocation, so
// throwing would kill that tool).
//
// The mark is the store's ("record a taint", `run_taints`): the failure is made where the store writes it — the
// operation's own transaction refused by the store's connection — through a real store, not a hand-made journal.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { InMemoryJournal } from '../src/journal.js';
import { markRunTainted, readRunTaint } from '../src/taint.js';
import { claimRunOwner, UNKNOWN } from '../src/run-identity.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';

afterEach(() => vi.restoreAllMocks());

/** A store-made journal holding run `runId`, whose "record a taint" transaction fails `fails` times (Infinity: always). */
async function failingStore(runId: string, fails: number): Promise<{ journal: InMemoryJournal; attempts: () => number }> {
  const journal = new InMemoryJournal();
  await claimRunOwner(journal, runId, UNKNOWN);
  const engine = engineOf((await scopeOf(journal, 'test')).store) as unknown as { transaction: (fn: unknown, o?: { label?: string }) => Promise<unknown> };
  const real = engine.transaction.bind(engine);
  let attempts = 0;
  engine.transaction = (fn, o) => {
    if (o?.label !== 'toolCalls.recordTaint') return real(fn, o);
    attempts++;
    return attempts <= fails ? Promise.reject(new Error(fails === Infinity ? 'storage down' : 'transient')) : real(fn, o);
  };
  return { journal, attempts: () => attempts };
}

describe('markRunTainted (audit A3)', () => {
  it('A3: retries a transient write failure instead of silently swallowing', async () => {
    const { journal, attempts } = await failingStore('r1', 2);
    await markRunTainted(journal, 'r1', { toolCallId: 'c', toolName: 'fetch', source: 'tool' });
    expect(attempts()).toBeGreaterThanOrEqual(3); // did not give up after the first failure
    expect(await readRunTaint(journal, 'r1')).toMatchObject({ toolName: 'fetch' }); // eventually persisted
  });

  it('A3: a permanent write failure is surfaced LOUDLY (not swallowed) and does not throw', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { journal } = await failingStore('r2', Infinity);
    await expect(
      markRunTainted(journal, 'r2', { toolCallId: 'c', toolName: 'fetch', source: 'tool' }),
    ).resolves.toBeUndefined(); // does not throw — must not kill the run
    expect(err).toHaveBeenCalled();
    expect(String(err.mock.calls[0]?.[0])).toContain('DISARMED');
    expect(await readRunTaint(journal, 'r2')).toBeUndefined();
  });
});
