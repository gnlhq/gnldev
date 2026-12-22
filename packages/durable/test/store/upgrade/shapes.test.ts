// THE UPGRADE'S RECORD SHAPES (plan A15; the owner's test policy: one test per record SHAPE): a 0.18 store written
// through the published 0.18 SqliteStorage and journal, upgraded by the new module, then read back through the new store's
// reads and compared with 0.18's answers on the same records (0.18's `getRunCost`, `runOwnerOf`, `getCounters`,
// read on the 0.18 store before the upgrade). Then a kill at every statement of each data step resumes to the same
// rows. SQLite; the other engines run these on the servers (plan §2.2).
import { describe, expect, it } from 'vitest';
import { legacy018 } from '../../legacy-018.js';
import { stampFormat } from '../../../src/format.js';
import { readsOps } from '../../../src/store/reads/ops.js';
import { sqlReads } from '../../../src/store/reads/sql.js';
import { engineOf, type Store } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import { counterTarget } from '../../../src/store/upgrade/counters.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { faultSeams, InjectedFault } from '../faults.js';
import { orgView } from '../../../src/store/views.js';
import { checksumOf, cloneFile, DatabaseSync, legacyRunOwnerOf, openNew, sqliteOptions, write018 } from './fixture.js';

const usage = (i: number, o: number) => ({ usage: { inputTokens: i, outputTokens: o, totalTokens: i + o }, response: { modelId: 'gpt-4o-mini' } });
const LIMITS = 'proc:__gnl_limits_counters';

/** The 0.18 world: every record shape the steps of this package move, written through today's journal. */
const world = () => write018(async (j, st) => {
  // Working memory: today's key, a 0.6 key moved and one kept (U-4).
  await st.memory.setWorkingMemory('resource:yan', { y: 1 });
  await st.memory.setWorkingMemory('res:zed', { z: 1 });
  await st.memory.setWorkingMemory('res:yan', { y: 0 });
  // U-1: a run WITH a limits counters record (seen past step 0; its totals win, plus the full steps from 1 on).
  await j.put('r-lim:input', stampFormat({ prompt: 'p1', resourceId: 'alice', agent: 'helper', threadId: 't1', at: 1_000 }));
  await j.put('r-lim:model:0', usage(100, 50));
  await j.put('r-lim:model:1', usage(10, 5));
  await j.put('r-lim:tool:c1', { status: 'succeeded', output: 1 });
  await j.incrBy(`r-lim:${LIMITS}`, { modelStepsSeen: 1, totalTokens: 1_000, costUsd: 0.25, succeededToolCalls: 1 });
  // U-1 and U-2: a run WITHOUT one, its last step a partial copy with no usage (not charged: today never charged it).
  await j.put('r-nolim:input', stampFormat({ prompt: 'p2', ownerKind: 'staff' }));
  await j.put('r-nolim:model:0', usage(7, 3));
  await j.put('r-nolim:model:1', { partial: true, parts: [{ type: 'text-delta', delta: 'abc' }] });
  // U-2: a run broken mid-stream whose counter walked past the partial step (charged), and a partial with its own usage.
  await j.put('r-part:input', stampFormat({ prompt: 'p3', resourceId: 'bob' }));
  await j.put('r-part:model:0', usage(1, 1));
  await j.put('r-part:model:1', { partial: true, parts: [] });
  await j.incrBy(`r-part:${LIMITS}`, { modelStepsSeen: 2, totalTokens: 40, costUsd: 0 });
  await j.put('r-own:input', stampFormat({ prompt: 'p4' }));
  await j.put('r-own:model:0', { ...usage(4, 4), partial: true });
  // U-3: an UNSTAMPED `:input` record (a caller's `appendLog`-shaped record), and a run with records and no record.
  await j.put('r-unst:input', { id: 'x', payload: { a: 1 }, at: 2_000, resourceId: 'mallory', prompt: 'not hers' });
  await j.put('r-unst:model:0', usage(2, 2));
  await j.put('r-bare:model:0', usage(3, 3));
  // An organization's run (today's `org:<o>:` prefix).
  await j.put('org:acme:r-org:input', stampFormat({ prompt: 'p5', resourceId: 'carol', orgId: 'acme' }));
  await j.put('org:acme:r-org:model:0', usage(5, 5));
  // THE COUNTERS' COPY: a root and an organization's developer counter, a field named `gpt-4.1`, a person's and an
  // organization's `suggstats` rows, and an engine family's row (`__usage__`) that is not copied here.
  await j.incrBy('dev', { hits: 3, 'gpt-4.1': 2.5 });
  await j.incrBy('org:acme:dev', { hits: 4 });
  await j.incrBy('suggstats:lesson:res:alice:l1', { injected: 2 });
  await j.incrBy('org:acme:suggstats:lesson:org:l2', { injected: 1 });
  await j.incrBy('__usage__', { tokens: 9 });
  // A package's debt note (`markUpgradeDue`).
  await j.putIfAbsent('__upgrade_due__:queue/lanes', { by: '@gnldev/queue', register: 'registerUpgradeSteps(storage, [queueUpgrade])', dataVersion: 1, packageVersion: 2 });
});

