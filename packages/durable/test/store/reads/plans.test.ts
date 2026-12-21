// THE INDEX THAT SERVES EACH LIST (plan A14 DONE: "EXPLAIN checks per store that each page stops at its size"; §9b
// package 5): on SQLite, each read's statement as the read side sent it, EXPLAINed on the store's file. Each page walks
// the index the design names, in its order, with NO SORT of the rows (no temporary B-tree for the ORDER BY), so the
// page stops at its size. The other stores' plans are checked by their EXPLAIN-SHAPE checks after a load (§9b 1 FIX
// (a), 2 FIX (c)), which need a server; they are not run here.
import { describe, expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import type { ReadsOps } from '../../../src/store/reads/types.js';
import { legIt, LEGS, withFreshStore } from '../harness.js';
import { ask, facts, planOf, recordingReads, runOf, setExec } from './fixture.js';

const O = 'org-p';
const leg = LEGS.find((l) => l.name === 'sqlite-file')!;

/** The plan lines of every statement `f` sends. */
async function plans(s: Store, path: string, f: (r: ReadsOps) => Promise<unknown>): Promise<string[][]> {
  const { reads, sent } = recordingReads(s);
  await f(reads);
  const out: string[][] = [];
  // The clock's statement (THE CLOCK, one constant row) is not a list.
  for (const st of sent) { const p = await planOf(path, st); if (p.join() !== 'SCAN CONSTANT ROW') out.push(p); }
  return out;
}

/** The run lists' plan: the named index on `runs`, and no sort. */
const walks = (lines: string[], index: string) => {
  expect(lines.join(' ; ')).toMatch(new RegExp(`SEARCH r USING (COVERING )?INDEX ${index} `));
  expect(lines.join(' ; ')).not.toMatch(/USE TEMP B-TREE/);
};

describe('reads: the index of each list (SQLite)', () => {
  legIt(leg, 'each run list walks its index in its order; the feed, the inbox, the live spend and the pending list theirs', () => withFreshStore(leg, async (s, t) => {
    const path = (t.options as { path: string }).path;
    for (let i = 0; i < 3; i++) {
      const e = await runOf(s, O, `r${i}`, 'ann');
      await s.toolCalls.askPerson(ask(O, `r${i}`, e, facts(`r${i}`, 't1')));
      await setExec(s, O, `r${i}`, { status: 'running', processId: 'p', holdId: 'h' });
    }
    const p1 = await recordingReads(s).reads.listRuns({ orgId: O, limit: 1 });
    const cases: Array<[string, (r: ReadsOps) => Promise<unknown>]> = [
      ['gnl_runs_created', (r) => r.listRuns({ orgId: O, limit: 2 })],
      ['gnl_runs_created', (r) => r.listRuns({ orgId: O, limit: 2, cursor: p1.nextCursor!, order: 'asc' })],
      ['gnl_runs_created', (r) => r.listRuns({ orgId: O, limit: 2, order: 'desc' })],
      ['gnl_runs_created', (r) => r.listRuns({ orgId: O, status: 'completed' })],
      ['gnl_runs_subject', (r) => r.listRuns({ orgId: O, resourceId: 'ann', order: 'desc' })],
      ['gnl_runs_subject_top', (r) => r.listRuns({ orgId: O, resourceId: 'ann', topLevel: true })],
      ['gnl_runs_open', (r) => r.listRuns({ orgId: O, status: 'suspended' })],
      ['gnl_runs_entity', (r) => r.listRuns({ orgId: O, agent: 'helper' })],
      ['gnl_runs_thread', (r) => r.listRuns({ orgId: O, threadId: 'th' })],
      // A set of open statuses: one walk of `runs_open` per status, by equality.
      ['gnl_runs_open', (r) => r.listRuns({ orgId: O, statuses: ['running', 'suspended'] })],
    ];
    for (const [index, f] of cases) for (const p of await plans(s, path, f)) walks(p, index);
    // A work key: its digest's index on `run_details` first, then the run by its key (a few rows, sorted).
    expect((await plans(s, path, (r) => r.listRuns({ orgId: O, workKey: 'w' })))[0]!.join(' ; ')).toMatch(/^SEARCH wk USING INDEX gnl_run_details_work_key \(org_id=\? AND work_key_hash=\?\) ; SEARCH r USING INDEX sqlite_autoindex_gnl_runs_1/);
    // The id range is the key's: a search of the primary key, counted without reading the rows.
    expect((await plans(s, path, (r) => r.countRuns({ orgId: O, runIdPrefix: 'r' })))[0]!.join(' ; ')).toMatch(/SEARCH r USING (COVERING )?INDEX sqlite_autoindex_gnl_runs_1 \(org_id=\? AND run_id>\? AND run_id<\?\)/);
    // The feed: `(org_id, changed_at, run_id)` in order, the run by its key.
    const feed = (await plans(s, path, (r) => r.listRunsChangedSince({ orgId: O, since: 0 })))[0]!.join(' ; ');
    expect(feed).toMatch(/SEARCH c USING (COVERING )?INDEX gnl_run_changes_changed/);
    expect(feed).not.toMatch(/USE TEMP B-TREE/);
    // The inbox: ONE walk of `questions_inbox` with `listed` equal, the run and the call by their keys, no sort.
    const inbox = (await plans(s, path, (r) => r.listInbox({ orgId: O, limit: 2 })))[0]!.join(' ; ');
    expect(inbox).toMatch(/SEARCH q USING INDEX gnl_questions_inbox \(org_id=\? AND listed=\?\)/);
    expect(inbox).not.toMatch(/USE TEMP B-TREE|SCAN/);
    const page = await recordingReads(s).reads.listInbox({ orgId: O, limit: 1 });
    const next = (await plans(s, path, (r) => r.listInbox({ orgId: O, limit: 1, cursor: page.nextCursor! })))[0]!.join(' ; ');
    expect(next).toMatch(/SEARCH q USING INDEX gnl_questions_inbox \(org_id=\? AND listed=\? AND \(created_at,run_id,call_address_hash,question_no\)>\(\?,\?,\?,\?\)\)/);
    // The in-flight spend: `runs_live`.
    const usage = (await plans(s, path, (r) => r.readUsage({ orgId: O }))).map((l) => l.join(' ; '));
    expect(usage.some((l) => /INDEX gnl_runs_live/.test(l))).toBe(true);
    // The pending list: `runs_parked` serves the filter.
    const pending = (await plans(s, path, (r) => r.pendingExecutions({}))).map((l) => l.join(' ; '));
    expect(pending.some((l) => /INDEX gnl_runs_parked/.test(l))).toBe(true);
  }));
});
