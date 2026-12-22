// THE UPGRADE OF CONVERSATION AND MEMORY, the rest (plan A15, "A15e" item 1; the owner's test policy: one test per
// record SHAPE): IN5 (the embedding memo `om:<t>:proc:vec:<level>:<n>` into a thread-owned `steps` row), PL108 minor 11
// (`RecalledMessageRef.seq` + 1 inside `run_details.memory_layout`), the orphan observation vectors listed. A 0.18 store
// written through today's own SqliteStorage and journal, upgraded, read back and compared with today's records; a kill at
// every statement of the steps resumes to the same rows. SQLite.
import { describe, expect, it } from 'vitest';
import { stampFormat } from '../../../src/format.js';
import { runKeys } from '../../../src/journal.js';
import { readMemoryLayout } from '../../../src/memory-layout.js';
import { OM_VECTOR_SOURCE } from '../../../src/memory.js';
import { OBSERVATION_VECTOR_KEY } from '../../../src/storage.js';
import { legacy018 } from '../../legacy-018.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { faultSeams } from '../faults.js';
import { checksumOf, cloneFile, DatabaseSync, openNew, sqliteOptions, write018 } from './fixture.js';

const E = [1, 0, 0];
const ref = (seq: number, preview: string) => ({ threadId: 't1', seq, role: 'user', preview });
const LAYOUT = {
  v: 1, threadId: 't1', incomingCount: 1, recentCount: 2, droppedCount: 1, observationCount: 0,
  recalled: [{ ...ref(0, 'first'), score: 0.9 }, ref(3, 'neighbour')], recent: [ref(4, 'r1'), ref(5, 'r2')], dropped: [{ ...ref(2, 'tc'), reason: 'unanswered-tool-call' }],
  layout: { v: 1, n: 2, status: 'ok', token: 'tok-1' },
};

const world = () => write018(async (j, st) => {
  const m = st.memory as any;
  await m.upsertThread({ id: 't1', resourceId: 'alice', createdAt: 1_000, updatedAt: 1_000 });
  await m.appendMessages('t1', [{ role: 'user', text: 'hi', ts: 1_100, message: { role: 'user', content: 'hi' } }]);
  await m.putObservations('t1', [{ id: 'obs-0', text: 'seen', createdAt: 2_000, sourceIds: ['0'], level: 0, fromSeq: 0, toSeq: 0, threadId: 't1' }]);
  // IN5: today's builder memoizes each embedding under the thread's `om:<t>` run id, `vec:<level>:<n>`.
  // The 0.18 keys written directly (`<run>:proc:<step>` holding `{ v }`): a 0.18 store is what this world is.
  await j.put('om:t1:proc:vec:0:0', { v: [E] });
  await (await legacy018()).withOrg(j, 'acme').put('om:sup:proc:vec:1:4', { v: [[0, 1, 0]] });
  await j.put('org:acme:thread:sup:owner', { at: 1, resourceId: 'carol' });
  await m.upsertThread({ id: 'org:acme:sup', resourceId: 'carol', createdAt: 1_000, updatedAt: 1_000 });
  await st.vectors.upsert([{ id: 'om:t1:0:0', text: 'seen', embedding: E, metadata: { source: OM_VECTOR_SOURCE, threadId: 't1', level: 0, [OBSERVATION_VECTOR_KEY]: 'obs-0' } } as never]);
  // An orphan: an observation vector whose observation is gone (no `obs-7` in t1's array).
  await st.vectors.upsert([{ id: 'om:t1:0:7', text: 'gone', embedding: E, metadata: { source: OM_VECTOR_SOURCE, threadId: 't1', level: 0, [OBSERVATION_VECTOR_KEY]: 'obs-7' } } as never]);
  // PL108 minor 11: a run's memory provenance, as runDurable freezes it.
  await j.put('r-m:input', stampFormat({ prompt: 'p', resourceId: 'alice', threadId: 't1', messages: [{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }] }));
  await j.put(runKeys.memoryContext('r-m'), LAYOUT);
});

const detail = (report: Awaited<ReturnType<typeof upgradeFrom018>>, step: string) => report.steps.find((x) => x.step === step)!.detail as Record<string, any>;
function rows(path: string, sql: string, ...p: unknown[]): Array<Record<string, any>> {
  const db = new DatabaseSync(path);
  try { return db.prepare(sql).all(...(p as never[])) as never; } finally { db.close(); }
}

