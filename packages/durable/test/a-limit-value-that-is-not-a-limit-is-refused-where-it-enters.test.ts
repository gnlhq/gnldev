// K2-12 (decision K-2, round 3): every limit value is validated wherever it enters — createGnl, run()/stream(), the
// embedded runDurable and resumeRun (the REST doors are pinned in @gnldev/server's tests). A number limit must be a
// finite number greater than 0, and `maxToolCalls` / `maxSteps` / `loopDetection.maxRepeats` an integer. An invalid
// value is refused BEFORE anything is written, with a typed `InvalidLimitsError` whose `code` is `invalid_limits`;
// a run that exists already is left exactly as it was (its record, its frozen-limits copy, its side effects).
// `tightenLimits` never produces NaN or null.
//
// Measured on e174197b (k2-dogrulama-1.md Y2): `Math.min(120, "x")` is NaN, a NaN limit never trips, the run
// finishes unbounded and `null` is written into its record — after which every entry of the run is refused as
// unreadable. One string in a request lifted a recorded limit and broke the run for good.
//
// Real stores: a SQLite file and a Postgres database (GNL_PG_URL). The error is matched by its name and code (the
// way every door matches engine errors), so the file does not depend on the class being exported under one path.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { tool } from 'ai';
import { createGnl, gnlTool, resumeRun, runDurable, streamDurable, toJournal, STAFF } from '../src/index.js';
import { runOwnerOf } from '../src/run-identity.js';
import { scopeOf } from '../src/store-scope.js';
import { tightenLimits } from '../src/recorded-protections.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { createDatabaseSync, dropDatabaseSync } from '../../../test/support/pg-admin.js';

const PG = process.env.GNL_PG_URL;
const dbs: string[] = [];
afterAll(() => { dbs.forEach(dropDatabaseSync); });
const STORES: Array<[string, boolean, () => any]> = [
  ['sqlite', true, () => new SqliteStorage(join(mkdtempSync(join(tmpdir(), 'k2-invalid-')), 'runs.db'))],
  ['postgres', !!PG, () => { const n = `k2inv_${process.pid}_${Date.now().toString(36)}_${dbs.length}`; dbs.push(n); return new PostgresStorage({ connectionString: createDatabaseSync(n) }); }],
];

/** Values that are not a limit, each with the reason it is not. NaN and Infinity cannot travel in JSON; in code they can. */
const BAD: Array<[string, Record<string, unknown>]> = [
  ['a string where a number belongs', { maxTokens: 'x' }],
  ['a numeric string', { maxToolCalls: '9' }],
  ['an object where a number belongs', { maxCostUsd: {} }],
  ['NaN', { maxTokens: Number.NaN }],
  ['Infinity', { maxCostUsd: Number.POSITIVE_INFINITY }],
  ['a negative number', { maxTokens: -5 }],
  ['zero', { maxCostUsd: 0 }],
  ['a fraction where a count belongs (maxToolCalls)', { maxToolCalls: 1.5 }],
  ['a fraction where a count belongs (loopDetection.maxRepeats)', { loopDetection: { maxRepeats: 2.5 } }],
  ['zero repeats', { loopDetection: { maxRepeats: 0 } }],
  ['a string for maxConcurrency', { maxConcurrency: 'x' }],
];

