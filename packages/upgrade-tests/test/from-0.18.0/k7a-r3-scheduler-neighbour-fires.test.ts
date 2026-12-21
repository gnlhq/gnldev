// K-7a round R3, R-C4 / R-C10 (k7a-kararlar.md "Round R3"): a trigger whose fire ids were swept walks past them by EXACT keys — no fire
// runs twice, and no fire is skipped that 0.18 would run — next to neighbour schedules whose ids extend its fire ids (`tick:6:cfg`,
// `tick:7`, `tick:8:fire`). The expected fires are 0.18's (notes-r3-<backend>.json, from the published 0.18.0 running the same script,
// generate/k7a-r3.mjs) minus the swept ones, which 0.18 runs again (R-C10).
//   C4a — the committed `r3-sched` store (organization acme): tick fired 0..5, its definition and state were lost, neighbours fired,
//         all swept by 0.18 (plain tombstones, which stay after `gnl upgrade`: R-C2); tick is scheduled again on the upgraded store.
//   C4b — an empty store: root tick fires 0..2, retention sweeps them, tick's state is lost and repaired, neighbour fires
//         `sched:tick:3:cfg:0` / `sched:tick:4:0` are born before tick's next fire: the repaired counter walks past the tombstones.
import { createRequire } from 'node:module';
import { describe, it, expect, beforeAll, vi } from 'vitest';
import * as S from '@gnldev/scheduler';
import { R, d, stop, kinds, notesOf, restore, open, upgrade, rootOf, closeAll, st, type Kind } from './support-r3.js';

vi.spyOn(console, 'warn').mockImplementation(() => {});
const fromDurable = createRequire(createRequire(import.meta.url).resolve('@gnldev/durable'));
/** test-only fault injection: the trigger's row is lost, as after a partial restore (a trigger's definition and state are one row of `gnl_triggers`). */
async function deleteTickRow(s: { kind: Kind; env: { URL: string } }): Promise<void> {
  if (s.kind === 'sqlite') {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(s.env.URL);
    try { db.prepare("DELETE FROM gnl_triggers WHERE org_id = '' AND owner_key = '' AND trigger_id = 'tick'").run(); } finally { db.close(); }
  } else if (s.kind === 'pg') {
    const c = new (fromDurable('pg').Client)({ connectionString: s.env.URL }); await c.connect();
    try { await c.query("DELETE FROM gnl_triggers WHERE org_id = '' AND owner_key = '' AND trigger_id = 'tick'"); } finally { await c.end(); }
  } else throw new Error(`no fault injection for ${s.kind}`);
}
const dups = (xs: string[]) => xs.filter((x, i) => xs.indexOf(x) !== i);

describe.each(kinds())('K-7a R-C4: a trigger next to neighbour schedules fires what 0.18 fires, never twice — %s', (kind: Kind) => {
  const notes = notesOf(kind);
  let a: { ran: string[]; statuses: string[] }; let b: { build: string[]; ran: string[]; neighbours: string[]; statuses: string[] };
  const refused = (notes.sched.sweptKeys as string[]).map((k) => k.replace(/^org:acme:/, '').slice(0, -':swept'.length));

  beforeAll(async () => {
    const s = await open(await restore(kind, 'r3-sched'));
    await upgrade(s); // `gnl upgrade`
    a = await R.schedContinue(d, S, stop, rootOf(s), 16, { storeClock: true });
    const es = await st.fresh(kind);
    const e = await open(es);
    b = await R.schedScriptB(d, S, stop, rootOf(e), { v018: false, polls: 12, loseTickState: () => deleteTickRow(es) });
    await closeAll();
  }, 600_000);

  it('C4a precondition: 0.18 fired tick 0..5 and the neighbours, and fires tick again after the loss', () => {
    expect(notes.sched.build.filter(R.isTickFire).length, JSON.stringify(notes.sched.build)).toBe(R.TICK_FIRES);
    expect(notes.sched.ran.filter(R.isTickFire).length, JSON.stringify(notes.sched.ran)).toBeGreaterThanOrEqual(8);
  });
  it('C4a: on the upgraded store no fire runs twice — not within the current code, and not a fire 0.18 already ran', () => {
    expect(dups(a.ran), 'fire ids run twice').toEqual([]);
    expect(a.ran.filter((id) => notes.sched.build.includes(id)), 'fire ids 0.18 ran (and swept) that ran again').toEqual([]);
    expect(a.statuses.filter((x) => x.endsWith('=failed')), 'triggers failed').toEqual([]);
  });
  it("C4a (R-C10): the fires after the upgrade are 0.18's fires minus the swept ones — none skipped", () => {
    const expected = (notes.sched.ran as string[]).filter(R.isTickFire).filter((id) => !refused.includes(id));
    const k = Math.min(expected.length, 4);
    expect(k, JSON.stringify(expected)).toBeGreaterThanOrEqual(2);
    expect(a.ran.filter(R.isTickFire).slice(0, k), `0.18 fires ${JSON.stringify(notes.sched.ran.filter(R.isTickFire))}, swept by 0.18: ${JSON.stringify(refused.filter(R.isTickFire))}`).toEqual(expected.slice(0, k));
  });
  it('C4b precondition: both versions birthed the neighbour fires and fired tick 0..2', () => {
    for (const r of [notes.schedB, b]) {
      expect(r.build).toEqual(['sched:tick:0', 'sched:tick:1', 'sched:tick:2']);
      expect(r.neighbours).toEqual(['sched:tick:3:cfg:0=ran', 'sched:tick:4:0=ran']);
    }
  });
  it("C4b: no fire runs twice, and the fires are 0.18's — the repaired counter walks past the swept ones and skips no neighbour's number", () => {
    expect(dups(b.ran)).toEqual([]);
    expect(b.ran.filter((id) => b.build.includes(id)), 'swept fire ids that ran again').toEqual([]);
    expect(b.statuses.filter((x) => x.endsWith('=failed'))).toEqual([]);
    const expected = (notes.schedB.ran as string[]).filter(R.isTickFire).filter((id) => !b.build.includes(id));
    const k = Math.min(expected.length, 4);
    expect(k).toBeGreaterThanOrEqual(2);
    expect(b.ran.filter(R.isTickFire).slice(0, k), `0.18 fires ${JSON.stringify(notes.schedB.ran)}`).toEqual(expected.slice(0, k));
  });
});
