// THE UPGRADE OF A RUN'S OUTCOME RECORD AND ITS MODEL CLAIMS (plan A15 remainder; design §9g.1 (4) and (7), §8 "write a
// run's outcome"; the owner's test policy: one test per record SHAPE): a 0.18 store written through today's own journal
// and outcome writers, upgraded, read back through the new store and compared with today's answer on the same file.
// Then a kill at every statement of `legacy-runs` resumes to the same rows. SQLite.
import { describe, expect, it } from 'vitest';
import { stampFormat } from '../../../src/format.js';
import { runKeys } from '../../../src/journal.js';
import { legacy018 } from '../../legacy-018.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { faultSeams } from '../faults.js';
import { checksumOf, cloneFile, DatabaseSync, openNew, sqliteOptions, write018 } from './fixture.js';

const HASH = { a: '4ba84ade5a48a61b', b: 'd9faff5233e72c41', c: '1a87a6bfaec503b2' };
const claim = (runId: string, n: number) => runKeys.proc(runId, `__gnl_model_claim:${n}`);

/** 0.18's own outcome writers and reader (the published 0.18.0 `outcome.js`): today's no longer write a journal key. */
const outcome018 = async () => (await (await legacy018()).load('durable', 'outcome.js')) as { runStarted: any; runSucceeded: any; runFailed: any; readRunOutcome: any };

