import { describe, it, expect } from 'vitest';
import { InMemoryJournal } from '../src/journal.js';
import { durableTool } from '../src/durable-tool.js';
import { RetryLimitExceededError, OutcomeUnknownError } from '../src/errors.js';
import { declareInDoubtNotDone } from '../src/index.js';
import { readToolEntry } from './store-seed.js';
import type { Processor } from '../src/processor.js';

describe('durableTool — exactly-once', () => {
  it('when the same toolCallId is called twice, the underlying execute runs once', async () => {
    const journal = new InMemoryJournal();
    let calls = 0;
    const base = {
      execute: async (args: { amount: number }) => {
        calls++;
        return { charged: args.amount };
      },
    };
    const dt = durableTool(base, { journal, runId: 'r1' });

    const o1 = await dt.execute!({ amount: 20 }, { toolCallId: 'call-1' });
    const o2 = await dt.execute!({ amount: 20 }, { toolCallId: 'call-1' });

    expect(calls).toBe(1);
    expect(o1).toEqual({ charged: 20 });
    expect(o2).toEqual({ charged: 20 }); // replayed from the journal
  });

  it('different toolCallId → runs every time', async () => {
    const journal = new InMemoryJournal();
    let calls = 0;
    // The default duplicate ladder is now 'suspend' (an identical keyless repeat is asked about); this
    // test isolates the toolCallId-keyed record, so the ladder stays at 'warn'.
    const dt = durableTool({ execute: async () => ++calls }, { journal, runId: 'r1', limits: { sideEffectDuplicates: 'warn' } } as any);

    await dt.execute!({}, { toolCallId: 'a' });
    await dt.execute!({}, { toolCallId: 'b' });

    expect(calls).toBe(2);
  });

  it('a failed record can be re-executed (marked idempotent; only succeeded is memoized)', async () => {
    const journal = new InMemoryJournal();
    let calls = 0;
    const dt = durableTool(
      {
        idempotent: true, // H7: because of the safe default, retry needs an explicit marker
        execute: async () => {
          calls++;
          if (calls === 1) throw new Error('boom');
          return 'ok';
        },
      },
      { journal, runId: 'r1' },
    );

    // Q6.1: the failed attempt is re-executed by the engine inside the SAME call; the caller sees the success.
    const out = await dt.execute!({}, { toolCallId: 'x' });

    expect(out).toBe('ok');
    expect(calls).toBe(2);
    // Only the success is memoized: a further call replays it, the body does not run again.
    expect(await dt.execute!({}, { toolCallId: 'x' })).toBe('ok');
    expect(calls).toBe(2);
  });
});