/** Today's answers on the 0.18 store, before the upgrade. */
async function todayOf(path: string) {
  const old = await legacy018();
  const st = new old.SqliteStorage(path);
  try {
    const j = old.toJournal(st.runs);
    const getRunCost = old.durable.getRunCost as (j: never, id: string) => Promise<{ toolCalls: number; totalTokens: number; costUsd: number; inputTokens: number; outputTokens: number }>;
    // (The owner is 0.18's reading of the 0.18 journal: the engine's own now reads the store's rows, fixture.ts.)
    const out: Record<string, { cost: Awaited<ReturnType<typeof getRunCost>>; owner: Awaited<ReturnType<typeof legacyRunOwnerOf>> }> = {};
    for (const id of ['r-lim', 'r-nolim', 'r-part', 'r-own', 'r-unst', 'r-bare', 'org:acme:r-org']) out[id] = { cost: await getRunCost(j as never, id), owner: await legacyRunOwnerOf(j as never, id) };
    return { runs: out, dev: await j.getCounters('dev'), orgDev: await j.getCounters('org:acme:dev') };
  } finally { await st.close(); }
}

const readsOf = (s: Store) => readsOps(() => s, sqlReads(engineOf(s) as SqlEngine, s.keys));
function runRow(path: string, orgId: string, runId: string): Record<string, unknown> {
  const db = new DatabaseSync(path);
  try { return db.prepare(`SELECT * FROM gnl_runs WHERE org_id = ? AND run_id = ?`).get(orgId, runId) as never; } finally { db.close(); }
}

