// HOW RETENTION TAKES RUNS. The orphan pass sends statements for the orphans only, not for every live run beside them. A tree is
// removed in one transaction: stopped at any statement of it, nothing of the tree changes, the failure is named in `failedTrees`, and
// the next sweep takes the tree whole. A tree that could not be removed does not hold back the trees after it. A run a living call
// works on is kept under every option and in the preview; a run with a call whose effect is unknown is kept under every option too
// until a person says it may go. These cases read the store's own statements, so they run on the stores that speak SQL here:
// in memory and SQLite.
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { cancelAgentRun, previewSweepRuns, purgeRun, runDurable, sweepRuns, toJournal, STAFF } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import { STORES } from './cancel-test-stores.js';
import { seedModelStep, seedRunningCall } from './store-seed.js';

const DAY = 86_400_000;
const HORIZON = { olderThanMs: 30 * DAY };
const SQL_STORES = STORES.filter(([name]) => name === 'in-memory' || name === 'sqlite');

async function rig(make: () => Promise<any>) {
  const storage = await make();
  const j = toJournal(storage.runs);
  const s: any = await scopeOf(j, 'retention-test');
  const e: any = engineOf(s.store);
  const t = (x: string) => e.dialect.table(x);
  const admit = (id: string, parent?: string) => s.store.admission.admit({
    ...s.at, runId: id, caller: { kind: 'unknown' }, kind: 'agent', startedBy: parent ? 'sub_agent' : 'direct', limits: { maxSteps: 3 },
    ...(parent ? { parentRunId: parent, requestRootId: 'p', familyRootId: 'p' } : {}),
  });
  const fail = async (id: string, parent?: string) => { const a = await admit(id, parent); await s.store.steps.failRun({ ...s.at, runId: id, attemptEpoch: a.attemptEpoch, error: { error: 'x' } }); };
  /** Every run, and the rows beside it, made 40 days old. */
  const old = async (days = 40) => {
    await e.query(`UPDATE ${t('runs')} SET ended_at = CASE WHEN ended_at IS NULL THEN NULL ELSE $1 END, last_activity_at = $1, created_at = $1`, [Date.now() - days * DAY]);
    await e.query(`UPDATE ${t('run_details')} SET created_at = $1`, [Date.now() - days * DAY]);
  };
  const rows = async (table: string) => Number((await e.query(`SELECT COUNT(*) AS n FROM ${t(table)}`, [])).rows[0].n);
  const state = async () => JSON.stringify(([await rows('runs'), await rows('run_details'), await rows('steps'), (await e.query(`SELECT status, SUM(count) AS n FROM ${t('org_run_counts')} GROUP BY status`, [])).rows]), (_k, v) => (typeof v === 'bigint' ? String(v) : v));
  /** A tree of a parent `p` and two children, all failed and old. */
  const tree = async (root = 'p') => { await admit(root); for (const c of ['a', 'b']) await fail(`${root}:${c}`, root); await s.store.steps.failRun({ ...s.at, runId: root, attemptEpoch: 1, error: { error: 'x' } }); };
  /** The removal transaction of a tree: `stop` says, for the n-th statement of its n-th call, whether it is stopped (before or after it ran). */
  const stopRemoval = (stop: (call: number, statement: number) => 'before' | 'after' | undefined) => {
    const tx = e.transaction; let call = 0; const hit = { stopped: false };
    e.transaction = (f: any, o: any) => {
      if (o?.label !== 'cancel.removeRun') return tx.call(e, f, o);
      const mine = ++call; let i = 0;
      return tx.call(e, (q: any) => f(new Proxy(q, { get: (g, p) => (p === 'query' ? async (sql: string, ps: any) => {
        const when = stop(mine, ++i);
        if (when === 'before') { hit.stopped = true; throw new Error('stopped'); }
        const r = await g.query(sql, ps);
        if (when === 'after') { hit.stopped = true; throw new Error('stopped'); }
        return r;
      } : typeof g[p] === 'function' ? g[p].bind(g) : g[p]) })), o);
    };
    return Object.assign(() => { e.transaction = tx; }, { hit });
  };
  return { storage, j, s, e, t, admit, fail, old, rows, state, tree, stopRemoval };
}

