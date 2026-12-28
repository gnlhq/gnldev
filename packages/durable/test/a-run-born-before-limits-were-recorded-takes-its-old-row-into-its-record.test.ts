// K2-13 (decision K-2, round 3): a LEGACY run — born by an engine before K-2, whose owner record (`<runId>:input`)
// carries no protections and whose limits live only in the `<runId>:cfg:limits` row the old engine wrote.
//   - When the old row IS present, the first touch copies it into the run's record, so the row stops mattering
//     for the rest of the run's life (deleting it afterwards changes nothing).
//   - When the old row is missing, the run is NOT refused: the old engine wrote no row for a run born without
//     limits, so absence cannot be told apart from "born without limits". It reads as "no limits" — a documented
//     limit for runs born before the upgrade (README / K2-1 wording), pinned here so it is not changed by accident.
//
// Measured on e174197b (k2-dogrulama-1.md O1, runs born by the real K-1 tip and by main): with the row present the
// resume held the limit (2 side effects) but `record.limits` stayed absent, so the row stayed the only truth for the
// run's whole life; with the row deleted the run made 8 side effects.
//
// The legacy state is made the way the old engine left it, measured: a run born and parked by the old engine has an
// owner record WITHOUT `limits`/`toolPolicy`/`exclusiveModelStep`/`replayDisclosure`/`maxSteps` and a `cfg:limits`
// row (legacy.out: `record.limits=undefined cfg={"maxToolCalls":3}`). Here a run is born by this engine and those
// fields are taken out of its owner record — the same bytes the old engine wrote for them: none.
// Real stores: a SQLite file and a Postgres database (GNL_PG_URL).
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { tool } from 'ai';
import { createGnl, gnlTool, resumeRun, toJournal } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { createDatabaseSync, dropDatabaseSync } from '../../../test/support/pg-admin.js';

