// CAS'd runStep (audit finding: workflow had no CAS) — what's tested, on the store (0.19: a run's steps are the
// store's workflow rows; a hand-made journal is refused, so the key-value journals this file once built are gone):
// 1) TWO concurrent runs of the same run id: only ONE result is stored (the store's write-once step row), both return it
//    (multi-worker exactly-once).
// 2) while a step's row is answered, compute never runs again (replay).
// 3) records a 0.18 store holds (a plain-value step record, a plain-value retry counter) are replayed / counted after the
//    upgrade — built by the real 0.18 package and upgraded.
// 4) retry counter: the store's attempts count is read on resume.
//
// Removed here: "journal without putIfAbsent: old get+put behavior is preserved (fallback)". CHANGELOG (Unreleased): "No
// handle, journal or view can be read or written by key (K34)" and "createGnl({ journal }) no longer asks the journal for
// get/put: a journal the store did not make is refused with StorePortMissingError" — a journal with or without
// putIfAbsent is no longer a thing a run can be handed. The promise it shared with the CAS cases (a step that has its
// record never runs again) is asserted by "if a record already exists, compute never runs" below.
import { describe, it, expect, beforeAll } from 'vitest';
import { workflow, step, retry, RetryExhaustedError } from '../src/index.js';
import { InMemoryStorage, toJournal } from '../../durable/src/index.js';
import { SqliteStorage } from '../../durable/src/sqlite-storage.js';
import { scopeOf } from '../../durable/src/store-scope.js';
import { stampFormat } from '../../durable/src/format.js';
import { upgraded018 } from '../../durable/test/store-seed.js';

const STORES: Array<[string, () => any]> = [
  ['InMemoryStorage', () => new InMemoryStorage()],
  ['SqliteStorage', () => new SqliteStorage(':memory:')],
];

/** The store's row of step `<id>` of a run (its step key is `wf:<id>`), or undefined. */
async function stepRow(journal: unknown, runId: string, id: string): Promise<any> {
  const s = await scopeOf(journal, 'cas test');
  return await s.store.workflow.readStep({ ...s.at, runId, stepKey: `wf:${id}` } as never);
}

// One 0.18 world, written by the published 0.18 package and upgraded: a plain-value step record (the format before the
// `{ v }` wrapper) and two plain-value retry counters (2 attempts already consumed).
let old: { journal: any };
/** The run's options: its owner is staff (the 0.18 `:input` record names no person), so the call names staff. */
const as18 = (runId: string) => ({ runId, journal: old.journal, identity: { kind: 'staff' as const, runId } });
beforeAll(async () => {
  old = await upgraded018(async (j) => {
    for (const id of ['legacy1', 'rc2', 'rc3']) await j.put(`${id}:input`, stampFormat({ workflow: 'flow' }));
    await j.put('legacy1:wf:is', 42);
    await j.put('rc2:wf:is:attempts', 2);
    await j.put('rc3:wf:is:attempts', 2);
  });
});

