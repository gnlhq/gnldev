// K-7b ruling B18: B12 changes ONLY the MCP door's same-key-different-arguments line. The replay divergence line a
// durable tool prints when the same call id comes back with other arguments inside a run (a determinism signal,
// `DivergenceError` under replay 'strict') stays exactly as it is, and is not turned into the K-7b warning.
// Green on the base (2cf7b992) and must stay green.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { InMemoryJournal } from '../src/journal.js';
import { durableTool } from '../src/durable-tool.js';
import { captureWarnings, type Captured } from './k7b2/warnings.js';

let w: Captured;
beforeEach(() => { w = captureWarnings(); });
afterEach(() => { w.restore(); });

describe('K-7b B18: a durable tool replayed with other arguments keeps its divergence line', () => {
  it("the same toolCallId with other arguments: the recorded result, today's divergence line once per replay, no K-7b warning", async () => {
    const journal = new InMemoryJournal();
    let runs = 0;
    const t = durableTool({ description: 'c', execute: async (a: { n: number }) => { runs++; return { n: a.n }; } } as never, { journal, runId: 'k7b2-tool-run' } as never, 'charge') as any;
    expect(await t.execute({ n: 1 }, { toolCallId: 'c-1' })).toEqual({ n: 1 });
    const again = await t.execute({ n: 2 }, { toolCallId: 'c-1' });
    expect(again).toEqual({ n: 1 });
    expect(runs).toBe(1);
    expect(w.warned.filter((m) => /divergence — 'charge' \(k7b2-tool-run:tool:c-1\) produced different args on replay/.test(m)).length, `B18: the line stays (seen: ${JSON.stringify(w.all)})`).toBe(1);
    expect(w.warned.filter((m) => /idempoten|exactly.once|new (run ?id|key|idempotency)/i.test(m)), 'B18: no K-7b wording on this signal').toEqual([]);
  });
});
