// The format-2 step on a store in the SHAPES a 0.19 writer leaves (the script of the audit seeds them with the published 0.19: a parent that
// ended over a child that waits, a chain whose middle run ended over a waiting one, a workflow that failed after a wait and one that waits
// after a failure, a run that failed over its own approval, plain runs; in the root and in an organization). Afterwards: every ended run reads
// its ending, `waiting_children` and the run counts equal a recount, a question is listed only while its run waits (an outcome question stays),
// a workflow that failed and then waits waits again, and a second call changes nothing. A call killed at every statement of the step (before it is
// sent, and after it ran), then made again, ends where one uninterrupted call ends. The rows are written the way format 1 holds them (the
// store's own tables, the old derivation of `status`); the published writer is not in this repository. Reasoned on the old code: its step
// left `status` and the counts as 0.19 wrote them.
import { describe, expect } from 'vitest';
import { openEngine, upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import type { OpenStoreOptions } from '../../../src/store/open.js';
import { faultSeams, type FaultMode } from '../faults.js';
import { LEGS, legIt, TEST_KEY, type Leg } from '../harness.js';
import { FORMAT_2_TABLES } from '../../../src/store/upgrade/format-2.js';
import { buildFormat1, seedFormat1 } from './format-1.js';

const ORGS = ['', 'acme'] as const;
const isServer = (leg: Leg) => !leg.name.startsWith('sqlite');
const withFaults = (o: OpenStoreOptions, f: ReturnType<typeof faultSeams>): OpenStoreOptions => ({ ...o, seams: { ...(o.seams ?? {}), faults: f.seams } });

interface Shape { id: string; by?: string; parent?: string; kind?: 'agent' | 'workflow'; outcome: 'running' | 'failed' | 'completed' | 'canceled' | null; sc: number; wc?: number; wf?: string; reopens?: boolean }
// How 0.19 wrote them: `suspended_count` counts a delegated run's wait too, `waiting_children` the runs whose status was `suspended`.
const SHAPES: Shape[] = [
  { id: 'pf', outcome: 'failed', sc: 1, wc: 1 }, { id: 'pf.c', parent: 'pf', by: 'sub_agent', outcome: 'running', sc: 1 },
  { id: 'pc', outcome: 'completed', sc: 1, wc: 1 }, { id: 'pc.c', parent: 'pc', by: 'sub_agent', outcome: 'running', sc: 1 },
  { id: 'g', outcome: 'running', sc: 1, wc: 1 }, { id: 'g.m', parent: 'g', by: 'sub_agent', outcome: 'failed', sc: 1, wc: 1 }, { id: 'g.m.k', parent: 'g.m', by: 'sub_agent', outcome: 'running', sc: 1 },
  { id: 'wfl', kind: 'workflow', outcome: 'failed', sc: 1, wf: 'suspended', reopens: true },
  { id: 'ask-failed', outcome: 'failed', sc: 1 }, { id: 'oq', kind: 'workflow', outcome: 'failed', sc: 1 },
  { id: 'plain-ok', outcome: 'completed', sc: 0 }, { id: 'plain-run', outcome: 'running', sc: 0 }, { id: 'plain-gone', outcome: 'canceled', sc: 0 },
];
/** What each run reads after the step, with its `waiting_children` and `suspended_count`. */
const AFTER: Record<string, [status: string, wc: number, sc: number]> = {
  pf: ['failed', 1, 1], 'pf.c': ['suspended', 0, 1], pc: ['completed', 1, 1], 'pc.c': ['suspended', 0, 1],
  g: ['running', 0, 0], 'g.m': ['failed', 1, 1], 'g.m.k': ['suspended', 0, 1],
  wfl: ['suspended', 0, 1], 'ask-failed': ['failed', 0, 1], oq: ['failed', 0, 1],
  'plain-ok': ['completed', 0, 0], 'plain-run': ['running', 0, 0], 'plain-gone': ['canceled', 0, 0],
};
/** The questions: [run, kind, listed before, listed after]. */
const QUESTIONS: Array<[string, string, number, number]> = [['pf.c', 'approve', 1, 1], ['pc.c', 'approve', 1, 1], ['g.m.k', 'approve', 1, 1], ['ask-failed', 'approve', 1, 0], ['oq', 'outcome', 1, 1]];

const oldStatus = (s: Shape) => (s.outcome === 'canceled' ? 'canceled' : s.sc > 0 ? 'suspended' : s.outcome === 'failed' ? 'failed' : s.outcome === 'completed' ? 'completed' : s.outcome === 'running' ? 'running' : 'completed');

async function allRows(o: OpenStoreOptions, t: string): Promise<Array<Record<string, any>>> {
  const raw = await openEngine(o);
  try {
    if (raw.family === 'mongo') return (await raw.db.collection(t).find({}).toArray()) as Array<Record<string, any>>;
    return (await raw.query(`SELECT * FROM ${raw.dialect.table(t.replace(/^gnl_/, ''))}`)).rows as Array<Record<string, any>>;
  } finally { await raw.close(); }
}

/** A format-1 store in the shapes above, and the stored counts 0.19 would have kept for them (by the old status). */
async function store0190(leg: Leg): Promise<OpenStoreOptions> {
  const o = { ...(await leg.fresh()).options, hmacKey: TEST_KEY, warn: () => undefined } as OpenStoreOptions;
  await buildFormat1(o, { tables: [...new Set([...FORMAT_2_TABLES, 'runs', 'questions', 'org_run_counts', 'store_facts', 'schema_migrations'])] });
  const mongo = o.kind === 'mongodb';
  const runs: Array<readonly [string, Record<string, unknown>]> = [];
  const shards: Record<string, number> = {};
  for (const org of ORGS) for (const s of SHAPES) {
    const root = s.id.split('.')[0]!;
    runs.push(['runs', {
      org_id: org, run_id: s.id, kind: s.kind ?? 'agent', started_by: s.by ?? 'direct', parent_run_id: s.parent ?? null, request_root_id: root, family_root_id: root,
      outcome: s.outcome, suspended_count: s.sc, waiting_children: s.wc ?? 0, admitted_at: 1, wf_status: s.wf ?? null, created_at: 10, last_activity_at: s.reopens ? 2000 : 1500, outcome_at: s.reopens ? 1000 : 1500,
      ended_at: s.outcome === 'failed' || s.outcome === 'completed' || s.outcome === 'canceled' ? 1500 : null,
      ...(mongo ? { status: oldStatus(s) } : {}),
    }]);
    shards[`${org}/${oldStatus(s)}`] = (shards[`${org}/${oldStatus(s)}`] ?? 0) + 1;
  }
  const qs: Array<readonly [string, Record<string, unknown>]> = [];
  for (const org of ORGS) QUESTIONS.forEach(([run, kind, listed], i) => qs.push(['questions', { org_id: org, run_id: run, kind, status: 'pending', needs: 'approve', listed: listed === 1, question_no: i + 1, call_id: `c${i}`, question_id: `q${i}`, call_address: `a${i}` }]));
  const counts = Object.entries(shards).map(([k, n]) => ['org_run_counts', { org_id: k.split('/')[0], status: k.split('/')[1], shard: 1, count: n }] as const);
  await seedFormat1(o, [...runs, ...qs, ...counts], false);
  return o;
}

interface State { runs: Record<string, string>; listed: Record<string, number>; counts: Record<string, number> }
/** The corrected rows as a test reads them: each run's status, outcome, waiting_children and suspended_count; each question's `listed`; the stored counts. */
async function stateOf(o: OpenStoreOptions): Promise<State> {
  const runs: Record<string, string> = {}; for (const r of await allRows(o, 'gnl_runs')) runs[`${r.org_id}/${r.run_id}`] = `${r.status} ${r.outcome} wc${Number(r.waiting_children ?? 0)} sc${Number(r.suspended_count)}`;
  const listed: Record<string, number> = {}; for (const q of await allRows(o, 'gnl_questions')) listed[`${q.org_id}/${q.run_id}`] = q.listed === true || Number(q.listed) === 1 ? 1 : 0;
  const counts: Record<string, number> = {}; for (const c of await allRows(o, 'gnl_org_run_counts')) counts[`${c.org_id}/${c.status}`] = (counts[`${c.org_id}/${c.status}`] ?? 0) + Number(c.count);
  for (const k of Object.keys(counts)) if (counts[k] === 0) delete counts[k];
  return { runs, listed, counts };
}

describe('the format-2 step on a store in the shapes a 0.19 writer leaves', () => {
  for (const leg of LEGS) {
    const skip = leg.memory ? 'the upgrade opens its own connection: an in-memory database cannot be handed to it' : false;

    legIt(leg, 'every ended run reads its ending, the counts and waiting_children equal a recount, a question is listed only while its run waits; a second call changes nothing', async () => {
      const o = await store0190(leg);
      const was = await stateOf(o);
      // The seed is a store of the OLD meaning: the parents that ended read `suspended` there.
      expect(was.runs['/pf']).toMatch(/^suspended failed/);
      expect(was.runs['/g.m']).toMatch(/^suspended failed/);
      const report = await upgradeFrom018({ store: o });
      expect(report.steps[0]).toMatchObject({ step: 'format-2', state: 'ran' });
      const got = await stateOf(o);
      for (const org of ORGS) for (const [id, [status, wc, sc]] of Object.entries(AFTER)) {
        const outcome = id === 'wfl' ? 'running' : SHAPES.find((s) => s.id === id)!.outcome;
        expect(got.runs[`${org}/${id}`], `${org || 'root'}/${id}`).toBe(`${status} ${outcome} wc${wc} sc${sc}`);
      }
      for (const org of ORGS) for (const [run, , , after] of QUESTIONS) expect(got.listed[`${org}/${run}`], `question of ${org || 'root'}/${run}`).toBe(after);
      const recount: Record<string, number> = {}; for (const org of ORGS) for (const id of Object.keys(AFTER)) { const k = `${org}/${AFTER[id]![0]}`; recount[k] = (recount[k] ?? 0) + 1; }
      expect(got.counts, 'the stored counts equal a recount').toEqual(recount);
      expect(await upgradeFrom018({ store: o }), 'a second call').toEqual({ from: 'none', steps: [] });
      expect(await stateOf(o), 'and it changes nothing').toEqual(got);
    }, skip, isServer(leg) ? 600_000 : 60_000);

    legIt(leg, 'killed at every statement of the step (before it is sent, and after it ran), then called again: the end of one uninterrupted call', async () => {
      const clean = await store0190(leg);
      const f0 = faultSeams(); await upgradeFrom018({ store: withFaults(clean, f0) });
      const sent = f0.statements.filter((x) => x.operation === 'upgrade.format-2');
      expect(sent.length, 'the step sent its statements').toBeGreaterThan(5);
      const want = await stateOf(clean);
      const bad: string[] = [];
      for (const kind of ['throw', 'throw-after'] as const) for (let k = 1; k <= sent.length; k++) {
        const o = await store0190(leg);
        const f = faultSeams([{ operation: 'upgrade.format-2', statement: k, mode: { kind } as FaultMode }]);
        await upgradeFrom018({ store: withFaults(o, f) }).then(() => undefined, () => undefined);
        await upgradeFrom018({ store: o }).catch((e: Error) => bad.push(`${kind} at ${k}/${sent.length}: the call again failed: ${e.message}`));
        const got = await stateOf(o);
        if (JSON.stringify(got) !== JSON.stringify(want)) bad.push(`${kind} at statement ${k}/${sent.length} (${sent[k - 1]!.text.replace(/\s+/g, ' ').slice(0, 80)}): the state differs from the uninterrupted call's`);
      }
      expect(bad, `${bad.length} of ${2 * sent.length} kills did not resume to the uninterrupted end:\n${bad.join('\n')}`).toEqual([]);
    }, skip, isServer(leg) ? 1_800_000 : 300_000);
  }
});
