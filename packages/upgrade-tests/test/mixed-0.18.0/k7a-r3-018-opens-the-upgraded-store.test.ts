// A 0.18.0 process on a store this version upgraded (K-7a R-C2, restated). CHANGELOG ("Breaking — upgrading from 0.18"): "The upgrade
// order: stop every 0.18 process, run `gnl upgrade`, then start the new version; running 0.18 and the new version side by side on one
// store is not supported", and "An earlier version writing after the upgrade is not supported. ... the records such a process would
// still write (`thread:<id>:owner`, `<runId>:input`) are not read by this version". So the promise is no longer "0.18 still answers
// as before" but: a 0.18 process cannot silently write into an upgraded store — it is refused or fails loudly before it writes, and
// every row of the upgraded store is what the upgrade left. What it may leave is harmless to this version (store/upgrade/stray.ts of
// @gnldev/durable; k7a-r5 and stray-018.test.ts hold that): tables of 0.18's own, EMPTY, where its boot's list ran before the refusal
// (MySQL, MariaDB, MongoDB), and on MongoDB its index on `gnl_runs`. The 0.18.0 side is a child process (generate/run-0.18.0-r3.mjs) running
// the published 0.18.0 from GNL_018_ROOT (node generate/load-0.18.0.mjs <dir>); skipped without it. The store is the committed
// `r3-world`; the probes are every id 0.18 was asked when it wrote the fixture (notes-r3-<backend>.json).
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { R, kinds, notesOf, restore, open, upgrade, closeAll, mongoIndexes, wholeStore, wholeStoreName, type Kind, type Answer } from '../from-0.18.0/support-r3.js';

const ROOT_018 = process.env.GNL_018_ROOT;
const CHILD = fileURLToPath(new URL('../../generate/run-0.18.0-r3.mjs', import.meta.url));
/** Every table of 0.18.0's boot list that a store of this version may not hold: no other name may appear. */
const OF_018 = [
  'gnl_cache', 'gnl_messages', 'gnl_message_batches', 'gnl_observations', 'gnl_working_memory', 'gnl_vectors',
  'gnl_meta', 'gnl_run_journal', 'gnl_work_log', 'gnl_work_seq', 'gnl_work_kv', 'gnl_work_ready', 'gnl_work_ready_lane', 'gnl_seq', 'gnl_locks', 'gnl_liveness_users',
];

describe.skipIf(!ROOT_018).each(kinds(true))('K-7a R-C2: a 0.18.0 process on the upgraded store fails loudly and changes no row — %s', (kind: Kind) => {
  it('a 0.18.0 process asked every id is refused before it writes: no answer, no side effect, every row of the store unchanged', async () => {
    const v018: Record<string, Answer> = notesOf(kind).world.answers;
    const ids = R.PROBES.map(([s, id]: string[]) => R.tag(s, id));
    expect(Object.keys(v018).length, 'the probes 0.18 answered when it wrote the fixture').toBeGreaterThan(0);
    const store = await restore(kind, 'r3-world');
    const report = await upgrade(await open(store));
    await closeAll();
    expect(report.steps.filter((x: any) => x.pending && !x.ran).map((x: any) => x.name), 'the upgrade finished').toEqual([]);
    const before = JSON.parse(await wholeStore(store)) as Record<string, string[]>;
    const indexes = await mongoIndexes(store);
    expect(Object.values(before).flat().length, 'the upgraded store holds rows').toBeGreaterThan(100);
    const r = spawnSync(process.execPath, ['--no-warnings', CHILD], { encoding: 'utf8', env: { ...process.env, GNL_018_ROOT: ROOT_018, ACTION: 'probe', SET: 'world', IDS: JSON.stringify(ids), ...store.env } });
    const said = `${r.stdout.slice(-500)}${r.stderr.slice(-1500)}`;
    const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT '));
    // Loudly: the process ends with an error, and never reaches an answer (a RESULT line is the probe having run its births).
    expect(line, `the 0.18.0 process answered on the upgraded store: ${said}`).toBeUndefined();
    expect(r.status, `the 0.18.0 process exited cleanly: ${said}`).not.toBe(0);
    expect(r.stderr + r.stdout, 'the failure names the store').toMatch(/@gnldev\/durable/);
    const now = JSON.parse(await wholeStore(store)) as Record<string, string[]>;
    const added = Object.keys(now).filter((t) => !(t in before));
    expect(Object.fromEntries(Object.keys(before).map((t) => [t, now[t]])), 'the 0.18.0 process changed a row, or dropped a table').toEqual(before);
    expect(added.filter((t) => !OF_018.some((x) => t === wholeStoreName(kind, x))), 'a table it added that is not one of 0.18\'s own').toEqual([]);
    expect(added.filter((t) => now[t]!.length > 0), 'a table it added that holds a row').toEqual([]);
    if (kind === 'sqlite' || kind === 'pg') expect(added, 'refused before its first CREATE TABLE').toEqual([]);
    const foreign = (await mongoIndexes(store)).filter((i) => !indexes.includes(i) && !added.some((t) => i.startsWith(`${t}.`)));
    expect(foreign.filter((i) => i !== 'gnl_runs.gnl_runs_updated'), 'an index it added on a table of this version').toEqual([]);
  }, 300_000);
});
