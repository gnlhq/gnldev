// K-12 K12-39 O1 (after k12-dogrulama-6.md): A QUESTION PINS NO `key` FROM A RECORD OF OTHER WORK.
//
// K12-38 made `key` (the twin's call record) part of every listed twin. It is pinned when the question is written
// (`entryOf` / `callRecordKeyOf`). The AG3 rule (call-standing.ts) says a record under the twin's address that holds OTHER
// work (a run id used again after its records were swept) is not this twin's record: it is treated as ABSENT. At 532ff6c2 the
// pinning did not apply that rule, so the AG3 file `a-run-id-used-again-does-not-lend-its-success-to-other-work.test.ts`
// went red ("the reused id did other work (F-10)": C's question carried `key` = the F-10 record; the control has none).
//
// The world is AG3's (real Postgres, real processes, `action: 'suspend'`): A asks pay(F-9) and dies before its effect; A is
// cancelled and swept; a new run under the SAME id A does pay(F-10) under the same call id; C asks pay(F-9).
//   - reused other work: every twin C's stored question lists has the same fields as in the control where A's record is
//     simply absent; in particular no entry carries a `key`, and none points at A's call record (which is F-10's success).
// The same-work sibling (the record still speaks) is AG3's own positive cell; this file adds no second copy of it.
// PG only (the AG3 harness). The world builder follows the AG3 file.
import { scopeOf } from '../src/store-scope.js';
import { callRecordsOnStore } from './store-side-rows.js';
import { describe, it, expect, afterAll } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PG, freshDb, cleanupAll, runProcess, withStorage, sql, textOf, type Db } from './call-record-truth/harness.js';
import { cancelAgentRun, sweepRuns } from '../src/index.js';

afterAll(cleanupAll);
const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'a-holder-cut-off-from-the-store-worker.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TTL = 2000;
type Case = 'reused-other-work' | 'absent-control';

let n = 0;
const proc = (db: Db, o: Record<string, unknown>) => {
  const result = join(db.dir, `p-${n++}.json`);
  return runProcess(WORKER, { db: db.url, threadId: 'th-t10', resourceId: 'u-t10', layer: 'thread', decl: 'side', claimTtlMs: TTL, action: 'suspend', ...o, result }, result, 80_000);
};
const effectRefs = async (db: Db): Promise<string[]> => (await sql(db, 'SELECT ref FROM k1_t10_effects ORDER BY id').catch(() => [])).map((r: any) => r.ref);

interface Seen { setup: string[]; c: any; questions: any[]; aRecordKeys: string[] }
async function world(c: Case): Promise<Seen> {
  const db = freshDb(`k12t9-o1-${c}`);
  const setup: string[] = [];
  const a = await proc(db, { runId: 'run-a', ref: 'F-9', start: true, body: 'crash-before' });
  if (a.signal !== 'SIGKILL') setup.push('A did not die before its effect');
  await withStorage(db, async (st) => { await cancelAgentRun(st.runs as any, 'run-a', { reason: 'operator' }); });
  await sleep(TTL + 1500);
  // A run whose effect's fate is unknown is kept by retention unless `keepSuspended: false` says it may go (a canceled one included).
  // Retention, not `purgeRun`: a purge leaves an `erased` tombstone and its id is never born again; a sweep leaves a `swept` one.
  const swept: any = await withStorage(db, async (st) => sweepRuns(st.runs as any, { olderThanMs: 0, keepSuspended: false, now: Date.now() + 1000 } as any));
  if (!(swept?.purged ?? []).includes('run-a')) setup.push(`retention did not sweep A: ${textOf(swept)}`);
  if (c === 'reused-other-work') {
    // S0 ruling (K-7a): a swept id is re-born only by a deliberate re-run.
    const a2 = await proc(db, { runId: 'run-a', ref: 'F-10', start: true, body: 'ok', tombstonePolicy: 'ignore' });
    if (!a2.result?.ok || (await effectRefs(db)).join() !== 'F-10') setup.push(`the reused A did not do F-10: ${textOf(a2.result)}`);
  }
  // A's call records are the store's `tool_calls` rows (the journal's `run-a:tool:*` keys are gone), named by the key they had.
  const aRecordKeys = await withStorage(db, async (st) => {
    const sc = await scopeOf(st.runs, 'a-question-pins');
    return (await sc.store.toolCalls.listRunCalls({ ...sc.at, runId: 'run-a' } as never)).map((r) => `run-a:tool:${r.toolCallId}`);
  });
  const cr = await proc(db, { runId: 'run-c', ref: 'F-9', start: true, body: 'ok' });
  const questions: any[] = [];
  await withStorage(db, async (st) => {
    for (const rec of (await callRecordsOnStore(st.runs, 'run-c')) as any[]) {
      if (rec?.output?.__gnl_suspend) questions.push(rec.output.__gnl_suspend);
    }
  });
  return { setup, c: cr.result, questions, aRecordKeys };
}

describe.skipIf(!PG)('K12-39 O1: a question pins no key from a record of other work (AG3 world, suspend)', () => {
  const seen = new Map<Case, Seen>();
  it('setup: the reuse world and its control', { timeout: 300_000 }, async () => {
    const [w, ctl] = await Promise.all([world('reused-other-work'), world('absent-control')]);
    seen.set('reused-other-work', w); seen.set('absent-control', ctl);
    for (const [c, s] of seen) console.log(`[k12t9 O1] ${c} setup=${textOf(s.setup)} aRecords=${textOf(s.aRecordKeys)}\n  questions=${textOf(s.questions.map((q) => ({ kind: q.kind, twinCalls: q.twinCalls })))}`);
  });
  it('K12-39 O1: the reused id did other work (F-10) — C\'s question lists A with no key, exactly as when A\'s record is absent', () => {
    const w = seen.get('reused-other-work')!; const ctl = seen.get('absent-control')!;
    expect(w.setup, 'setup').toEqual([]);
    expect(ctl.setup, 'control setup').toEqual([]);
    expect(w.aRecordKeys.length, 'setup: A\'s address holds a record (F-10\'s success)').toBeGreaterThan(0);
    expect(w.questions.length, `setup: C is asked: ${textOf(w.c)}`).toBeGreaterThan(0);
    const entries = w.questions.flatMap((q) => q.twinCalls ?? []);
    for (const e of entries) {
      expect(e.key, `O1: a listed twin pins the key of a record of OTHER work (AG3: absent): ${textOf(e)}`).toBeUndefined();
      expect(w.aRecordKeys, `O1: a listed twin points at A's record, which is F-10's success: ${textOf(e)}`).not.toContain(e.key);
    }
    const shape = (qs: any[]) => qs.map((q) => ({ kind: q.kind, twinCalls: (q.twinCalls ?? []).map((t: any) => Object.keys(t).sort()) }));
    expect(shape(w.questions), `O1: the listed twins have the fields they have with no record.\n  control: ${textOf(ctl.questions)}\n  got:     ${textOf(w.questions)}`).toEqual(shape(ctl.questions));
  });
});