describe.each(SQL_STORES)('retention — %s', (_store, make) => {
  it('the orphan pass sends a delete for the orphans only: as many with 2 live runs as with 20', async () => {
    const counts: Array<{ deletes: number; orphans: number; left: string[]; live: number }> = [];
    for (const live of [2, 20]) {
      const r = await rig(make);
      for (let k = 0; k < live; k++) await r.fail(`live:${k}`);
      const det = r.t('run_details');
      for (const [id, days] of [['gone-old', 40], ['gone-young', 1]] as const) await r.e.query(`INSERT INTO ${det} (org_id, run_id, created_at) VALUES ($1, $2, $3)`, [r.s.at?.orgId ?? '', id, Date.now() - days * DAY]);
      await r.e.query(`UPDATE ${det} SET created_at = $1 WHERE run_id LIKE 'live:%'`, [Date.now() - 40 * DAY]);
      const mine: string[] = []; const tx = r.e.transaction;
      r.e.transaction = (f: any, o: any) => (o?.label !== 'cancel.sweepOrphans' ? tx.call(r.e, f, o) : tx.call(r.e, (q: any) => f(new Proxy(q, { get: (g, p) => (p === 'query' ? (sql: string, ps: any) => { mine.push(sql); return g.query(sql, ps); } : typeof g[p] === 'function' ? g[p].bind(g) : g[p]) })), o));
      const got: any = await r.s.store.cancel.sweepRuns({ ...r.s.at, ...HORIZON, mode: 'delete' });
      r.e.transaction = tx;
      counts.push({
        deletes: mine.filter((x) => /^DELETE/.test(x)).length, orphans: got.orphans,
        left: (await r.e.query(`SELECT run_id FROM ${det} WHERE run_id LIKE 'gone%'`, [])).rows.map((x: any) => x.run_id),
        live: Number((await r.e.query(`SELECT COUNT(*) AS n FROM ${det} WHERE run_id LIKE 'live:%'`, [])).rows[0].n),
      });
    }
    expect(counts.map((c) => c.orphans)).toEqual([1, 1]);
    expect(counts.map((c) => c.left), 'the old orphan went, the young one stays').toEqual([['gone-young'], ['gone-young']]);
    expect(counts.map((c) => c.live), 'no live run lost its details').toEqual([2, 20]);
    expect(counts[1].deletes, 'the statements do not grow with the live runs').toBe(counts[0].deletes);
  });

  it('a tree removed in one transaction, stopped before or after any of its statements: nothing changed, the failure is named, the next sweep takes it whole', async () => {
    for (const when of ['before', 'after'] as const) {
      for (let k = 1; ; k++) {
        const r = await rig(make);
        await r.tree(); await r.old();
        const was = await r.state();
        const restore = r.stopRemoval((_call, i) => (i === k ? when : undefined));
        const got: any = await sweepRuns(r.j, HORIZON);
        restore();
        if (!restore.hit.stopped) { expect(got.purged.length).toBe(3); break; } // k is past its last statement: the removal went through
        expect(await r.state(), `${when} statement ${k}: the tree is as it was`).toBe(was);
        expect(got.purged, `${when} ${k}`).toEqual([]);
        expect(got.failedTrees?.[0]?.reason, `${when} ${k}: named`).toBe('stopped');
        const next: any = await sweepRuns(r.j, HORIZON);
        expect(next.purged.length, `${when} ${k}: the next sweep takes the tree whole`).toBe(3);
        expect(await r.rows('runs')).toBe(0);
        expect(k, 'a transaction has a bounded number of statements').toBeLessThan(200);
      }
    }
  });

  it('a tree that cannot be removed lets the trees after it go; the next sweep takes it', async () => {
    const r = await rig(make);
    await r.tree('p1'); await r.tree('p2'); await r.old();
    const restore = r.stopRemoval((call, i) => (call === 1 && i === 2 ? 'before' : undefined));
    const got: any = await sweepRuns(r.j, HORIZON);
    restore();
    expect(got.failedTrees, 'the first tree is named').toHaveLength(1);
    expect(got.purged.length, 'the other tree (3 runs) went in the same sweep').toBe(3);
    const next: any = await sweepRuns(r.j, HORIZON);
    expect(next.purged.length).toBe(3);
    expect(await r.rows('runs')).toBe(0);
  });

  it.each(['a model call', 'a tool body'] as const)('a run a call works in (%s) is kept under every option and by the preview, then goes when it has ended', async (where) => {
    const storage = await make();
    const j = toJournal(storage.runs);
    let inside!: () => void; const reached = new Promise<void>((r) => { inside = r; });
    let go!: () => void; const gate = new Promise<void>((r) => { go = r; });
    const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
    const toolCall = { content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 't', input: '{}' }], finishReason: { unified: 'tool-calls', raw: 'tool_use' }, usage, warnings: [] };
    const answer = { content: [{ type: 'text', text: 'done' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] };
    const gen = async (o: any) => {
      const results = (o.prompt as any[]).filter((m) => m.role === 'tool').length;
      if (results === 0) return toolCall;
      if (where === 'a model call') { inside(); await gate; }
      return answer;
    };
    const model: any = { specificationVersion: 'v4', provider: 'm', modelId: 'm', supportedUrls: {}, doGenerate: gen };
    const t = { description: 't', inputSchema: z.object({}), execute: async () => { if (where === 'a tool body') { inside(); await gate; } return 'ok'; } };
    const run = runDurable({ runId: 'r', journal: j, prompt: 'p', caller: STAFF, maxSteps: 5, maxRetries: 0, tools: { t }, model } as never).then((x: any) => x.text);
    await reached;
    const later = { now: Date.now() + 40 * DAY };
    const options = [
      { olderThanMs: 100, keepUnfinished: false, keepSuspended: false, suspendedTtlMs: 100, ...later },
      { olderThanMs: 100, keepUnfinished: false, ...later },
      { olderThanMs: 100, ...later },
    ];
    expect((await previewSweepRuns(j, options[0] as never) as any).wouldPurge.map((x: any) => x.runId)).toEqual([]);
    for (const o of options) expect(((await sweepRuns(j, o as never)) as any).purged, JSON.stringify(o)).toEqual([]);
    go();
    expect(await run).toBe('done');
    expect(((await sweepRuns(j, { olderThanMs: 100, keepUnfinished: false, ...later } as never)) as any).purged).toEqual(['r']);
  });

  it('a canceled run whose call has an unknown effect is kept under the options that do not name it; only a person who says so lets it go', async () => {
    const run = async () => {
      const storage = await make();
      const j = toJournal(storage.runs);
      const epoch = await seedModelStep(j, 'r', { content: [{ type: 'tool-call', toolCallId: 'call-1', toolName: 'charge', input: '{}' }] }, { end: 'open', entityName: 'shop' });
      await seedRunningCall(j, 'r', epoch, 'call-1', { toolName: 'charge', idempotencyKey: 'r:call-1', claimTtlMs: 1_000, ageMs: 60_000 });
      await cancelAgentRun(j, 'r', { reason: 'stop' });
      return j;
    };
    const later = { olderThanMs: 1, now: Date.now() + 40 * DAY };
    // `keepSuspended: false` and `suspendedTtlMs` are a caller's own word that suspended runs may go: they are not tried here.
    for (const o of [later, { ...later, keepUnfinished: false }]) {
      const j = await run();
      expect(((await previewSweepRuns(j, o as never)) as any).wouldPurge.map((x: any) => x.runId), `preview ${JSON.stringify(o)}`).toEqual([]);
      expect(((await sweepRuns(j, o as never)) as any).purged, `sweep ${JSON.stringify(o)}`).toEqual([]);
    }
    const j = await run();
    await expect(purgeRun(j, 'r'), 'purgeRun without being told').rejects.toBeTruthy();
    await purgeRun(j, 'r', undefined, { allowUnfinished: true } as never);
    expect(((await sweepRuns(j, later as never)) as any).purged).toEqual([]);
  });
});