describe('durableTool — Bounded retry + side-effect distinction', () => {
  it('when maxRetries is unspecified, the default (3) limit results in a permanent failed — no infinite retry', async () => {
    const journal = new InMemoryJournal();
    let calls = 0;
    const dt = durableTool(
      {
        idempotent: true, // H7
        execute: async () => {
          calls++;
          throw new Error('always blows up');
        },
      },
      { journal, runId: 'r1' },
    );

    // Q6.1 / W3: ONE call makes up to maxRetries (3) attempts inside itself, then rejects with the last error.
    await expect(dt.execute!({}, { toolCallId: 'x' })).rejects.toThrow('always blows up'); // attempts 1-3
    expect(calls).toBe(3);

    // A further call: the limit was reached → the underlying execute does NOT run again, permanently failed.
    await expect(dt.execute!({}, { toolCallId: 'x' })).rejects.toThrow(RetryLimitExceededError);
    expect(calls).toBe(3);
  });

  it('customizable via tool.maxRetries=1', async () => {
    const journal = new InMemoryJournal();
    let calls = 0;
    const dt = durableTool(
      {
        idempotent: true, // H7
        maxRetries: 1,
        execute: async () => {
          calls++;
          throw new Error('boom');
        },
      },
      { journal, runId: 'r1' },
    );

    await expect(dt.execute!({}, { toolCallId: 'x' })).rejects.toThrow('boom'); // attempt 1 (limit=1)
    await expect(dt.execute!({}, { toolCallId: 'x' })).rejects.toThrow(RetryLimitExceededError); // blocked immediately
    expect(calls).toBe(1);
  });

  it('sideEffect:true tool that threw → NO automatic re-run: the outcome question; only "it did not happen" re-runs it', async () => {
    const journal = new InMemoryJournal();
    let calls = 0;
    const ctx: any = { journal, runId: 'r1' };
    const dt = durableTool(
      {
        sideEffect: true,
        execute: async () => {
          calls++;
          if (calls === 1) throw new Error('charge failed');
          return { charged: true };
        },
      },
      ctx,
    );

    // R12: a side-effecting body that throws is an unknown outcome.
    await expect(dt.execute!({}, { toolCallId: 'pay-1' })).rejects.toThrow(OutcomeUnknownError);
    expect(calls).toBe(1);

    // The call is not re-run; an approval is no answer to the question either.
    await expect(dt.execute!({}, { toolCallId: 'pay-1' })).rejects.toThrow(OutcomeUnknownError);
    ctx.approvals = { 'pay-1': true };
    await expect(dt.execute!({}, { toolCallId: 'pay-1' })).rejects.toThrow(OutcomeUnknownError);
    expect(calls).toBe(1);

    // The answer "it did not happen" lets the call run again.
    const key = 'r1:tool:pay-1';
    const record = await readToolEntry(journal, 'r1', key);
    expect(record.status, 'the unknown outcome is on the call\'s record').toBe('failed');
    expect(await declareInDoubtNotDone(journal, { runId: 'r1', key, status: 'failed', attempts: 1, record }, { by: 'operator' })).toBe(true);
    const out = await dt.execute!({}, { toolCallId: 'pay-1' });
    expect(out).toEqual({ charged: true });
    expect(calls).toBe(2);
  });

  it('idempotent:false behaves equivalently to sideEffect', async () => {
    const journal = new InMemoryJournal();
    let calls = 0;
    const dt = durableTool(
      {
        idempotent: false,
        execute: async () => {
          calls++;
          throw new Error('boom');
        },
      },
      { journal, runId: 'r1' },
    );

    await expect(dt.execute!({}, { toolCallId: 'x' })).rejects.toThrow(OutcomeUnknownError);
    await expect(dt.execute!({}, { toolCallId: 'x' })).rejects.toThrow(OutcomeUnknownError);
    expect(calls).toBe(1);
  });

  it('SAFE DEFAULT: an unmarked tool that threw is an unknown outcome — not re-run; the answer "it did not" re-runs it', async () => {
    const journal = new InMemoryJournal();
    let calls = 0;
    const dt = durableTool(
      {
        execute: async () => {
          calls++;
          if (calls < 2) throw new Error('transient error');
          return 'ok';
        },
      },
      { journal, runId: 'r1' },
    );

    await expect(dt.execute!({}, { toolCallId: 'x' })).rejects.toThrow(OutcomeUnknownError);
    // An unmarked tool is assumed to be side-effecting → NO automatic re-run.
    await expect(dt.execute!({}, { toolCallId: 'x' })).rejects.toThrow(/side effects/);
    expect(calls).toBe(1); // the body did NOT run a second time

    // An approval is no answer: the body still does not run.
    const approvedCtx = { journal, runId: 'r1', approvals: { x: true } };
    const dtApproved = durableTool(
      { execute: async () => { calls++; return 'ok'; } },
      approvedCtx as any,
    );
    await expect(dtApproved.execute!({}, { toolCallId: 'x' })).rejects.toThrow(OutcomeUnknownError);
    expect(calls).toBe(1);

    // The explicit answer "it did not happen" = re-run knowing the risk.
    const key = 'r1:tool:x';
    const record = await readToolEntry(journal, 'r1', key);
    expect(record.status, 'the unknown outcome is on the call\'s record').toBe('failed');
    expect(await declareInDoubtNotDone(journal, { runId: 'r1', key, status: 'failed', attempts: 1, record }, { by: 'operator' })).toBe(true);
    expect(await dtApproved.execute!({}, { toolCallId: 'x' })).toBe('ok');
    expect(calls).toBe(2);
  });
});

describe('durableTool — processToolResult (audit: tool-output prompt-injection defense)', () => {
  it('processToolResult produces the transformed output; the TRANSFORMED form is written to the journal; the hook does NOT run again on replay', async () => {
    const journal = new InMemoryJournal();
    let calls = 0;
    const marker: Processor = {
      name: 'marker',
      processToolResult: (res) => {
        calls++;
        return { output: `[marked] ${res.output}` };
      },
    };
    const ctx: any = { journal, runId: 'r1', toolResultProcessors: [marker] };
    const dt = durableTool({ execute: async () => 'raw' }, ctx);

    const o1 = await dt.execute!({}, { toolCallId: 'call-1' });
    expect(o1).toBe('[marked] raw');
    expect(calls).toBe(1);

    const rec: any = await readToolEntry(journal, 'r1', 'r1:tool:call-1');
    expect(rec.status).toBe('succeeded');
    expect(rec.output).toBe('[marked] raw'); // the TRANSFORMED form was written to the journal (not the raw 'raw')

    // Replay: same toolCallId → a succeeded record exists → execute AND processToolResult do NOT run again.
    const o2 = await dt.execute!({}, { toolCallId: 'call-1' });
    expect(o2).toBe('[marked] raw');
    expect(calls).toBe(1); // the counter didn't increase — the hook didn't run a second time
  });

  it('without toolResultProcessors, behavior is identical to before (no hook)', async () => {
    const journal = new InMemoryJournal();
    const dt = durableTool({ execute: async () => 'raw' }, { journal, runId: 'r2' });
    const out = await dt.execute!({}, { toolCallId: 'call-1' });
    expect(out).toBe('raw');
  });

  it('output does NOT change when a processor without processToolResult is in the chain', async () => {
    const journal = new InMemoryJournal();
    const noop: Processor = { name: 'noop' }; // no processToolResult
    const dt = durableTool({ execute: async () => 'raw' }, { journal, runId: 'r3', toolResultProcessors: [noop] } as any);
    const out = await dt.execute!({}, { toolCallId: 'call-1' });
    expect(out).toBe('raw');
  });
});
