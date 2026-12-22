// K-7b ruling B90 (fifth verification, finding 5): an approval turn is a healthy path — with no content and with the
// same content again, the answer turn makes NO MORE store reads (and writes) than the base (2cf7b992). Counted (Journal
// calls, in-memory and SQLite), not timed. The `approvalScope: 'attempt'` cells were removed by ruling S-1 (the option
// is gone, K-1); the 'call' cells stay and run with no `approvalScope`, since 'call' was the 0.18 default and the option
// is now refused by name.
// Base MEASURED in `.impl/t-k7b14-base.log` (impl-018/t-k7b); the verifier measured tip 2c01bf72 at +2 reads ('attempt').
import { describe, it, expect, afterEach } from 'vitest';
import { z } from 'zod';
import { InMemoryStorage, toJournal } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { runDurable } from '../src/run.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { countJournal } from './k7b2/cost.js';

const ends: Array<() => unknown> = [];
afterEach(async () => { for (const e of ends.splice(0).reverse()) await e(); });
const STORES: Array<[string, () => any]> = [
  ['in-memory', () => toJournal(new InMemoryStorage().runs)],
  ['sqlite', () => { const s = new SqliteStorage(':memory:'); ends.push(() => s.close()); return toJournal(s.runs); }],
];
// MEASURED on the base: reads 44 in every case; writes 19 ('call') / 21 ('attempt'). Tip 2c01bf72: see the report.
// PL135 (review finding 5): the count is now Journal calls + the store's statements (k7b2/cost.ts countJournal,
// test/store-statements.ts; the store's BEGIN/COMMIT folded into writes): the run lock and the run's details moved onto
// the store. The base's 44 / 19 were Journal calls only (no store existed), not this unit, so the base is MEASURED on HEAD
// e52991c1 (+ the PL135 working-tree edits), 2026-12-04, two runs identical, every case: reads 46 = Journal 39 + store 7;
// writes 20 = Journal 15 + store 3 + 2 (BEGIN/COMMIT).
// RESTATED IN STORE UNITS (db16/b18): the Journal carries nothing of the run now; the turn is the store's statements. MEASURED on this
// branch, every case: reads 64, writes 59 (store 39 + 20 BEGIN/COMMIT).
const BASE: Record<string, { reads: number; writes: number }> = {
  "in-memory call no content": {"reads": 64, "writes": 59},
  "in-memory call the same content": {"reads": 64, "writes": 59},
  "sqlite call no content": {"reads": 64, "writes": 59},
  "sqlite call the same content": {"reads": 64, "writes": 59},
};

describe.each(STORES)('K-7b B90: an approval turn costs no store read more than the base — %s', (store, make) => {
  for (const scope of ['call'] as const) for (const body of ['no content', 'the same content'] as const) {
    it(`approvalScope '${scope}', answer turn with ${body}`, async () => {
      const { journal, count } = await countJournal(make());
      const origWarn = console.warn; console.warn = () => {};
      try {
        const model = () => createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('book', 'call_0', { slot: 9 }) : finalTextResult('Booked.')));
        const tools = { book: { description: 'b', inputSchema: z.object({ slot: z.number() }), confirm: true as const, sideEffect: true, recover: async () => ({ done: false as const }), execute: async () => ({ ok: 1 }) } };
        const msgs = [{ role: 'user', content: 'K7B14 book' }];
        const r1: any = await runDurable({ journal, model: model(), tools, runId: 'k7b14-sp', messages: msgs } as never);
        const q = r1.interrupts[0].toolCallId;
        count.reset();
        const r2: any = await runDurable({ journal, model: model(), tools, runId: 'k7b14-sp', ...(body === 'the same content' ? { messages: msgs } : {}), approvals: { [q]: true } } as never);
        const got = { reads: count.reads, writes: count.writes };
        console.warn = origWarn;
        process.stdout.write(`K7B14-SPEND ${JSON.stringify({ store, scope, body, text: r2.text, ...got, journal: count.journal, storeStatements: { reads: count.store!.reads, writes: count.store!.writes, tx: count.store!.tx }, byMethod: count.byMethod })}\n`);
        expect(r2.text, 'UNCHANGED: the booking goes through').toBe('Booked.');
        const base = BASE[`${store} ${scope} ${body}`];
        expect(base, 'a base measurement exists for this case').toBeDefined();
        if (!base) return;
        expect(got.reads, `B90: no read more than the base (${base.reads}); by method ${JSON.stringify(count.byMethod)}`).toBeLessThanOrEqual(base.reads);
        expect(got.writes, `B64/B90: no write more than the base (${base.writes})`).toBeLessThanOrEqual(base.writes);
      } finally { console.warn = origWarn; }
    });
  }
});