describe('the upgrade from 0.18: conversation and memory, the rest (SQLite)', () => {
  it('IN5: each embedding memo is a thread-owned processor step under its own key, its payload today\'s stored text, an organization\'s under its thread', async () => {
    const path = await world();
    const stored = rows(path, `SELECT key, value FROM gnl_run_journal WHERE key LIKE '%proc:vec:%' ORDER BY key`);
    expect(stored.map((x) => x.key)).toEqual(['om:t1:proc:vec:0:0', 'org:acme:om:sup:proc:vec:1:4']);
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    expect(rows(path, `SELECT org_id, owner_id, step_key, kind, state, payload, partial FROM gnl_steps WHERE owner_kind = 'thread' ORDER BY org_id`)).toEqual([
      { org_id: '', owner_id: 't1', step_key: 'proc:vec:0:0', kind: 'processor', state: 'succeeded', payload: stored[0]!.value, partial: 0 },
      { org_id: 'acme', owner_id: 'sup', step_key: 'proc:vec:1:4', kind: 'processor', state: 'succeeded', payload: stored[1]!.value, partial: 0 },
    ]);
    expect(detail(report, 'legacy-threads')).toMatchObject({ vectorMemos: 2 });
    // The memo's thread run id is no run of its own.
    expect(rows(path, `SELECT run_id FROM gnl_runs WHERE run_id LIKE 'om:%'`)).toEqual([]);
  });

  it('PL108 minor 11: run_details.memory_layout is today\'s :memctx with every RecalledMessageRef.seq one higher, and the layout reads as today', async () => {
    const path = await world();
    // The 0.18 record as 0.18 reads it (today's storage refuses a 0.18 file until `upgrade()`).
    const old = await legacy018();
    const st = new old.SqliteStorage(path);
    const was = await old.toJournal(st.runs).get(runKeys.memoryContext('r-m'));
    await st.close();
    await upgradeFrom018({ store: sqliteOptions(path) });
    const [r] = rows(path, `SELECT memory_layout FROM gnl_run_details WHERE run_id = 'r-m'`);
    const plus = (x: any) => ({ ...x, seq: x.seq + 1 });
    expect(JSON.parse(r!.memory_layout)).toEqual({ ...(was as any), recalled: LAYOUT.recalled.map(plus), recent: LAYOUT.recent.map(plus), dropped: LAYOUT.dropped.map(plus) });
    const s = await openNew(path);
    // Today's reading of the same record (`readMemoryLayout`, the input's two messages, the layout's token).
    expect(await s.reads.readRunMemoryLayout({ orgId: '', runId: 'r-m' })).toEqual(readMemoryLayout(was, 2, 'tok-1'));
  });

  it('ORPHAN OBSERVATION VECTORS: one no observation names is listed by its 0.18 id and not carried', async () => {
    const path = await world();
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    expect(detail(report, 'legacy-threads')).toMatchObject({ orphanVectors: ['om:t1:0:7'], observationVectors: 1 });
    expect(rows(path, `SELECT vector_id FROM gnl_vectors WHERE thread_id = 't1'`)).toEqual([{ vector_id: 'om:t1:0:0' }]);
  });

  it('a kill at every statement of legacy-threads and legacy-runs resumes to the same rows', async () => {
    const TABLES = ['steps', 'run_details', 'vectors'];
    const source = await world();
    for (const step of ['legacy-threads', 'legacy-runs']) {
      const clean = cloneFile(source);
      const f0 = faultSeams();
      await upgradeFrom018({ store: sqliteOptions(clean, { seams: { faults: f0.seams } }) });
      const want = checksumOf(clean, TABLES);
      const n = f0.statements.filter((x) => x.operation === `upgrade.${step}`).length;
      expect(n).toBeGreaterThan(0);
      for (let k = 1; k <= n; k++) {
        const path = cloneFile(source);
        const f = faultSeams([{ operation: `upgrade.${step}`, statement: k, mode: { kind: 'throw' } }]);
        await expect(upgradeFrom018({ store: sqliteOptions(path, { seams: { faults: f.seams } }) })).rejects.toThrow();
        await upgradeFrom018({ store: sqliteOptions(path) });
        expect(checksumOf(path, TABLES), `${step}: kill at ${k}`).toEqual(want);
      }
    }
  }, 600_000);
});