const PG = process.env.GNL_PG_URL;
const dbs: string[] = [];
afterAll(() => { dbs.forEach(dropDatabaseSync); });
const STORES: Array<[string, boolean, () => any]> = [
  ['sqlite', true, () => new SqliteStorage(join(mkdtempSync(join(tmpdir(), 'k2-legacy-')), 'runs.db'))],
  ['postgres', !!PG, () => { const n = `k2leg_${process.pid}_${Date.now().toString(36)}_${dbs.length}`; dbs.push(n); return new PostgresStorage({ connectionString: createDatabaseSync(n) }); }],
];

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
/** A model that asks for a distinct side effect at every step, for ever. */
const model: any = {
  specificationVersion: 'v4', provider: 'mock', modelId: 'm', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => {
    const done = (prompt ?? []).filter((m: any) => m?.role === 'tool').length;
    return { content: [{ type: 'tool-call', toolCallId: `k${done}`, toolName: 'charge', input: JSON.stringify({ item: `i${done}` }) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] };
  },
};
/** `asks`: the items whose charge waits for a person — the points where the run parks between two touches. */
function setup(storage: any, asks: string[]) {
  const seen = { charged: 0 };
  const charge = gnlTool(tool({ description: 'charge', inputSchema: z.object({ item: z.string() }), execute: async ({ item }: { item: string }) => { seen.charged++; return { item }; } }),
    { sideEffect: true, confirm: (a: { item: string }) => asks.includes(a.item), recover: async () => ({ done: false as const }) } as any);
  const journal = toJournal(storage.runs);
  const gnl = createGnl({ storage, agents: { a: { model, tools: { charge }, maxSteps: 8 } } } as never);
  const resume = (runId: string, toolCallId: string) => resumeRun(runId, { journal, model, tools: { charge } as any, approvals: { [toolCallId]: true }, resourceId: 'u1' } as any).then((r: any) => r, (e: any) => ({ threw: e }));
  return { seen, journal, gnl, resume };
}
// PL135 (B3, kararlar-ek.md "3 Dec 2026 — CODE: B3", NOT SETTLED item 3, accepted): the 0.18 upgrade carries a run born
// before limits were recorded onto the limit columns of `run_details`: the old `cfg:limits` row becomes
// `limits_source = 'legacy_row'`, a run with neither record nor row becomes `legacy_absent` (store/upgrade/runs.ts).
// The engine reads no `cfg:limits` row any more, so "the first touch copies the old row into the run's record" is
// ruled a no-op: the limit is in the record from the upgrade on (asserted below on the columns).
const LIMIT_COLUMNS = ['max_cost_usd', 'max_tokens', 'max_concurrency', 'max_steps', 'loop_max_repeats', 'loop_on_repeat', 'tainted_side_effects', 'taint_scope', 'taint_lifetime', 'strict', 'side_effect_duplicates', 'tool_policy', 'exclusive_model_step', 'exclusive_model_step_ttl_ms', 'replay_disclosure'];
/** What the upgrade leaves a run born before limits were recorded with it: only `maxToolCalls` (or nothing), source `legacy_row` (`legacy_absent`). */
async function leaveAsUpgraded(t: ReturnType<typeof setup>, runId: string, limits: { maxToolCalls?: number }) {
  const s = await scopeOf(t.journal, 'k2-13');
  const e = engineOf(s.store);
  if (e.family !== 'sql') throw new Error('this file runs on the SQL stores');
  const d = (e as SqlEngine).dialect;
  const source = limits.maxToolCalls === undefined ? 'legacy_absent' : 'legacy_row';
  await (e as SqlEngine).query(`UPDATE ${d.table('run_details')} SET limits_source = $1, max_tool_calls = $2, ${LIMIT_COLUMNS.map((c) => `${d.id(c)} = NULL`).join(', ')} WHERE org_id = $3 AND run_id = $4`, [source, limits.maxToolCalls ?? null, s.at.orgId, runId]);
  return s;
}
/** Born by this engine, then left in the state the upgrade leaves a run born before limits were recorded: limits only from the old row. */
async function bornLegacy(t: ReturnType<typeof setup>, runId: string, limits: Record<string, unknown>) {
  const born: any = await t.gnl.run('a', { runId, prompt: 'go', limits, resourceId: 'u1' } as any);
  expect(born.interrupts?.length, 'the run waits for a person').toBe(1);
  const s = await leaveAsUpgraded(t, runId, limits);
  const rec: any = await s.store.admission.runOwnerOf({ ...s.at, runId }).then((o: any) => (o.state === 'owned' ? o.record : undefined));
  expect(rec, 'the owner record says only what the old row said: no step bound, no policy').not.toHaveProperty('maxSteps');
  return born.interrupts[0].toolCallId as string;
}
const recordedLimits = async (t: ReturnType<typeof setup>, runId: string) => {
  const s = await scopeOf(t.journal, 'k2-13');
  return s.store.admission.readRunLimits({ ...s.at, runId });
};

describe.each(STORES)('a run born before limits were recorded with it (%s)', (_kind, on, mk) => {
  const gate = it.skipIf(!on);

  gate('its old frozen-limits row is present: the resume holds that limit (green today: the old row is read)', { timeout: 60_000 }, async () => {
    const storage = mk();
    try {
      const t = setup(storage, ['i0']);
      const first = await bornLegacy(t, 'lg1', { maxToolCalls: 3 });
      await t.resume('lg1', first);
      expect(t.seen.charged, 'side effects: the old row\'s maxToolCalls: 3 held').toBeLessThanOrEqual(3);
    } finally { await storage.close?.(); }
  });

  gate('its old frozen-limits row is present: the first touch copies it into the run\'s record', { timeout: 60_000 }, async () => {
    const storage = mk();
    try {
      const t = setup(storage, ['i0']);
      const first = await bornLegacy(t, 'lg1b', { maxToolCalls: 3 });
      await t.resume('lg1b', first);
      expect(await recordedLimits(t, 'lg1b'), 'the run\'s record now carries the limits the old row had').toMatchObject({ maxToolCalls: 3, limitsSource: 'legacy_row' });
    } finally { await storage.close?.(); }
  });

  gate('after that first touch the old row stops mattering: it is deleted, the next resume still holds the limit', { timeout: 60_000 }, async () => {
    const storage = mk();
    try {
      // Two charges wait for a person (i0, i2), so the run is touched twice: i0 → i1 → parks at i2; then i2 → i3 → limit.
      const t = setup(storage, ['i0', 'i2']);
      const first = await bornLegacy(t, 'lg2', { maxToolCalls: 4 });
      const r1: any = await t.resume('lg2', first);
      expect(r1?.interrupts?.length, `the first touch parks at the second question (${r1?.threw ? `threw ${r1.threw.name}` : `${t.seen.charged} side effects`})`).toBe(1);
      // There is no old row to delete: the engine reads none (see the ruling above); the limit is in the columns.
      expect(await recordedLimits(t, 'lg2'), 'the limit is in the run\'s record after the first touch').toMatchObject({ maxToolCalls: 4 });
      await t.resume('lg2', r1.interrupts[0].toolCallId);
      expect(t.seen.charged, 'side effects over both touches: the limit taken into the record at the first touch, maxToolCalls: 4').toBeLessThanOrEqual(4);
    } finally { await storage.close?.(); }
  });

  gate('documented limit (green, must stay so): its old row is missing — the run reads as born without limits and is NOT refused', { timeout: 60_000 }, async () => {
    const storage = mk();
    try {
      const t = setup(storage, ['i0']);
      const first = await bornLegacy(t, 'lg3', { maxToolCalls: 3 });
      // The old row missing = the upgrade found neither record nor row: `legacy_absent` (limit columns empty).
      await leaveAsUpgraded(t, 'lg3', {});
      const r: any = await t.resume('lg3', first);
      // Not refused (absence of the old row is ambiguous for a run born before the upgrade), and no `maxToolCalls` holds it: its
      // model asks for ever, so what ends it is the default step bound, the only one a run with no record of any has.
      expect(r?.threw).toMatchObject({ name: 'RunLimitExceededError', detail: { kind: 'maxSteps', value: 12, limit: 12 } });
      expect(t.seen.charged, 'it continued, past the lost maxToolCalls: 3').toBe(12);
    } finally { await storage.close?.(); }
  });
});
