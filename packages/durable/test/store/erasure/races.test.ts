// THE PROMISE end to end (plan A13; kararlar-ek 28 Nov: "after an erasure completes, racing admissions included, no
// run of the person remains, on MongoDB as on SQL"), with THE INTERLEAVING STEPPER: an admission of the person against
// the erasure at EVERY statement of both, each way round; and two erasures of one person at once (§4.1 item 14). The
// invariant after both: a run of hers exists only with a `subjects` row of hers (a NEW LIFE admitted after the
// erasure's last transaction), and the erasure's receipt exists. Then: a kill at EVERY statement of the erasure and of
// the purge (N from a recorded run), the call again finishing with the same end state.
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import { user } from '../../../src/contract/identity.js';
import { stepAt } from '../stepper.js';
import type { StatementRecord } from '../faults.js';
import type { Leg, Target } from '../harness.js';
import { O, countRows, dumpHits, eachLeg, openErasure, runOf, seedPerson } from './fixture.js';
import { clearData } from '../reset.js';

const ANN = 'zed7ann';
const admitAnn = (s: Store, runId: string) => s.admission.admit({ orgId: O, runId, caller: user(ANN), kind: 'agent', startedBy: 'direct', entityName: 'helper', threadId: `${ANN}-thread` } as never);

/** THE PROMISE: no run of hers without a `subjects` row of hers (a new life), and her receipt. */
async function promiseHolds(s: Store): Promise<void> {
  const runs = await countRows(s, 'runs', { org_id: O, subject_id: ANN });
  const life = await countRows(s, 'subjects', { org_id: O, subject_id: ANN });
  if (runs > 0) expect(life).toBe(1);
  expect(await countRows(s, 'erasures', { org_id: O })).toBeGreaterThanOrEqual(1);
}

/** The distinct (operation, statement) pairs a call sent, in order. */
function pairsOf(st: readonly StatementRecord[]): Array<{ operation: string; n: number }> {
  const seen = new Set<string>();
  const out: Array<{ operation: string; n: number }> = [];
  for (const x of st) { const k = `${x.operation}#${x.n}`; if (!seen.has(k)) { seen.add(k); out.push({ operation: x.operation, n: x.n }); } }
  return out;
}

/** How many iterations of a cell run at once on a server. */
const LANES = 4;

/**
 * The iterations of a cell (a hold or a kill at each statement), LANES AT ONCE on a server: each lane a database of
 * its own, reused by its iterations, which empty it first (`clearData`), so every iteration starts from the state of
 * the first; every iteration still runs, each on a store of its own, whose fault seams count and fire on its own
 * statements only. An iteration is mostly round trips to the server, so the lanes overlap. SQLite runs one lane (its
 * statements run in this process). A failure stops every lane before its next iteration, and is the cell's.
 */
async function inLanes<T>(leg: Leg, items: readonly T[], iteration: (t: Target, item: T) => Promise<void>): Promise<void> {
  const lanes = leg.name.startsWith('sqlite') ? 1 : Math.min(LANES, items.length);
  let failed = false;
  const ends = await Promise.allSettled(Array.from({ length: lanes }, async (_, w) => {
    const t = await leg.fresh();
    for (let i = w; i < items.length && !failed; i += lanes) {
      try { await iteration(t, items[i]!); } catch (e) { failed = true; throw e; }
    }
  }));
  const bad = ends.find((x): x is PromiseRejectedResult => x.status === 'rejected');
  if (bad) throw bad.reason;
}

