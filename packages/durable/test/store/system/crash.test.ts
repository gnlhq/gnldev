// A kill at EVERY statement of the system domain's write paths that commit more than one row, on every store (plan
// §2.8 "Crash"), by the pattern of tool-calls/crash.test.ts: the fault injection stops the operation at statement n,
// before it is sent (`throw`) or after the server ran it (`throw-after`), for every n of the path (N RECORDED per store
// from the same call in a scratch organization); the store is closed and the database reopened, as after a SIGKILL, and
// the invariant is read: nothing of the transaction that was killed is there, and the same call then succeeds.
// The freeze's `suggstats` add is its own statement whose error is swallowed (as today): a kill there leaves the
// lessons frozen and that one add lost, and the call still answers the frozen value.
import { expect } from 'vitest';
import type { Target } from '../harness.js';
import type { StatementRecord } from '../faults.js';
import { admitRun, eachLeg, fullHash, openSystem, rawRows, type SystemStore } from './fixture.js';
import type { Store } from '../../../src/store/port.js';

interface Path {
  readonly name: string;
  readonly op: string;
  prepare(r: SystemStore, orgId: string): Promise<void>;
  call(r: SystemStore, orgId: string): Promise<unknown>;
  readonly answer: unknown;
  /** The rows the path writes, as one value. */
  snapshot(s: Store, orgId: string): Promise<unknown>;
  /** A kill at a statement of the recorded N that the path swallows (it answers, with this state left). */
  readonly swallowed?: (s: StatementRecord) => boolean;
  /** The fewest statements the path sends (a several-field add is ONE statement on Postgres and SQLite). */
  readonly atLeast?: number;
}

const norm = (rows: Record<string, unknown>[]) => rows.map((x) => JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? Number(v) : Buffer.isBuffer(v) || v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v))).sort();
const table = (t: string) => async (s: Store, o: string) => norm(await rawRows(s, t, { org_id: o }));
const tables = (...ts: string[]) => async (s: Store, o: string) => Object.fromEntries(await Promise.all(ts.map(async (t) => [t, await table(t)(s, o)])));

const PATHS: readonly Path[] = [
  {
    name: 'a re-pin with its audit line in one transaction', op: 'system.repinTool', answer: 'repinned',
    prepare: async (r, o) => { await r.sys.pinTool({ orgId: o, server: 's', tool: 't', descriptionHash: fullHash(1) }); },
    call: (r, o) => r.sys.repinTool({ orgId: o, server: 's', tool: 't', shownHash: fullHash(1), newHash: fullHash(2), actor: 'ops' }),
    snapshot: async (s, o) => ({ pins: (await rawRows(s, 'mcp_pins', { org_id: o })).map((x) => Buffer.from(x.description_hash as Uint8Array).toString('hex')), audit: (await rawRows(s, 'audit_log', { org_id: o })).length }),
  },
  {
    name: 'a decision with the lesson\'s birth in one transaction', op: 'system.decideSuggestion', answer: { status: 'approved', alreadyDecided: false },
    prepare: async (r, o) => { await r.sys.addSuggestion({ orgId: o, suggId: 's1', scope: 'personal', ownerSubjectId: 'ann', rule: 'r', mechanism: 'm', evidence: { runId: 'run', subjectId: 'ann' } }); },
    call: (r, o) => r.sys.decideSuggestion({ orgId: o, suggId: 's1', approve: true, by: 'pat' }),
    snapshot: async (s, o) => ({ status: (await rawRows(s, 'suggestions', { org_id: o })).map((x) => x.status), lessons: (await rawRows(s, 'person_records', { org_id: o })).length }),
  },
  {
    name: 'an evidence add under the suggestion\'s share lock', op: 'system.addEvidence', answer: 'added',
    prepare: async (r, o) => { await r.sys.addSuggestion({ orgId: o, suggId: 's1', scope: 'org', rule: 'r', mechanism: 'm' }); },
    call: (r, o) => r.sys.addEvidence({ orgId: o, suggId: 's1', evidence: { runId: 'run-2', subjectId: 'bob' } }),
    snapshot: async (s, o) => (await rawRows(s, 'suggestion_evidence', { org_id: o })).length,
  },
  {
    name: 'a several-field add of a developer\'s counter (all or nothing)', op: 'system.incrBy', answer: { a: 1, b: 2, c: 3 }, atLeast: 1,
    prepare: async () => undefined,
    call: (r, o) => r.sys.incrBy({ via: undefined, key: `k-${o}`, fields: { a: 1, b: 2, c: 3 } }),
    snapshot: async (s, o) => norm((await rawRows(s, 'counters', { org_id: '' })).filter((x) => String(x.counter_key) === `k-${o}`)),
  },
  {
    name: 'the memo\'s claim with the feed\'s row', op: 'system.claimMemo', answer: { outcome: 'claimed' },
    prepare: async (r, o) => { await admitRun(r.store, o, 'run'); },
    call: (r, o) => r.sys.claimMemo({ orgId: o, runId: 'run' }),
    snapshot: async (s, o) => ({ runs: (await rawRows(s, 'runs', { org_id: o })).map((x) => x.sugg_state ?? null), changes: (await rawRows(s, 'run_changes', { org_id: o })).length }),
  },
  {
    name: 'the freeze of a run\'s lessons and its two adds', op: 'system.freezeLessons', answer: { ids: ['lesson:org:a', 'lesson:org:b'], text: 'x' },
    prepare: async () => undefined,
    call: (r, o) => r.sys.freezeLessons({ orgId: o, runId: 'run', choose: async () => ({ ids: ['lesson:org:a', 'lesson:org:b'], text: 'x' }) }),
    snapshot: tables('run_details', 'counters'),
    // The two adds, each its own transaction, errors swallowed (today's discipline): every statement of an add, by its
    // transaction's label (one upsert on Postgres, SQLite and MongoDB; the upsert and its read-back on MySQL/MariaDB).
    swallowed: (s) => s.tx?.label === 'addCounters',
  },
];