const isInvalidLimits = (e: unknown): boolean => (e as { name?: string })?.name === 'InvalidLimitsError' && (e as { code?: string })?.code === 'invalid_limits';
const describeErr = (e: unknown) => (e === undefined ? 'nothing was thrown' : `${(e as Error)?.name}: ${String((e as Error)?.message).slice(0, 160)} (code ${(e as { code?: string })?.code})`);
const errorOf = async (p: () => unknown): Promise<unknown> => { try { await p(); return undefined; } catch (e) { return e; } };

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 5, text: 5, reasoning: undefined } };
function rig(storage: any) {
  const seen = { model: 0, charged: 0 };
  const step = (prompt: any[]) => (prompt ?? []).filter((m: any) => m?.role === 'tool').length;
  const model: any = {
    specificationVersion: 'v4', provider: 'mock', modelId: 'm', supportedUrls: {},
    doGenerate: async ({ prompt }: any) => {
      seen.model++;
      const done = step(prompt);
      return { content: [{ type: 'tool-call', toolCallId: `k${done}`, toolName: 'charge', input: JSON.stringify({ item: `i${done}` }) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] };
    },
    doStream: async ({ prompt }: any) => {
      seen.model++;
      const done = step(prompt);
      return { stream: new ReadableStream({ start(c) {
        c.enqueue({ type: 'stream-start', warnings: [] });
        c.enqueue({ type: 'tool-call', toolCallId: `k${done}`, toolName: 'charge', input: JSON.stringify({ item: `i${done}` }) });
        c.enqueue({ type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage });
        c.close();
      } }) };
    },
  };
  // The first charge waits for a person: a run is born, parked, and continued by a later entry.
  const charge = gnlTool(tool({ description: 'charge', inputSchema: z.object({ item: z.string() }), execute: async ({ item }: { item: string }) => { seen.charged++; return { item }; } }),
    { sideEffect: true, confirm: (a: { item: string }) => a.item === 'i0', recover: async () => ({ done: false as const }) } as any);
  const journal = toJournal(storage.runs);
  const agents = { a: { model, tools: { charge }, maxSteps: 8 } };
  return { seen, model, charge, journal, agents, gnl: createGnl({ storage, agents } as never) };
}
/** Everything the store holds for a run: its owner record and its frozen-limits copy. */
// A run's birth and limits are the store's (B3): the owner record rebuilt from the `runs`/`run_details` columns is what
// `:input` was, and the run's limit columns are what `cfg:limits` was. `null` when the run was never born / has none.
const recordsOf = async (journal: any, runId: string) => {
  const o = await runOwnerOf(journal, runId);
  const s = await scopeOf(journal, 'a-limit-value');
  return { input: (o.state === 'owned' ? o.record : undefined) ?? null, cfgLimits: (await s.store.admission.readRunLimits({ ...s.at, runId })) ?? null };
};

describe('tightenLimits never produces NaN or null', () => {
  // The values that are not a number at all: what made `Math.min` answer NaN (and the record `null`).
  const NOT_A_NUMBER = BAD.filter(([why]) => ['a string where a number belongs', 'a numeric string', 'an object where a number belongs', 'NaN', 'Infinity', 'a string for maxConcurrency'].includes(why));
  for (const [why, bad] of NOT_A_NUMBER) {
    it(`recorded { maxTokens: 120, maxToolCalls: 4, maxCostUsd: 1, loopDetection: { maxRepeats: 3 } } tightened by ${why}: refused with the typed error, or every number limit in the result is still a finite number`, () => {
      const recorded = { maxTokens: 120, maxToolCalls: 4, maxCostUsd: 1, maxConcurrency: 2, loopDetection: { maxRepeats: 3 } };
      let out: unknown; let threw: unknown;
      try { out = tightenLimits(recorded as any, bad as any); } catch (e) { threw = e; }
      if (threw !== undefined) { expect(isInvalidLimits(threw), `tightenLimits refused it — with the typed error? ${describeErr(threw)}`).toBe(true); return; }
      const text = JSON.stringify(out, (_k, v) => (typeof v === 'number' && !Number.isFinite(v) ? `<${v}>` : v));
      for (const k of ['maxTokens', 'maxToolCalls', 'maxCostUsd', 'maxConcurrency'] as const) {
        const v = (out as Record<string, unknown>)[k];
        expect(typeof v === 'number' && Number.isFinite(v), `${k} after tightening (result ${text})`).toBe(true);
      }
    });
  }
});

describe('createGnl refuses a limit value that is not a limit', () => {
  for (const [why, bad] of BAD) {
    it(`createGnl({ limits }) with ${why}: InvalidLimitsError (invalid_limits)`, () => {
      const storage = new SqliteStorage(':memory:');
      const t = rig(storage);
      const e = (() => { try { createGnl({ storage, limits: bad, agents: t.agents } as never); return undefined; } catch (x) { return x; } })();
      expect(isInvalidLimits(e), describeErr(e)).toBe(true);
    });
  }
  for (const maxSteps of [0, -1, 2.5, Number.NaN, 'x'] as unknown[]) {
    it(`an agent's maxSteps of ${String(maxSteps)} (a step bound is a whole number above 0): InvalidLimitsError (invalid_limits)`, () => {
      const storage = new SqliteStorage(':memory:');
      const t = rig(storage);
      const e = (() => { try { createGnl({ storage, agents: { a: { ...t.agents.a, maxSteps } } } as never); return undefined; } catch (x) { return x; } })();
      expect(isInvalidLimits(e), describeErr(e)).toBe(true);
    });
  }
});

describe.each(STORES)('a limit value that is not a limit is refused before anything is written (%s)', (_kind, on, mk) => {
  const gate = it.skipIf(!on);

  gate('gnl.run, gnl.stream, runDurable, streamDurable: a NEW run with an invalid limit is refused and never born', { timeout: 60_000 }, async () => {
    const storage = mk();
    try {
      const t = rig(storage);
      let i = 0;
      for (const [why, bad] of BAD) {
        const entries: Array<[string, (runId: string) => Promise<unknown>]> = [
          ['gnl.run', (runId) => t.gnl.run('a', { runId, prompt: 'go', limits: bad, resourceId: 'u1' } as any)],
          ['gnl.stream', async (runId) => { const r: any = await t.gnl.stream('a', { runId, prompt: 'go', limits: bad, resourceId: 'u1' } as any); await r.consumeStream?.(); await r.text; }],
          ['runDurable', (runId) => runDurable({ runId, journal: t.journal, model: t.model, tools: { charge: t.charge }, prompt: 'go', limits: bad, caller: STAFF } as any)],
          ['streamDurable', async (runId) => { const r: any = await streamDurable({ runId, journal: t.journal, model: t.model, tools: { charge: t.charge }, prompt: 'go', limits: bad, caller: STAFF } as any); await r.consumeStream?.(); await r.text; }],
        ];
        for (const [entry, go] of entries) {
          const runId = `nv${i++}`;
          const e = await errorOf(() => go(runId));
          // One assertion, so a red run shows both halves: the refusal, and what the call left in the store.
          expect({ refusedAsInvalidLimits: isInvalidLimits(e), left: await recordsOf(t.journal, runId) }, `${entry} with ${why} ${JSON.stringify(bad)}: ${describeErr(e)}`)
            .toEqual({ refusedAsInvalidLimits: true, left: { input: null, cfgLimits: null } });
        }
      }
      expect(t.seen.model, 'no model step was taken').toBe(0);
      expect(t.seen.charged, 'no side effect happened').toBe(0);
    } finally { await storage.close?.(); }
  });

  gate('resumeRun and an approval through gnl.run: an invalid limit on an EXISTING run is refused, its record is unchanged, and the run still works afterwards', { timeout: 60_000 }, async () => {
    const storage = mk();
    try {
      const t = rig(storage);
      const born: any = await t.gnl.run('a', { runId: 'ex1', prompt: 'go', limits: { maxTokens: 120, maxToolCalls: 3 }, resourceId: 'u1' } as any);
      expect(born.interrupts?.length, 'the run waits for its first charge to be approved').toBe(1);
      const approvals = { [born.interrupts[0].toolCallId]: true };
      const before = await recordsOf(t.journal, 'ex1');
      expect(before.input?.limits, 'the run was born with its limits recorded').toEqual({ maxTokens: 120, maxToolCalls: 3 });
      for (const [why, bad] of BAD) {
        const viaResume = await errorOf(() => resumeRun('ex1', { journal: t.journal, model: t.model, tools: { charge: t.charge }, limits: bad, approvals, resourceId: 'u1' } as any));
        expect(isInvalidLimits(viaResume), `resumeRun with ${why} ${JSON.stringify(bad)}: ${describeErr(viaResume)}`).toBe(true);
        const viaRegistry = await errorOf(() => t.gnl.run('a', { runId: 'ex1', limits: bad, approvals, resourceId: 'u1' } as any));
        expect(isInvalidLimits(viaRegistry), `gnl.run approval with ${why} ${JSON.stringify(bad)}: ${describeErr(viaRegistry)}`).toBe(true);
        expect(await recordsOf(t.journal, 'ex1'), `after the refused ${why}: the run's record is exactly as it was`).toEqual(before);
        expect(t.seen.charged, `after the refused ${why}: no side effect`).toBe(0);
      }
      // The run was not broken by the refused requests: the approval alone continues it under its recorded limits.
      await t.gnl.run('a', { runId: 'ex1', approvals, resourceId: 'u1' } as any).catch(() => undefined);
      expect(t.seen.charged, 'the approved run continued').toBeGreaterThan(0);
      expect(t.seen.charged, 'and stayed under its recorded maxToolCalls: 3').toBeLessThanOrEqual(3);
    } finally { await storage.close?.(); }
  });
});
