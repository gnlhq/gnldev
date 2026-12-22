// THE INDEX THAT SERVES EACH READ OF THE SECOND PART (plan A14b; §9g.1 (10), §9g.2 (2)): on SQLite, each statement as the
// read side sent it, EXPLAINed on the store's file. The job pages walk `jobs_listing (org_id, seq)` in its order with
// no sort (the page stops at its size), the next lane is one seek of it, and a workflow run's steps walk the key of
// `steps` in `step_key` order. The other stores' plans need a server; they are not run here.
import { describe, expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import type { ReadsOps } from '../../../src/store/reads/types.js';
import { legIt, LEGS, withFreshStore } from '../harness.js';
import { planOf, recordingReads, user } from './fixture.js';

const O = 'org-p';
const leg = LEGS.find((l) => l.name === 'sqlite-file')!;

async function plans(s: Store, path: string, f: (r: ReadsOps) => Promise<unknown>): Promise<string[][]> {
  const { reads, sent } = recordingReads(s);
  await f(reads);
  const out: string[][] = [];
  for (const st of sent) { const p = await planOf(path, st); if (p.join() !== 'SCAN CONSTANT ROW') out.push(p); }
  return out;
}

describe('reads (A14b): the index of each read (SQLite)', () => {
  legIt(leg, 'the job pages walk jobs_listing with no sort; a workflow run\'s steps walk the key of steps', () => withFreshStore(leg, async (s, t) => {
    const path = (t.options as { path: string }).path;
    for (const o of ['', O, 'org-q']) for (let i = 0; i < 3; i++) await s.queue.enqueueJob({ orgId: o, jobId: `j${i}`, ownerKind: 'unknown', kind: 'k', payload: i });
    await s.workflow.beginRun({ orgId: O, runId: 'wf-x-1', caller: user('ann') });
    await s.workflow.writeStepOutput({ orgId: O, runId: 'wf-x-1', stepKey: 'wf:a', output: 1 });
    const jobs = [
      ...(await plans(s, path, (r) => r.listJobs({ orgId: O, limit: 2 }))),
      ...(await plans(s, path, async (r) => r.listJobs({ orgId: O, limit: 2, cursor: (await r.listJobs({ orgId: O, limit: 2 })).nextCursor! }))),
      ...(await plans(s, path, (r) => r.listAllJobs({ limit: 4 }))),
    ];
    expect(jobs.length).toBeGreaterThan(3);
    for (const p of jobs) {
      expect(p.join(' ; ')).toMatch(/SEARCH gnl_jobs USING (COVERING )?INDEX gnl_jobs_listing /);
      expect(p.join(' ; ')).not.toMatch(/USE TEMP B-TREE/);
    }
    const wf = await plans(s, path, (r) => r.readWorkflowRun({ orgId: O, runId: 'wf-x-1' }));
    const steps = wf.find((p) => p.join().includes('gnl_steps'))!;
    expect(steps.join(' ; ')).toMatch(/SEARCH gnl_steps USING INDEX (sqlite_autoindex_gnl_steps_1|gnl_steps_pkey) /);
    expect(steps.join(' ; ')).not.toMatch(/USE TEMP B-TREE/);
  }, { packages: ['queue'] }));
});
