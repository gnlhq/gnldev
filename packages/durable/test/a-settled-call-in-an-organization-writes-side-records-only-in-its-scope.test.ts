// AC4 (K-1 round 8; verifier finding E2; AA7 moved into K-1): a settler writes side records ONLY in the scope where
// the call's own record lives. It never writes a relative key at the root for a call that lives under an organization
// prefix, registered or not. If it cannot tell the scope it writes no side record (and says so in its result — the
// shape is not ruled, not asserted here); it does not guess. `pendingWork`'s listing from the root is unchanged.
//
// The world: a run in an organization view (`withOrg(journal, 'acme')`), with 'acme' registered (on the store) or
// not. Its side-effecting call dies inside the body. The `gnl pending` path answers "it ran" from the RAW store
// (pendingWork + declareInDoubtDone, no organization view). Then:
//   - no duplicate side record exists outside `org:acme:` (the scope where the call's record lives);
//   - C, a run at the ROOT scope with the same thread and resource strings, runs its own work exactly as C alone in a
//     fresh store: it is not told "already completed" and, under 'skip', its work is not skipped (measured on
//     aa09d608: told "another run … already completed the same work", work never ran);
//   - B, the same work in the organization: its body does not run (the effect happened: "it ran"); with 'acme'
//     registered, B is met exactly as after a normal success in that organization (it was measured right on the tip
//     and stays a guard). With 'acme' not registered, what B meets beyond "its body does not run" is not ruled.
// Actions: suspend, skip. Real Postgres, real processes, exact-pid SIGKILL. PROPOSED SURFACE: none.
import { describe, it, expect, afterAll } from 'vitest';
import {
  PG, freshDb, cleanupAll, turn, effects, listing, inDoubtOf, answer, formOf, withStorage, normalise, textOf,
  pool, SAYS_COMPLETED, type Db,
} from './call-record-truth/harness.js';
import { registerOrganizationOnStore, toJournal, withOrg } from '../src/index.js';
import { sideRowsSnapshot } from './store-side-rows.js';

afterAll(cleanupAll);
type Action = 'suspend' | 'skip';
const ORG = 'acme';
const T = { timeout: 300_000 };

/** Every side row of one scope on the store (the root, or `org`), keyed `<kind> <scopeKind>:<scopeId> <tool> #n`, with its state as a form. */
async function sidesOf(db: Db, org?: string): Promise<Array<{ key: string; value: any }>> {
  const rows = await withStorage(db, (st) => sideRowsSnapshot(org === undefined ? st.runs : withOrg(toJournal(st.runs) as never, org)));
  return Object.entries(rows).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, r]) => ({ key, value: { ...r, ...(r.state === 'in_flight' ? { inFlight: true } : {}), ...(r.state === 'released' ? { released: true } : {}) } }));
}

async function register(db: Db): Promise<void> {
  await withStorage(db, async (st) => { await registerOrganizationOnStore(toJournal(st.runs), ORG); });
}

interface Seen { setup: string[]; outside: string[]; inside: string[]; b: any; effectsAfterA: number; effectsAfterB: number; c: any; effectsAfterC: number; listedKey?: string }
async function world(registered: boolean, action: Action): Promise<Seen> {
  const tag = `org-${registered ? 'reg' : 'unreg'}-${action}`;
  const db = freshDb(tag); const A = `${tag}-a`, B = `${tag}-b`, C = `${tag}-c`;
  const setup: string[] = [];
  if (registered) await register(db);
  const died = await turn(db, { runId: A, action, start: true, body: 'crash', org: ORG });
  if (died.signal !== 'SIGKILL') setup.push(`A did not die in its body: ${died.stderr.slice(-300)}`);
  const item = inDoubtOf(await listing(db), A);
  if (!item) setup.push('A is not listed from the root');
  const ran = await answer(db, A, 'done', `op-${tag}`);
  if (ran !== 'true') setup.push(`"it ran" from the raw store: ${ran}`);
  // Each scope's rows are read in its own scope: the root's (outside the organization) and the organization's (inside).
  const show = (s: { key: string; value: any }) => `${s.key}=${formOf(s.value)}`;
  const outside = (await sidesOf(db)).map(show);
  const inside = (await sidesOf(db, ORG)).map(show);
  const effectsAfterA = await effects(db);
  const b = await turn(db, { runId: B, action, start: true, body: 'ok', org: ORG });
  const effectsAfterB = await effects(db);
  const c = await turn(db, { runId: C, action, start: true, body: 'ok' });
  return { setup, outside, inside, b: normalise(b.result ?? { noResult: b.stderr.slice(-300) }, [A, B, C]), effectsAfterA, effectsAfterB, c: normalise(c.result ?? { noResult: c.stderr.slice(-300) }, [A, B, C]), effectsAfterC: await effects(db), listedKey: item?.key };
}
/** At the root, in a fresh store: C alone. */
async function rootAlone(action: Action): Promise<any> {
  const tag = `org-root-${action}`;
  const db = freshDb(tag); const A = `${tag}-a`, B = `${tag}-b`, C = `${tag}-c`;
  const c = await turn(db, { runId: C, action, start: true, body: 'ok' });
  return normalise(c.result, [A, B, C]);
}
/** In the registered organization, in a fresh store: A succeeds, then B. */
async function orgSuccess(action: Action): Promise<any> {
  const tag = `org-regctl-${action}`;
  const db = freshDb(tag); const A = `${tag}-a`, B = `${tag}-b`, C = `${tag}-c`;
  await register(db);
  const a = await turn(db, { runId: A, action, start: true, body: 'ok', org: ORG });
  if (!a.result?.ok) throw new Error(`setup: the organization's normal run did not succeed: ${textOf(a.result)} ${a.stderr.slice(-300)}`);
  const b = await turn(db, { runId: B, action, start: true, body: 'ok', org: ORG });
  return normalise(b.result, [A, B, C]);
}