eachLeg('erasure: races and kills', (leg, it) => {
  it('THE PROMISE: an admission of the person held at every statement of the erasure, and the erasure held at every statement of the admission', async () => {
    // The statements of each, from a recorded run.
    const rec = await openErasure(await leg.fresh());
    await runOf(rec.store, O, `${ANN}-old`, ANN, `${ANN}-thread`);
    const m0 = rec.statements.length;
    await admitAnn(rec.store, `${ANN}-probe`);
    const admitN = rec.statements.slice(m0).filter((x) => x.operation === 'admission.admit').length;
    const m1 = rec.statements.length;
    await rec.store.erasure.eraseSubject({ orgId: O, subjectId: ANN });
    const eraseN = rec.statements.slice(m1).filter((x) => x.operation === 'erasure.eraseSubject').length;
    await rec.store.close();
    expect(admitN).toBeGreaterThan(2);
    expect(eraseN).toBeGreaterThan(5);
    const holds = [
      ...Array.from({ length: eraseN }, (_, i) => ({ held: 'erasure.eraseSubject', n: i + 1 })),
      ...Array.from({ length: admitN }, (_, i) => ({ held: 'admission.admit', n: i + 1 })),
    ];
    await inLanes(leg, holds, async (t, { held, n }) => {
      const f = await openErasure(t);
      await clearData(f.store);
      await runOf(f.store, O, `${ANN}-old`, ANN, `${ANN}-thread`);
      if (held === 'erasure.eraseSubject') {
        const out = await stepAt(f as never, held, n, () => f.store.erasure.eraseSubject({ orgId: O, subjectId: ANN }), () => admitAnn(f.store, `${ANN}-new`));
        expect(out.first.status, `erasure held at ${n}: ${String((out.first as PromiseRejectedResult).reason)}`).toBe('fulfilled');
      } else {
        const out = await stepAt(f as never, held, n, () => admitAnn(f.store, `${ANN}-new`), () => f.store.erasure.eraseSubject({ orgId: O, subjectId: ANN }));
        expect(out.second.status, `admission held at ${n}: ${String((out.second as PromiseRejectedResult).reason)}`).toBe('fulfilled');
      }
      await promiseHolds(f.store);
      await f.store.close();
    });
  }, 600_000);

  it('two erasures of one person at once: both end, one receipt, nothing of her left', async () => {
    const { store: s } = await openErasure(await leg.fresh());
    await seedPerson(s, O, ANN);
    const [a, b] = await Promise.all([s.erasure.eraseSubject({ orgId: O, subjectId: ANN }), s.erasure.eraseSubject({ orgId: O, subjectId: ANN })]);
    expect(a.erasureId).toBe(b.erasureId);
    expect(await countRows(s, 'erasures', { org_id: O })).toBe(1);
    expect(await dumpHits(s, ANN)).toEqual({});
    await s.close();
  }, 120_000);

  for (const mode of ['throw', 'throw-after'] as const) {
    it(`a kill (${mode}) at every statement of the erasure: called again, it ends with nothing of her left and one receipt`, async () => {
      const rec = await openErasure(await leg.fresh());
      await seedPerson(rec.store, O, ANN);
      const m = rec.statements.length;
      await rec.store.erasure.eraseSubject({ orgId: O, subjectId: ANN });
      const pairs = pairsOf(rec.statements.slice(m));
      await rec.store.close();
      expect(pairs.length).toBeGreaterThan(30);
      // Each lane one database for its kills, emptied before each (a fresh database per kill is 65 tables made and dropped).
      await inLanes(leg, pairs, async (t, p) => {
        const f = await openErasure(t);
        await clearData(f.store);
        await seedPerson(f.store, O, ANN);
        f.arm({ operation: p.operation, statement: p.n, mode: { kind: mode } });
        const first = await f.store.erasure.eraseSubject({ orgId: O, subjectId: ANN }).then(() => 'done', (e: unknown) => e);
        // A process that died: the file reopened (an in-memory database goes on with its connection).
        let s = f.store;
        if (!leg.memory) { await s.close(); s = (await openErasure(t)).store; }
        if (first !== 'done') await s.erasure.eraseSubject({ orgId: O, subjectId: ANN });
        expect(await dumpHits(s, ANN), `${p.operation}#${p.n}`).toEqual({});
        expect(await countRows(s, 'erasures', { org_id: O }), `${p.operation}#${p.n}`).toBe(1);
        await s.close();
      });
    }, 900_000);
  }

  it('a kill at every statement of the organization purge: called again, it ends `purged` with nothing of it by `org_id` but the kept rows', async () => {
    const rec = await openErasure(await leg.fresh());
    await rec.store.owners.registerOrganization({ orgId: O });
    await seedPerson(rec.store, O, ANN);
    const m = rec.statements.length;
    await rec.store.erasure.purgeOrganization({ orgId: O });
    const pairs = pairsOf(rec.statements.slice(m));
    await rec.store.close();
    // Each lane one database for its kills, emptied before each.
    await inLanes(leg, pairs, async (t, p) => {
      const f = await openErasure(t);
      await clearData(f.store);
      await f.store.owners.registerOrganization({ orgId: O });
      await seedPerson(f.store, O, ANN);
      f.arm({ operation: p.operation, statement: p.n, mode: { kind: 'throw' } });
      const first = await f.store.erasure.purgeOrganization({ orgId: O }).then(() => 'done', (e: unknown) => e);
      let s = f.store;
      if (!leg.memory) { await s.close(); s = (await openErasure(t)).store; }
      if (first !== 'done') await s.erasure.purgeOrganization({ orgId: O });
      expect((await s.owners.readOrganization({ orgId: O }))?.status, `${p.operation}#${p.n}`).toBe('purged');
      expect(Object.keys(await dumpHits(s, O)).sort(), `${p.operation}#${p.n}`).toEqual(['audit_log', 'organizations']);
      expect(await dumpHits(s, ANN), `${p.operation}#${p.n}`).toEqual({});
      await s.close();
    });
  }, 900_000);
});