describe.each(STORES)('@gnldev/workflow — CAS (multi-worker exactly-once) — %s', (_name, make) => {
  it('two concurrent runs store ONE result; the loser returns the winner\'s result', async () => {
    const journal = toJournal(make());
    let runs = 0;
    const s = step<number, { seq: number }>('is', async () => {
      runs++;
      return { seq: runs };
    });
    const wf = workflow<number>().then(s);

    const [a, b] = await Promise.all([
      wf.run(1, { runId: 'cas1', journal }),
      wf.run(1, { runId: 'cas1', journal }),
    ]);

    // Both sides may have computed (race window) but only ONE result is stored and BOTH sides return that result
    // (the loser discards its own, reads the winner's).
    expect(runs).toBe(2); // the window really opened (compute ran twice — test precondition)
    expect(a).toEqual(b); // single source of truth: both return the winner's record
    const row = await stepRow(journal, 'cas1', 'is');
    expect(row).toMatchObject({ state: 'succeeded', output: { value: a } }); // the stored record = the returned value
    // Replay: while a record exists, compute never runs.
    expect(await wf.run(1, { runId: 'cas1', journal })).toEqual(a);
    expect(runs).toBe(2);
  });

  it('if a record already exists, compute never runs', async () => {
    const journal = toJournal(make());
    let runs = 0;
    const wf = workflow<number>().then(step('is', async (n: number) => { runs++; return n * 2; }));
    expect(await wf.run(5, { runId: 'cas2', journal })).toBe(10);
    expect(await stepRow(journal, 'cas2', 'is')).toMatchObject({ state: 'succeeded', output: { value: 10 } });
    expect(await wf.run(5, { runId: 'cas2', journal })).toBe(10); // replay
    expect(runs).toBe(1);
  });

  it('retry counter: the store counts consumed attempts, and a crash-resume reads them (it does not retry again)', async () => {
    const journal = toJournal(make());
    let runs = 0;
    const failing = step('is', async () => { runs++; throw new Error(`error #${runs}`); });
    const wf = workflow<number>().then(retry(failing, { attempts: 3 }));

    await wf.run(1, { runId: 'rc1', journal }).catch(() => {});
    expect(runs).toBe(3);
    expect(await stepRow(journal, 'rc1', 'is')).toMatchObject({ attempts: 3 }); // in the store's attempts count

    await wf.run(1, { runId: 'rc1', journal }).catch(() => {});
    expect(runs).toBe(3);
  });
});

describe('@gnldev/workflow — CAS: what a 0.18 store holds, upgraded', () => {
  it('backward compatibility: a plain-value step record (no `{v}` wrapper) is replayed — compute never runs', async () => {
    expect(await stepRow(old.journal, 'legacy1', 'is'), 'the upgrade carried the record in').toMatchObject({ state: 'succeeded', output: { value: 42 } });
    let runs = 0;
    const wf = workflow<number>().then(step('is', async () => { runs++; return -1; }));
    expect(await wf.run(0, as18('legacy1'))).toBe(42);
    expect(runs).toBe(0);
  });

  it('retry counter backward compatibility: a plain-value counter record is read — 2 attempts counted, only 1 remains', async () => {
    expect(await stepRow(old.journal, 'rc2', 'is'), 'the upgrade carried the counter in').toMatchObject({ attempts: 2 });
    let runs = 0;
    const failing = step('is', async () => { runs++; throw new Error('error'); });
    const wf = workflow<number>().then(retry(failing, { attempts: 3 }));
    await wf.run(1, as18('rc2')).catch(() => {});
    expect(runs).toBe(1);
  });

  it('regression: a carried-in counter plus resumes — repeated resumes do NOT add extra attempts (bug: each resume added +1 real run)', async () => {
    expect(await stepRow(old.journal, 'rc3', 'is'), 'the upgrade carried the counter in').toMatchObject({ attempts: 2 });
    let runs = 0;
    const failing = step('is', async () => { runs++; throw new Error(`error #${runs}`); });
    const wf = workflow<number>().then(retry(failing, { attempts: 3 }));

    // "Resume 1": 2 carried + policy.attempts=3 → only 1 attempt should remain, then exhaust.
    const err1 = await wf.run(1, as18('rc3')).catch((e) => e);
    expect(err1).toBeInstanceOf(RetryExhaustedError);
    expect(runs).toBe(1); // exactly ONE additional real run

    // "Resume 2" and "Resume 3": the counter already appears exhausted — the step must NOT run again.
    const err2 = await wf.run(1, as18('rc3')).catch((e) => e);
    const err3 = await wf.run(1, as18('rc3')).catch((e) => e);
    expect(err2).toBeInstanceOf(RetryExhaustedError);
    expect(err3).toBeInstanceOf(RetryExhaustedError);
    expect(runs).toBe(1); // total still 1 after 3 resumes (would have been 3 with the bug)
    expect(await stepRow(old.journal, 'rc3', 'is')).toMatchObject({ attempts: 3 }); // 2 carried + 1 real, not growing with the resumes
  });
});