async function killEach(target: Target, path: Path, mode: 'throw' | 'throw-after'): Promise<void> {
  let r = await openSystem(target);
  await path.prepare(r, 'scratch');
  let m = r.mark();
  expect(await path.call(r, 'scratch')).toEqual(path.answer);
  const recorded = r.since(path.op, m);
  const N = recorded.length;
  expect(N).toBeGreaterThanOrEqual(path.atLeast ?? 2);
  if (path.swallowed) expect(recorded.filter(path.swallowed).length, `${path.name}: the swallowed statements are recorded`).toBeGreaterThanOrEqual(2);
  for (let n = 1; n <= N; n++) {
    const org = `${mode}-${n}`;
    await path.prepare(r, org);
    const before = await path.snapshot(r.store, org);
    r.arm({ operation: path.op, statement: n, mode: { kind: mode } });
    m = r.mark();
    const out = await path.call(r, org).then((value) => ({ value }), (error: unknown) => ({ error }));
    if (path.swallowed?.(recorded[n - 1]!)) {
      expect(out, `${path.name}: a kill at ${mode} ${n} is swallowed`).toEqual({ value: path.answer });
      await r.store.close();
      r = await openSystem(target);
      // The lessons stand; the killed add (its own transaction, rolled back after it ran too) is the one thing missing.
      const counts = (await rawRows(r.store, 'counters', { org_id: org })).map((x) => Number(x.value));
      expect(counts.every((c) => c === 1) && counts.length === 1, `counts after ${mode} ${n}: ${counts}`).toBe(true);
      continue;
    }
    expect('error' in out, `${path.name}: the kill at ${mode} ${n} fired`).toBe(true);
    expect(String((out as { error: unknown }).error)).toMatch(/injected fault/);
    await r.store.close();
    r = await openSystem(target);
    expect(await path.snapshot(r.store, org), `${path.name}: after a kill at ${mode} ${n}`).toEqual(before);
    expect(await path.call(r, org)).toEqual(path.answer);
  }
  await r.store.close();
}

eachLeg('system crash', (leg, it) => {
  for (const path of PATHS) {
    for (const mode of ['throw', 'throw-after'] as const) {
      it(`a kill at every statement of ${path.name} (${mode === 'throw' ? 'before it is sent' : 'after it ran'}) leaves nothing of its transaction; the call then succeeds`, async () => {
        if (leg.memory) return; // an in-memory database cannot be reopened; the file leg runs the same case
        await killEach(await leg.fresh(), path, mode);
      }, 300_000);
    }
  }
});