describe('the upgrade from 0.18: the run\'s records (SQLite)', () => {
  it('U-1 THE RUN\'S COUNTERS: sums by today\'s reading; the limits record\'s totals win plus the full steps past it; counted_* set for an ended run', async () => {
    const path = await world();
    const today = await todayOf(path);
    await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    const metrics = new Map((await readsOf(s).listMetricsRuns({ orgId: '' })).map((m) => [m.runId, m]));
    // Without a limits record: every number is today's getRunCost.
    for (const id of ['r-nolim', 'r-unst', 'r-bare']) {
      const m = metrics.get(id)!;
      const c = today.runs[id]!.cost;
      expect({ steps: m.modelSteps, tools: m.toolCalls, total: m.totalTokens }).toEqual({ steps: id === 'r-nolim' ? 2 : 1, tools: c.toolCalls, total: c.totalTokens });
      expect(Number(m.costUsd)).toBeCloseTo(c.costUsd, 9);
      const row = runRow(path, '', id);
      expect({ i: row.input_tokens, o: row.output_tokens }).toEqual({ i: c.inputTokens, o: c.outputTokens });
    }
    // With one: input and output are the sums; the total and the cost are the record's plus model:1 (at or past modelStepsSeen = 1).
    const lim = runRow(path, '', 'r-lim');
    const c = today.runs['r-lim']!.cost;
    expect({ i: lim.input_tokens, o: lim.output_tokens, total: lim.total_tokens, steps: lim.model_steps, tools: lim.tool_calls, ok: lim.succeeded_tool_calls })
      .toEqual({ i: c.inputTokens, o: c.outputTokens, total: 1_000 + 15, steps: 2, tools: 1, ok: 1 });
    expect(Number(metrics.get('r-lim')!.costUsd)).toBeCloseTo(0.25 + (c.byModel['gpt-4o-mini']!.costUsd * 15) / (c.byModel['gpt-4o-mini']!.tokens), 9);
    // r-part: the counter walked past both steps: its totals alone (the partial step adds nothing).
    expect(runRow(path, '', 'r-part')).toMatchObject({ total_tokens: 40, model_steps: 2 });
    // An ended run (today `completed`): counted_* hold its counters, so its next ending adds only later spend.
    expect(lim).toMatchObject({ counted_once: 1, counted_total_tokens: lim.total_tokens, counted_input_tokens: lim.input_tokens, counted_model_steps: 2, counted_tool_calls: 1, counted_cost_usd: lim.cost_usd });
    // The organization's run is the organization's.
    expect(runRow(path, 'acme', 'r-org')).toMatchObject({ owner_kind: 'user', subject_id: 'carol', model_steps: 1, total_tokens: today.runs['org:acme:r-org']!.cost.totalTokens });
  });

  it('U-2 THE PARTIAL MARKS: partial as the record says; estimate_charged where the counter walked past or the record carries its usage', async () => {
    const path = await world();
    await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    const step = (runId: string, n: number) => s.steps.readModelStep({ orgId: '', runId, step: n });
    expect(await step('r-nolim', 0)).toMatchObject({ state: 'succeeded', partial: false, estimateCharged: false, ord: 1 });
    expect(await step('r-nolim', 1)).toMatchObject({ partial: true, estimateCharged: false, ord: 2 });
    expect(await step('r-part', 1)).toMatchObject({ partial: true, estimateCharged: true });
    expect(await step('r-own', 0)).toMatchObject({ partial: true, estimateCharged: true });
    // `ord` is today's stored order across the run's model and tool records; `next_ord` their count.
    expect(await step('r-lim', 1)).toMatchObject({ ord: 2 });
    expect(runRow(path, '', 'r-lim')).toMatchObject({ next_ord: 3 });
    // The record moved is the one today's read returns (format-upgraded, without the stamp).
    expect((await step('r-lim', 0))!.record).toMatchObject({ usage: { inputTokens: { total: 100 } } });
  });

  it('U-3 THE UNSTAMPED INPUT RECORD: runOwnerOf gives today\'s owner, kind and recorded for a stamped, an unstamped and a record-less run', async () => {
    const path = await world();
    const today = await todayOf(path);
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    for (const [orgId, runId, id] of [['', 'r-lim', 'r-lim'], ['', 'r-unst', 'r-unst'], ['', 'r-bare', 'r-bare'], ['acme', 'r-org', 'org:acme:r-org']] as const) {
      const now = await s.admission.runOwnerOf({ orgId, runId });
      const was = today.runs[id]!.owner;
      expect(now.state).toBe('owned');
      if (now.state !== 'owned' || was.state !== 'owned') throw new Error('unreachable');
      expect({ kind: now.owner.kind, id: (now.owner as { id?: string }).id, recorded: now.recorded }).toEqual({ kind: was.owner.kind, id: (was.owner as { id?: string }).id, recorded: was.recorded });
    }
    // The unstamped record's request is in its run_details row; its owner is staff, never the user it names.
    const unst = await s.admission.runOwnerOf({ orgId: '', runId: 'r-unst' });
    expect(unst).toMatchObject({ state: 'owned', owner: { kind: 'staff' }, recorded: false, record: { prompt: 'not hers', at: 2_000 } });
    // The stated residual (PL111c) is listed in the report.
    const runs = report.steps.find((x) => x.step === 'legacy-runs')!.detail as { unstampedInputs: string[]; recordless: string[]; deferred: Record<string, number> };
    expect(runs.unstampedInputs).toEqual(['r-unst']);
    expect(runs.recordless).toEqual(['r-bare']);
    expect(runs.deferred).toEqual({});
  });

  it('THE COUNTERS\' COPY: getCounters answers today\'s values; suggstats carries the person; an engine family is left to its own conversion', async () => {
    const path = await world();
    const today = await todayOf(path);
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    expect(await s.system.getCounters({ key: 'dev' })).toEqual(today.dev);
    expect(await s.system.getCounters({ via: orgView(s, 'acme'), key: 'dev' })).toEqual(today.orgDev);
    const db = new DatabaseSync(path);
    try {
      expect(db.prepare(`SELECT org_id, counter_key, field, subject_id, value FROM gnl_counters WHERE namespace = 'suggstats' ORDER BY org_id`).all()).toEqual([
        { org_id: '', counter_key: 'lesson:res:alice:l1', field: 'injected', subject_id: 'alice', value: 2 },
        { org_id: 'acme', counter_key: 'lesson:org:l2', field: 'injected', subject_id: null, value: 1 },
      ]);
    } finally { db.close(); }
    expect((report.steps.find((x) => x.step === 'legacy-counters')!.detail as { byFamily: Record<string, number> }).byFamily).toEqual({ usage: 1, limits: 7 });
    expect(counterTarget('r1:wf:s1:attempts', 'n', 1)).toEqual({ family: 'workflow attempts' });
  });

  it('THE DEBT NOTES: today\'s __upgrade_due__ notes become blocked steps', async () => {
    const path = await world();
    await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    expect((await s.schema.readSteps()).find((x) => x.step === 'queue/lanes')).toMatchObject({
      state: 'blocked', blockedBy: '@gnldev/queue', register: 'registerUpgradeSteps(storage, [queueUpgrade])', dataVersion: '1', packageVersion: '2',
    });
  });

  it('U-4 THE 0.6 WORKING-MEMORY KEYS: today\'s values read back; 0.6 keys moved as migrateWorkingMemoryKeys moves them; what it leaves is carried, labelled and listed', async () => {
    const path = await write018(async (_j, st) => {
      const m = st.memory;
      await m.upsertThread({ id: 't-new', resourceId: 'alice', createdAt: 1, updatedAt: 1 } as never);
      await m.upsertThread({ id: 't-both', resourceId: 'alice', createdAt: 1, updatedAt: 1 } as never);
      await m.setWorkingMemory('resource:alice', { now: 'alice' });
      await m.setWorkingMemory('res:alice', { old: 'alice' }); // kept: today's key has a record
      await m.setWorkingMemory('res:bob', { old: 'bob' }); // moved
      await m.setWorkingMemory('t-new', { old: 'thread' }); // a bare thread id: moved
      await m.setWorkingMemory('thread:t-both', { now: 't-both' });
      await m.setWorkingMemory('t-both', { old: 't-both' }); // kept
      await m.setWorkingMemory('no-such-thread', { stray: true }); // not recognised: kept
      await m.setWorkingMemory('org:acme:resource:carol', { now: 'carol' });
      await m.setWorkingMemory('org:acme:res:dan', { old: 'dan' }); // moved, in the organization
    });
    // Today's answers before the upgrade.
    const st = new (await legacy018()).SqliteStorage(path);
    const today = { alice: await st.memory.getWorkingMemory('resource:alice'), tBoth: await st.memory.getWorkingMemory('thread:t-both') };
    await st.close();
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    const wm = (key: string, via?: object) => s.memory.getWorkingMemory({ key, ...(via ? { via } : { orgId: '' }) });
    expect(await wm('resource:alice')).toEqual(today.alice);
    expect(await wm('thread:t-both')).toEqual(today.tBoth);
    expect(await wm('resource:bob')).toEqual({ old: 'bob' });
    expect(await wm('thread:t-new')).toEqual({ old: 'thread' });
    expect(await wm('resource:carol', orgView(s, 'acme'))).toEqual({ now: 'carol' });
    expect(await wm('resource:dan', orgView(s, 'acme'))).toEqual({ old: 'dan' });
    const detail = report.steps.find((x) => x.step === 'legacy-working-memory')!.detail as { moved: string[]; legacy: string[] };
    expect(detail.moved.sort()).toEqual(['org:acme:res:dan', 'res:bob', 't-new']);
    expect(detail.legacy.sort()).toEqual(['no-such-thread', 'res:alice', 't-both']);
    const db = new DatabaseSync(path);
    try {
      expect(db.prepare(`SELECT org_id, record_key, subject_id, thread_id, value, rev FROM gnl_ext_records WHERE namespace = 'legacy-working-memory' ORDER BY record_key`).all()).toEqual([
        { org_id: '', record_key: 'no-such-thread', subject_id: null, thread_id: null, value: '{"stray":true}', rev: 1 },
        { org_id: '', record_key: 'res:alice', subject_id: 'alice', thread_id: null, value: '{"old":"alice"}', rev: 1 },
        { org_id: '', record_key: 't-both', subject_id: null, thread_id: 't-both', value: '{"old":"t-both"}', rev: 1 },
      ]);
      // Nothing of a 0.6 shape is left as working memory: every row is a scope of today's two kinds.
      expect(db.prepare(`SELECT COUNT(*) AS n FROM gnl_working_memory`).get()).toEqual({ n: 6 });
    } finally { db.close(); }
  });

  for (const step of ['legacy-debt-notes', 'legacy-counters', 'legacy-runs', 'legacy-working-memory'] as const) {
    it(`a kill at every statement of ${step} resumes to the same rows`, async () => {
      const TABLES = ['runs', 'run_details', 'steps', 'org_run_counts', 'counters', 'working_memory', 'ext_records', 'schema_migrations'];
      const strip = (c: Record<string, string>) => Object.fromEntries(Object.entries(c).map(([t, v]) => [t, v.replace(/\\"(updated_at|started_at|finished_at)\\":\d+/g, '')]));
      // One 0.18 world, copied for each run (the carried times are the world's own).
      const source = await world();
      const clean = cloneFile(source);
      const f0 = faultSeams();
      await upgradeFrom018({ store: sqliteOptions(clean, { seams: { faults: f0.seams } }) });
      const want = strip(checksumOf(clean, TABLES));
      const n = f0.statements.filter((x) => x.operation === `upgrade.${step}`).length;
      expect(n).toBeGreaterThan(0);
      for (let k = 1; k <= n; k++) {
        const path = cloneFile(source);
        const f = faultSeams([{ operation: `upgrade.${step}`, statement: k, mode: { kind: 'throw' } }]);
        await expect(upgradeFrom018({ store: sqliteOptions(path, { seams: { faults: f.seams } }) })).rejects.toThrow();
        await upgradeFrom018({ store: sqliteOptions(path) });
        const got = strip(checksumOf(path, TABLES));
        // The failed attempt is kept on the step's row (`attempts`, `last_error`); every other row is the clean run's.
        expect({ ...got, schema_migrations: '' }).toEqual({ ...want, schema_migrations: '' });
      }
      void InjectedFault;
    }, 120_000);
  }
});