describe.skipIf(!PG)('AC4 · a call settled from the raw store writes its side records only in its organization\'s scope', () => {
  for (const action of ['suspend', 'skip'] as const) {
    describe(`action '${action}'`, () => {
      const seen = new Map<boolean, Seen>(); let root: any; let regCtl: any;
      it('setup: registered and unregistered worlds, and the controls', T, async () => {
        const [ws, r, g] = await Promise.all([pool([true, false], 2, (reg) => world(reg, action)), rootAlone(action), orgSuccess(action)]);
        seen.set(true, ws[0]!); seen.set(false, ws[1]!); root = r; regCtl = g;
        for (const [reg, w] of seen) console.log(`[t8-org] ${action} ${reg ? 'registered' : 'unregistered'} setup=${textOf(w.setup)} listedKey=${w.listedKey} outside=${textOf(w.outside)} inside=${textOf(w.inside)} effects A=${w.effectsAfterA} B=${w.effectsAfterB} C=${w.effectsAfterC}\n  B=${textOf(w.b).slice(0, 360)}\n  C=${textOf(w.c).slice(0, 360)}`);
        console.log(`[t8-org] ${action} ROOT ALONE C=${textOf(root).slice(0, 200)}\n[t8-org] ${action} REGISTERED ORG SUCCESS B=${textOf(regCtl).slice(0, 300)}`);
      });
      for (const registered of [true, false]) {
        const which = registered ? 'registered' : 'not registered';
        it(`'${ORG}' ${which}: after "it ran" from the raw store, no side record exists outside the organization's scope`, () => {
          const w = seen.get(registered)!;
          expect(w.setup, 'setup').toEqual([]);
          expect(w.inside.length, `the organization's scope holds the side rows (so an empty outside is not an empty store): ${textOf(w.inside)}`).toBeGreaterThan(0);
          expect(w.outside, `AC4: the settler wrote side records outside org:${ORG}: (inside: ${textOf(w.inside)})`).toEqual([]);
        });
        // AF3(a): writing nothing would also pass the cell above; the success's side records must EXIST in the call's
        // scope, in their completed form (the conversation marker and the cross-channel id, as a normal success writes).
        it(`'${ORG}' ${which}: after "it ran" the success's side records exist under org:${ORG}: in their completed form`, () => {
          const w = seen.get(registered)!;
          expect(w.setup, 'setup').toEqual([]);
          const completed = (prefix: string) => w.inside.filter((s) => s.startsWith(prefix) && s.endsWith('=completed'));
          expect(completed('dup thread:'), `AC4/AF3: no completed conversation marker under org:${ORG}: (inside: ${textOf(w.inside)}; outside: ${textOf(w.outside)})`).toHaveLength(1);
          expect(completed('xid subject:'), `AC4/AF3: no completed cross-channel id under org:${ORG}: (inside: ${textOf(w.inside)}; outside: ${textOf(w.outside)})`).toHaveLength(1);
        });
        it(`'${ORG}' ${which}: a root-scope run with the same thread and resource strings runs its own work, as alone`, () => {
          const w = seen.get(registered)!;
          expect(w.setup, 'setup').toEqual([]);
          expect(textOf(w.c), `AC4/E2: the root-scope run was told the organization's work completed: ${textOf(w.c)}`).not.toMatch(SAYS_COMPLETED);
          expect(w.effectsAfterC, `the root-scope run's own work ran once: ${textOf(w.c)}`).toBe(w.effectsAfterB + 1);
          expect(w.c, `met as C alone at the root.\n  alone: ${textOf(root)}\n  got:   ${textOf(w.c)}`).toEqual(root);
        });
        it(`'${ORG}' ${which}: the same work in the organization does not run its body after "it ran"${registered ? ', and is met as after a normal success there' : ''}`, () => {
          const w = seen.get(registered)!;
          expect(w.setup, 'setup').toEqual([]);
          expect(w.effectsAfterB, `B ran its body after "it ran": ${textOf(w.b)}`).toBe(w.effectsAfterA);
          if (registered) expect(w.b, `R24: met as after a normal success in the organization.\n  control: ${textOf(regCtl)}\n  got:     ${textOf(w.b)}`).toEqual(regCtl);
        });
      }
    });
  }
});
