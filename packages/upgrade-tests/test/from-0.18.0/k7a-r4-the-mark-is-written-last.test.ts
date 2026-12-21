// K-7a round R4, R-D1 (k7a-kararlar.md "Round R4"; finding 3 of k7a-dogrulama-4.md, mutation M4): the `run-tombstones` step writes its
// mark (`run_tombstones_current`) LAST. The mark is what the store's gate reads ("is this store served?") and what a plain
// `gnl upgrade` reads ("is the step due?"); written before the tombstones, a SIGKILL half-way leaves a store that serves and a
// step that is not due, so 0.18's refused ids run again and a plain `gnl upgrade` never repairs it (measured on mutant M4: 129 ids
// run again after a kill at the 60th write; the SIGKILL test of R3 re-ran the step BY NAME, which always runs, and asked nothing in between).
//
// The store is the committed `r3-world` (written by the published 0.18.0). A real process of the current code (upgrade-proc.mjs) runs
// the upgrade and is SIGKILLed before or after each of its writes (counted at the driver). Two matrices: the step by name
// (`--only run-tombstones`) and a plain `storage.upgrade()` (every due step). After EACH kill and BEFORE anything re-runs:
//   1. the mark is there only if every tombstone is (the mark is last);
//   2. while the mark is absent the store refuses service: a birth of a fresh id and of a swept id answers `UpgradeRequiredError`,
//      runs nothing, and writes nothing;
//   3. a PLAIN `storage.upgrade()` treats the step as due, runs it, and finishes — the store is the one an uninterrupted upgrade leaves;
//   4. afterwards every id 0.18 refused is refused (`RunSweptError`), and no side effect runs a second time.
import { describe, it, expect, beforeAll } from 'vitest';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { R, d, stop, kinds, notesOf, restore, open, dump, upgrade, rootOf, closeAll, mismatches, st, storeRows, type Kind, type Store, type Answer } from './support-r3.js';

// Today's upgrade (CHANGELOG "Breaking — upgrading from 0.18"): the step is `legacy-tombstones`, one of the upgrade's steps, and 0.18's
// meta mark `run_tombstones_current` is not written — "a database holding 0.18's tables is refused (`StoreUpgradeRequiredError`)
// until `gnl upgrade` carries it in place". So "the mark" of R-D1 is the store's own answer that the upgrade is done: a dry run
// finds no step pending. The promises stay: done only when every tombstone row is there; until done no service, nothing run,
// nothing written; a plain upgrade finds the work due and finishes it; afterwards every id 0.18 refused is refused.
async function doneOf(s: any): Promise<boolean> {
  return (await s.upgrade({ dryRun: true })).steps.every((x: any) => !x.pending);
}
const STEP = 'legacy-tombstones';
const REFUSED = 'StoreUpgradeRequiredError';
const sortedText = (rows: Array<Record<string, unknown>>) => JSON.stringify(rows.map((r) => JSON.stringify(r)).sort());

const PROC = fileURLToPath(new URL('./upgrade-proc.mjs', import.meta.url));
function upgradeProcess(s: Store, crash: string | undefined, plain: boolean): Promise<{ out: string; signal: string | null }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ['--no-warnings', PROC], { env: { ...process.env, ...s.env, ...(plain ? { PLAIN: '1' } : {}), ...(crash ? { CRASH: crash } : {}) } });
    let out = '';
    c.stdout.on('data', (b) => (out += b)); c.stderr.on('data', (b) => (out += b));
    const t = setTimeout(() => c.kill('SIGKILL'), 180_000);
    c.on('close', (_code, signal) => { clearTimeout(t); resolve({ out, signal }); });
  });
}
/** Postgres copies one template at a time. */
let copying: Promise<unknown> = Promise.resolve();
const copyOne = (from: Store): Promise<Store> => { const p = copying.then(() => st.copy(from)); copying = p.catch(() => undefined); return p as Promise<Store>; };
async function pmap<T>(xs: T[], limit: number, f: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: limit }, async () => { while (i < xs.length) await f(xs[i++]!); }));
}
const req = createRequire(createRequire(import.meta.url).resolve('@gnldev/durable'));
/** How many rows the store's `run_tombstones` table holds: the tombstones are the store's rows, not journal keys. */
async function tombstoneRows(s: Store): Promise<number> {
  if (s.kind === 'sqlite') {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
    const db = new DatabaseSync(s.env.URL);
    try { return Number((db.prepare('SELECT COUNT(*) AS n FROM gnl_run_tombstones').get() as { n: number | bigint }).n); } catch { return 0; } finally { db.close(); }
  }
  const c = new (req('pg').Client)({ connectionString: s.env.URL }); await c.connect();
  try { return Number((await c.query('SELECT COUNT(*)::int AS n FROM gnl_run_tombstones')).rows[0].n); } catch { return 0; } finally { await c.end(); }
}
/** The rows an upgrade leaves, as comparable text: the step's own rows exactly; `thread:records:v1` (another step's mark, stamped with the clock) by presence only. */
const comparable = (rows: Record<string, string>) => JSON.stringify(Object.keys(rows).sort().map((k) => [k, k === 'thread:records:v1' ? '(present)' : rows[k]]));