const world = () => write018(async (j) => {
  const { runStarted, runSucceeded, runFailed } = await outcome018();
  // A completed run: an answered model step with its settled claim, and a verdict with the attempt's start.
  await j.put('r-ok:input', stampFormat({ prompt: 'p' }));
  await runStarted(j, 'r-ok', 1_000_000, 999_990);
  await j.put(claim('r-ok', 0), { status: 'succeeded', startedAt: 1_000_100, reqHash: HASH.a });
  await j.put('r-ok:model:0', { usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } });
  await runSucceeded(j, 'r-ok', 1_000_500, 999_990);
  // A failed run: the verdict carries today's error fields; its claim settled `failed`, no model record.
  await j.put('r-bad:input', stampFormat({ prompt: 'p' }));
  const err = Object.assign(new Error('rate limited'), { name: 'APICallError', statusCode: 429, url: 'https://x.test/v1', responseBody: '{"e":1}' });
  await j.put(claim('r-bad', 0), { status: 'failed', startedAt: 2_000_100, reqHash: HASH.b });
  await runFailed(j, 'r-bad', err, 2_000_500, 1_999_990);
  // A run killed mid-step: only the start marker, and a `running` claim carrying its holder stamp and no hash.
  await j.put('r-live:input', stampFormat({ prompt: 'p' }));
  await runStarted(j, 'r-live', 3_000_000);
  await j.put(claim('r-live', 0), { status: 'running', startedAt: 3_000_100, proc: 'p-1', hold: 'h-1' });
  // An organization's run.
  await j.put('org:acme:r-o:input', stampFormat({ prompt: 'p' }));
  await j.put(claim('org:acme:r-o', 0), { status: 'succeeded', startedAt: 4_000_100, reqHash: HASH.c });
  await j.put('org:acme:r-o:model:0', { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
  await runSucceeded(j, 'org:acme:r-o', 4_000_500);
});

function rows(path: string, sql: string, ...p: unknown[]): Array<Record<string, any>> {
  const db = new DatabaseSync(path);
  try { return db.prepare(sql).all(...(p as never[])) as never; } finally { db.close(); }
}

describe('the upgrade from 0.18: a run\'s outcome record and model claims (SQLite)', () => {
  it('`<run>:outcome` reads through the new store as today\'s readRunOutcome answered, error fields included', async () => {
    const path = await world();
    const old = await legacy018();
    const st = new old.SqliteStorage(path);
    const j = old.toJournal(st.runs);
    const { readRunOutcome } = await outcome018();
    const runs = ['r-ok', 'r-bad', 'r-live', 'org:acme:r-o'];
    const was = await Promise.all(runs.map((r) => readRunOutcome(j, r)));
    await st.close();
    expect(was.map((x) => x?.status)).toEqual(['completed', 'failed', 'running', 'completed']);
    expect(was[1]).toMatchObject({ error: 'rate limited', errorName: 'APICallError' });
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    expect((report.steps.find((x) => x.step === 'legacy-runs')!.detail as { deferred: object }).deferred).toEqual({});
    const s = await openNew(path);
    for (const [i, r] of runs.entries()) {
      const [orgId, runId] = r.startsWith('org:acme:') ? ['acme', r.slice('org:acme:'.length)] : ['', r];
      expect(await s.reads.readRunOutcome({ orgId, runId }), r).toEqual(was[i]);
    }
  });

  it('`proc:__gnl_model_claim:<n>` is the step\'s claim columns: the hash, the state, the holder; an unanswered claim is a step row with no record', async () => {
    const path = await world();
    const old = await legacy018();
    const st = new old.SqliteStorage(path);
    const j = old.toJournal(st.runs);
    const was = {
      ok: await j.get<any>(claim('r-ok', 0)), bad: await j.get<any>(claim('r-bad', 0)), live: await j.get<any>(claim('r-live', 0)), org: await j.get<any>(claim('org:acme:r-o', 0)),
    };
    await st.close();
    await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    const read = (orgId: string, runId: string) => s.steps.readModelStep({ orgId, runId, step: 0 });
    expect(await read('', 'r-ok')).toMatchObject({ state: was.ok.status, reqHash: was.ok.reqHash, partial: false });
    expect(await read('', 'r-ok')).toHaveProperty('record');
    expect(await read('acme', 'r-o')).toMatchObject({ state: was.org.status, reqHash: was.org.reqHash });
    // Unanswered: no record, as today's `readStep` of a model key with no `:model:<n>` record (the engine runs it again).
    const bad = await read('', 'r-bad');
    expect(bad).toMatchObject({ state: was.bad.status, reqHash: was.bad.reqHash });
    expect(bad).not.toHaveProperty('record');
    const live = await read('', 'r-live');
    expect(live).toMatchObject({ state: was.live.status, holdId: was.live.hold });
    expect(live).not.toHaveProperty('reqHash');
    expect(live).not.toHaveProperty('record');
    expect(rows(path, `SELECT holder_process_id, ord, seq FROM gnl_steps WHERE owner_id = 'r-live'`)).toEqual([{ holder_process_id: was.live.proc, ord: null, seq: 0 }]);
    // `readRun` lists only answered steps: the unanswered claims add no entry.
    expect(rows(path, `SELECT count(*) AS n FROM gnl_steps WHERE owner_id IN ('r-bad', 'r-live') AND payload IS NOT NULL`)).toEqual([{ n: 0 }]);
  });

  it('a kill at every statement of legacy-runs resumes to the same rows', async () => {
    const TABLES = ['runs', 'run_details', 'steps'];
    const source = await world();
    const clean = cloneFile(source);
    const f0 = faultSeams();
    await upgradeFrom018({ store: sqliteOptions(clean, { seams: { faults: f0.seams } }) });
    const want = checksumOf(clean, TABLES);
    const n = f0.statements.filter((x) => x.operation === 'upgrade.legacy-runs').length;
    expect(n).toBeGreaterThan(0);
    for (let k = 1; k <= n; k++) {
      const path = cloneFile(source);
      const f = faultSeams([{ operation: 'upgrade.legacy-runs', statement: k, mode: { kind: 'throw' } }]);
      await expect(upgradeFrom018({ store: sqliteOptions(path, { seams: { faults: f.seams } }) })).rejects.toThrow();
      await upgradeFrom018({ store: sqliteOptions(path) });
      expect(checksumOf(path, TABLES), `legacy-runs: kill at ${k}`).toEqual(want);
    }
  }, 600_000);
});
