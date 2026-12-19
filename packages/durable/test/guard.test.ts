import { describe, it, expect } from 'vitest';
import { InMemoryJournal } from '../src/journal.js';
import { durableTool } from '../src/durable-tool.js';
import { scopeOf } from '../src/store-scope.js';
import { readToolEntry, seedRun } from './store-seed.js';

describe('guard (general policy) — allow/deny', () => {
  it('deny → execute is not called, denial output is returned', async () => {
    const journal = new InMemoryJournal();
    let calls = 0;
    const dt = durableTool(
      { execute: async () => { calls++; return 'ran'; } },
      { journal, runId: 'r1', guard: async () => ({ action: 'deny', reason: 'forbidden' }) },
      'dangerous',
    );

    const out: any = await dt.execute!({}, { toolCallId: 'c1' });

    expect(calls).toBe(0);
    expect(out.__denied).toBe(true);
    expect(out.reason).toBe('forbidden');
  });

  it('allow → runs normally', async () => {
    const journal = new InMemoryJournal();
    let calls = 0;
    const dt = durableTool(
      { execute: async () => { calls++; return 'ran'; } },
      { journal, runId: 'r1', guard: async () => ({ action: 'allow' }) },
      't',
    );

    const out = await dt.execute!({}, { toolCallId: 'c1' });

    expect(calls).toBe(1);
    expect(out).toBe('ran');
  });

  it('toolName is passed to guard; deny decision is journaled → replay produces the same denial', async () => {
    const journal = new InMemoryJournal();
    let guardCalls = 0;
    let seenName = '';
    const guard = async ({ toolName }: any) => {
      guardCalls++;
      seenName = toolName;
      return { action: 'deny' as const, reason: 'x' };
    };
    const dt = durableTool({ execute: async () => 'ran' }, { journal, runId: 'r1', guard }, 'refund');

    const out1: any = await dt.execute!({}, { toolCallId: 'c1' });
    const out2: any = await dt.execute!({}, { toolCallId: 'c1' }); // replay

    expect(seenName).toBe('refund');
    expect(out1.__denied).toBe(true);
    expect(out2.__denied).toBe(true);
    expect(guardCalls).toBe(1); // 2nd call returned from journal, guard did not run again
  });
});

describe('guard — the denial names the tool it refused', () => {
  it('journals toolName on a denied record', async () => {
    // The entry an auditor most needs to identify used to carry the least: the key held the
    // toolCallId, the output held `{__denied, reason}`, and the name appeared nowhere — answering
    // "what was refused" meant correlating against the model step.
    const journal = new InMemoryJournal();
    const dt = durableTool(
      { execute: async () => 'ran' },
      { journal, runId: 'r1', guard: async () => ({ action: 'deny', reason: 'forbidden' }) },
      'dangerous',
    );
    await dt.execute!({}, { toolCallId: 'c1' });

    const rec = await readToolEntry(journal, 'r1', 'r1:tool:c1');
    expect(rec?.status).toBe('denied');
    expect(rec?.toolName).toBe('dangerous');
  });

  it('a denied call settled on the store replays the same denial, whatever name it was settled under — and never re-runs the tool', async () => {
    // Backward compatibility, asserted rather than assumed: replay must serve the SAME output from a denied call row and must
    // NOT re-run the tool. (The field's absence cannot happen on the store: the call row's `tool_name` is a required column, a
    // carried 0.18 record names its tool by its row too; so the case is a row settled under another name than the replaying tool's.)
    const journal = new InMemoryJournal();
    const epoch = await seedRun(journal, 'r-old');
    const s = await scopeOf(journal, 'guard');
    const call = { callId: 'c-r-old-c1', toolCallId: 'c1', toolName: 'an-older-name', callAddress: 'r-old:tool:c1', argsHash: '0000000000000007', sideEffect: false };
    const taken: any = await s.store.toolCalls.takeClaim({ ...s.at, runId: 'r-old', attemptEpoch: epoch, call, claimTtlMs: 60_000, holdId: 'h-old' } as never);
    expect(taken.outcome, 'setup: the claim was taken').toBe('taken');
    await s.store.toolCalls.endCall({ ...s.at, runId: 'r-old', holder: taken.holder, ending: { state: 'denied', result: { __denied: true, reason: 'eski' } } } as never);
    expect((await readToolEntry(journal, 'r-old', 'r-old:tool:c1'))?.status, 'setup: the denial is on the store').toBe('denied');

    let calls = 0;
    const dt = durableTool(
      { execute: async () => { calls++; return 'ran'; } },
      { journal, runId: 'r-old', guard: async () => ({ action: 'allow' }) },
      'dangerous',
    );
    const out: any = await dt.execute!({}, { toolCallId: 'c1' });

    expect(calls).toBe(0);
    expect(out.__denied).toBe(true);
    expect(out.reason).toBe('eski');
  });
});