describe.each(kinds().flatMap((k) => [[k, false], [k, true]] as Array<[Kind, boolean]>))('K-7a R-D1: SIGKILL at every write, then BEFORE any re-run the store refuses and a plain upgrade finishes — %s, plain upgrade killed: %s', (kind: Kind, plain: boolean) => {
  const v018: Record<string, Answer> = notesOf(kind).world.answers;
  const refusedIds = Object.entries(v018).filter(([, a]) => a.outcome === 'RunSweptError').map(([t]) => t);
  let writes = 0; let killed = 0; let withoutMark = 0;
  const markEarly: string[] = []; const notRefusing: string[] = []; const notDue: string[] = []; const notFinished: string[] = []; const notRefused: string[] = []; const twice: string[] = [];

  beforeAll(async () => {
    const template = await restore(kind, 'r3-world');
    const r = await copyOne(template);
    const s = await open(r);
    await upgrade(s); const ref = await dump(s); // the reference: an uninterrupted plain upgrade
    const expectedTombstones = await tombstoneRows(r); // the reference upgrade's tombstone rows on the store
    const refTombs = sortedText(await storeRows(r, 'run_tombstones'));
    const refDone = await doneOf(s);
    await closeAll(); await r.drop();
    if (!refDone) throw new Error('the reference upgrade left a step pending');
    const dry = await copyOne(template);
    const run = await upgradeProcess(dry, undefined, plain);
    if (!/DONE/.test(run.out)) throw new Error(`the upgrade process did not finish: ${run.out.slice(-1500)}`);
    writes = (run.out.match(/^STMT /gm) ?? []).length;
    await dry.drop();
    const points: string[] = [];
    for (let k = 1; k <= writes; k++) points.push(`${k}:before`, `${k}:after`);
    await pmap(points, 4, async (p) => {
      const place = await copyOne(template);
      const opened: any[] = [];
      try {
        const res = await upgradeProcess(place, p, plain);
        if (res.signal === 'SIGKILL') killed++;
        const s2 = await open(place); opened.push(s2);
        const mid = await dump(s2);
        const midTombs = sortedText(await storeRows(place, 'run_tombstones'));
        const done = await doneOf(s2);
        // 1. the mark is last
        const present = await tombstoneRows(place);
        if (done && present < expectedTombstones) markEarly.push(`${p}: done, ${expectedTombstones - present} store tombstones missing`);
        // 2. no mark, no service
        if (!done) {
          withoutMark++;
          const { call } = R.rig(d, stop);
          const answers = [await call(rootOf(s2), '', `r4-fresh-${p.replace(':', '-')}`), await call(rootOf(s2), '', 'a')];
          if (answers.some((a) => a.outcome !== REFUSED || a.effects !== 0)) notRefusing.push(`${p}: ${answers.map((a) => `${a.outcome}+${a.effects}`).join(', ')}`);
          const after = await dump(s2);
          if (comparable(after.rows) !== comparable(mid.rows)) notRefusing.push(`${p}: the refused births wrote 0.18 rows`);
          if (sortedText(await storeRows(place, 'run_tombstones')) !== midTombs) notRefusing.push(`${p}: the refused births wrote tombstone rows`);
          // 3. a plain upgrade sees work due: the tombstone step itself while its rows are not all there
          const dryRun = await s2.upgrade({ dryRun: true });
          const step = dryRun.steps.find((x: any) => x.name === STEP);
          if (present < expectedTombstones && step?.pending !== true) notDue.push(`${p}: ${present}/${expectedTombstones} tombstone rows, a plain upgrade says ${STEP} pending=${step?.pending}`);
        }
        // 3. ... runs it, and finishes
        const dueBefore = !done && present < expectedTombstones;
        const report = await s2.upgrade();
        const step = report.steps.find((x: any) => x.name === STEP);
        if (dueBefore && step?.ran !== true) notFinished.push(`${p}: a plain upgrade did not run ${STEP} (ran=${step?.ran})`);
        if (!(await doneOf(s2))) notFinished.push(`${p}: a plain upgrade left a step pending`);
        const fin = await dump(s2);
        if ((await tombstoneRows(place)) !== expectedTombstones) notFinished.push(`${p}: ${await tombstoneRows(place)} store tombstones, expected ${expectedTombstones}`);
        if (sortedText(await storeRows(place, 'run_tombstones')) !== refTombs) notFinished.push(`${p}: the tombstone rows differ from an uninterrupted upgrade's`);
        if (comparable(fin.rows) !== comparable(ref.rows)) {
          const differ = Object.keys(ref.rows).filter((k) => fin.rows[k] !== ref.rows[k] && k !== 'thread:records:v1');
          const extra = Object.keys(fin.rows).filter((k) => !(k in ref.rows));
          notFinished.push(`${p}: differ ${JSON.stringify(differ.slice(0, 3))}, extra ${JSON.stringify(extra.slice(0, 3))}`);
        }
        // 4. every id 0.18 refused is refused; no effect twice
        const { call } = R.rig(d, stop);
        const now: Record<string, Answer> = {};
        for (const t of refusedIds) { const [sc, ...rest] = t.split('/'); const id = rest.join('/'); now[t] = await call(rootOf(s2), sc!, id, 'go'); }
        const bad = mismatches(v018, now, 'tombstone').filter((m) => refusedIds.some((t) => m.startsWith(`${t}:`)));
        if (bad.length) notRefused.push(`${p}: ${bad.length} (${bad.slice(0, 2).join('; ')})`);
        const ran = refusedIds.filter((t) => now[t]!.effects > 0);
        if (ran.length) twice.push(`${p}: ${ran.slice(0, 3).join(', ')}`);
      } finally {
        for (const x of opened) await x.close().catch(() => undefined);
        await place.drop();
      }
    });
  }, 3_600_000);

  it('the matrix is real: the process writes, every point was killed by SIGKILL, and most of them left the mark absent', () => {
    expect(refusedIds.length, 'ids 0.18 refused with a tombstone (the notes of the fixture)').toBeGreaterThanOrEqual(34);
    expect(writes, 'writes of the upgrade process').toBeGreaterThan(0);
    expect(killed, `points killed (of ${2 * writes})`).toBe(2 * writes);
    expect(withoutMark, 'points after which the mark is absent (the interesting ones)').toBeGreaterThan(writes / 2);
  });
  it('R-D1.1: the mark is written last — wherever the process was killed, a mark that is there means every tombstone is there', () => {
    expect(markEarly).toEqual([]);
  });
  it('R-D1.2: while the mark is absent the store refuses service (UpgradeRequiredError), runs nothing and writes nothing', () => {
    expect(notRefusing).toEqual([]);
  });
  it('R-D1.3: before any re-run a plain `storage.upgrade()` finds the step due, runs it, and leaves the store an uninterrupted upgrade leaves', () => {
    expect(notDue).toEqual([]);
    expect(notFinished).toEqual([]);
  });
  it('R-D1.4: afterwards every id 0.18 refused is refused with RunSweptError, and no side effect runs twice', () => {
    expect(notRefused).toEqual([]);
    expect(twice).toEqual([]);
  });
});
