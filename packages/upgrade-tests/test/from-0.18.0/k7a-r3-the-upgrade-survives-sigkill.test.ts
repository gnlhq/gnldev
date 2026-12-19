// K-7a round R3, R-C2 (k7a-kararlar.md "Round R3"; finding 2 of k7a-dogrulama-3.md): the upgrade deletes nothing, so a SIGKILL at ANY
// write of `gnl upgrade --only run-tombstones` leaves every record where it was, and running it again finishes the conversion: the
// final store is the one an uninterrupted upgrade leaves.
//
// The store is the committed `r3-world` (written by the published 0.18.0: the 34 swept ids, `q` with `q:swept2` / `q:sweptlog` born
// after its sweep, live and finished neighbours). A process of the current code (upgrade-proc.mjs) runs the step and is SIGKILLed
// before or after its n-th write; each point gets its own copy of the 0.18 store (SQLite file copy, Postgres TEMPLATE).
// MEASURED on tip 73398499 (verifier, SQLite): from write 5 on, `q:swept2` and `q:sweptlog` lose their records and run again.
import { describe, it, expect, beforeAll } from 'vitest';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { kinds, restore, open, dump, upgrade, closeAll, st, type Kind, type Store } from './support-r3.js';

const PROC = fileURLToPath(new URL('./upgrade-proc.mjs', import.meta.url));
function upgradeProcess(s: Store, crash?: string): Promise<{ out: string; signal: string | null }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ['--no-warnings', PROC], { env: { ...process.env, ...s.env, ...(crash ? { CRASH: crash } : {}) } });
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

describe.each(kinds())('K-7a R-C2: SIGKILL at every write of the upgrade from 0.18.0, then the upgrade again — %s', (kind: Kind) => {
  let writes = 0; let killed = 0;
  const liveLost: string[] = []; const plainLost: string[] = []; const changedAt: string[] = []; const finalDiff: string[] = [];

  beforeAll(async () => {
    const template = await restore(kind, 'r3-world');
    const r = await copyOne(template);
    const s = await open(r);
    const pre = await dump(s); await upgrade(s, true); const ref = await dump(s);
    await closeAll(); await r.drop();
    const dry = await copyOne(template);
    const run = await upgradeProcess(dry);
    if (!/DONE/.test(run.out)) throw new Error(`the upgrade process did not finish: ${run.out.slice(-1500)}`);
    writes = (run.out.match(/^STMT /gm) ?? []).length;
    await dry.drop();
    const points: string[] = [];
    for (let k = 1; k <= writes; k++) points.push(`${k}:before`, `${k}:after`);
    await pmap(points, 4, async (p) => {
      const place = await copyOne(template);
      const opened: any[] = [];
      try {
        const res = await upgradeProcess(place, p);
        if (res.signal === 'SIGKILL') killed++;
        const s2 = await open(place); opened.push(s2);
        const mid = await dump(s2);
        const lost = Object.keys(pre.rows).filter((k) => !(k in mid.rows));
        const live = lost.filter((k) => !k.endsWith(':swept'));
        const plain = lost.filter((k) => k.endsWith(':swept'));
        const changed = Object.keys(pre.rows).filter((k) => k in mid.rows && mid.rows[k] !== pre.rows[k]);
        if (live.length) liveLost.push(`${p}: ${live.length} (${live.slice(0, 3).join(', ')}${live.length > 3 ? ', …' : ''})`);
        if (plain.length) plainLost.push(`${p}: ${plain.length} (${plain.slice(0, 4).join(', ')}${plain.length > 4 ? ', …' : ''})`);
        if (changed.length) changedAt.push(`${p}: ${changed.slice(0, 6).join(', ')}`);
        await upgrade(s2, true);
        const fin = await dump(s2);
        const missing = Object.keys(ref.rows).filter((k) => !(k in fin.rows));
        const extra = Object.keys(fin.rows).filter((k) => !(k in ref.rows));
        const differ = Object.keys(ref.rows).filter((k) => k in fin.rows && fin.rows[k] !== ref.rows[k]);
        if (missing.length || extra.length || differ.length || fin.marker !== ref.marker) {
          finalDiff.push(`${p}: missing ${JSON.stringify(missing.slice(0, 4))}, extra ${JSON.stringify(extra.slice(0, 4))}, differ ${JSON.stringify(differ.slice(0, 4))}, marker ${fin.marker}/${ref.marker}`);
        }
      } finally {
        for (const x of opened) await x.close().catch(() => undefined);
        await place.drop();
      }
    });
  }, 1_800_000);

  it('the matrix is real: the step writes, and every point was killed by SIGKILL', () => {
    expect(writes, 'writes the upgrade step makes on the 0.18 world').toBeGreaterThan(0);
    expect(killed, `points killed (of ${2 * writes})`).toBe(2 * writes);
  });
  it('R-C2: wherever the upgrade is killed, no record of a run is lost (a live run starting with a swept id, `q:swept2`, included)', () => {
    expect(liveLost, `kill points (of ${2 * writes}) after which run records other than 0.18 tombstones are gone`).toEqual([]);
  });
  it('R-C2: wherever the upgrade is killed, no 0.18 tombstone key is gone and no record is changed (the upgrade deletes nothing)', () => {
    expect(plainLost, `kill points (of ${2 * writes}) after which 0.18 tombstone keys are gone`).toEqual([]);
    expect(changedAt, 'kill points after which a 0.18 record holds another value').toEqual([]);
  });
  it('R-C2: the upgrade run again after any kill leaves exactly the store an uninterrupted upgrade leaves', () => {
    expect(finalDiff, `kill points (of ${2 * writes})`).toEqual([]);
  });
});
