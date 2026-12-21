// AC2(c) (K-1 round 8; verifier finding E5; R1: a 0.18 journal is handled by the new code the same way): an in-flight
// side record left over a call whose record is `succeeded` is met as after that success — and completed by whoever
// reads it, best effort (the completion is not asserted here: best effort).
//
// The states are what 0.18.0 itself left (fixtures/a-call-record-is-the-truth-journals-018.json, captured from main @
// 7cfef901 by fixtures/a-call-record-is-the-truth-capture-018.ts, restored into a real Postgres database the branch then
// opens):
//   torn       0.18's engine was SIGKILLed after the call's `succeeded` record and before its side records were
//              completed: the conversation marker and the cross-channel id are in flight over a succeeded call.
//              Read (a) as it is, and (b) after the branch resumed A (the verifier measured the resume completes the id
//              but leaves the marker in flight).
//   in-doubt   0.18's process died inside the body: the call is `running`, the side records in flight. The branch lists
//              it; a person answers "it ran" from the raw store (the `gnl pending` path) BEFORE A is read again.
// In each, a duplicate B (the same work from another run) is met exactly as after a normal success on the branch (the
// control: A succeeds, then B, in a fresh store) and does not run its body. Measured by the verifier on aa09d608: B is
// told "has not finished" (suspend) / throws DuplicateSideEffectError (skip) with nothing listed.
//
// Layers: 'thread' (B in A's conversation — the case the ruling names) and 'xid' (B in another conversation; the same
// rule for the cross-channel id). Actions: suspend, skip. Real Postgres, real processes. PROPOSED SURFACE: none.
import { describe, it, expect, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { restore018Upgraded } from './legacy-018-pg.js';
import {
  PG, freshDb, cleanupAll, turn, effects, sql, withStorage, answer, listing, inDoubtOf, sideRecords, formOf, normalise,
  textOf, pool, EFFECTS, SAYS_COMPLETED, type Db,
} from './call-record-truth/harness.js';

afterAll(cleanupAll);

const here = dirname(fileURLToPath(import.meta.url));
type Layer = 'thread' | 'xid';
type Action = 'suspend' | 'skip';
type Case = 'torn' | 'torn-resumed' | 'in-doubt-ran';
const threadOfB = (layer: Layer) => (layer === 'xid' ? 'th-t8-other' : 'th-t8');
const T = { timeout: 300_000 };

interface Captured { runId: string; tables: Record<string, Array<Record<string, unknown>>> }
const FIXTURE = (): { states: Record<string, Captured> } => JSON.parse(readFileSync(join(here, 'fixtures', 'a-call-record-is-the-truth-journals-018.json'), 'utf8'));

/** Makes a 0.18 world on a fresh database with the real 0.18 storage, then upgrades it with today's code. */
async function restore018(db: Db, name: string): Promise<string> {
  const st = FIXTURE().states[name];
  if (!st) throw new Error(`fixture state ${name} missing`);
  // The real 0.18 PostgresStorage makes the 0.18 tables, the captured rows go in, today's upgrade() serves them.
  // The effects table is the test's own and the capture holds its rows: it exists before the rows go in.
  await sql(db, `CREATE TABLE IF NOT EXISTS ${EFFECTS} (id bigserial PRIMARY KEY, run_id text NOT NULL, pid int NOT NULL)`);
  await restore018Upgraded(db.url, { tables: st.tables });
  return st.runId;
}

interface Seen { setup: string[]; b: any; effectsBefore: number; effectsAfterB: number; sidesBefore: string }
async function world(layer: Layer, action: Action, c: Case): Promise<Seen> {
  const tag = `u018-${layer.slice(0, 2)}-${action.slice(0, 2)}-${c}`;
  const db = freshDb(tag); const B = `${tag}-b`; const setup: string[] = [];
  const A = await restore018(db, `${c === 'in-doubt-ran' ? 'in-doubt' : 'torn'}-${action}`);
  if (c === 'torn-resumed') {
    const r = await turn(db, { runId: A, action, start: false, body: 'ok' });
    if (!r.result?.ok) setup.push(`the branch's resume of A: ${textOf(r.result)} ${r.stderr.slice(-300)}`);
  }
  if (c === 'in-doubt-ran') {
    if (!inDoubtOf(await listing(db), A)) setup.push('the 0.18 call in doubt is not listed by the branch');
    const ran = await answer(db, A, 'done', `op-${tag}`);
    if (ran !== 'true') setup.push(`"it ran": ${ran}`);
  }
  const sidesBefore = (await sideRecords(db)).map((s) => `${s.key.replace(/[0-9a-f]{16}/, 'H')}=${formOf(s.value)}`).join(' ');
  const effectsBefore = await effects(db);
  const b = await turn(db, { runId: B, action, threadId: threadOfB(layer), start: true, body: 'ok' });
  return { setup, b: normalise(b.result ?? { noResult: b.stderr.slice(-300) }, [A, B]), effectsBefore, effectsAfterB: await effects(db), sidesBefore };
}
/** On the branch: A succeeds, then B, in a fresh store. */
async function control(layer: Layer, action: Action): Promise<any> {
  const tag = `u018-${layer.slice(0, 2)}-${action.slice(0, 2)}-ctl`;
  const db = freshDb(tag); const A = `${tag}-a`, B = `${tag}-b`;
  const a = await turn(db, { runId: A, action, start: true, body: 'ok' });
  if (!a.result?.ok) throw new Error(`setup: the control's A did not succeed: ${textOf(a.result)}`);
  const b = await turn(db, { runId: B, action, threadId: threadOfB(layer), start: true, body: 'ok' });
  return normalise(b.result, [A, B]);
}

describe.skipIf(!PG)('AC2(c) · a 0.18 success over an in-flight side record is met as a success', () => {
  for (const layer of ['thread', 'xid'] as const) {
    for (const action of ['suspend', 'skip'] as const) {
      describe(`layer '${layer}', action '${action}'`, () => {
        const seen = new Map<Case, Seen>(); let ctl: any;
        it('setup: the 0.18 states restored and read by the branch, and the control', T, async () => {
          const cases: Case[] = ['torn', 'torn-resumed', 'in-doubt-ran'];
          const [ws, c] = await Promise.all([pool(cases, 2, (x) => world(layer, action, x)), control(layer, action)]);
          cases.forEach((x, i) => seen.set(x, ws[i]!)); ctl = c;
          for (const [x, w] of seen) console.log(`[t8-u018] ${layer}/${action} ${x} setup=${textOf(w.setup)} sides(before B)=${w.sidesBefore} B=${textOf(w.b).slice(0, 360)} effects ${w.effectsBefore}->${w.effectsAfterB}`);
          console.log(`[t8-u018] ${layer}/${action} CONTROL B=${textOf(ctl).slice(0, 360)}`);
        });
        const label: Record<Case, string> = {
          torn: '0.18 torn (success written, side records in flight), read as it is',
          'torn-resumed': '0.18 torn, after the branch resumed A',
          'in-doubt-ran': '0.18 call in doubt answered "it ran" before A is read again',
        };
        for (const c of ['torn', 'torn-resumed', 'in-doubt-ran'] as const) {
          it(`${label[c]}: B is met as after a normal success and does not run its body`, () => {
            const w = seen.get(c)!;
            expect(w.setup, 'setup').toEqual([]);
            expect(w.effectsAfterB, `B ran its body over a call that succeeded: ${textOf(w.b)}`).toBe(w.effectsBefore);
            // The control is itself "after a success" (so a reader that stops saying so everywhere cannot pass by equality).
            expect(textOf(ctl), `setup: the control's B is told the work already succeeded: ${textOf(ctl)}`).toMatch(SAYS_COMPLETED);
            expect(textOf(w.b), `AC2/E5: B is told the work already succeeded (side records before B: ${w.sidesBefore}): ${textOf(w.b)}`).toMatch(SAYS_COMPLETED);
            expect(w.b, `AC2/E5: an in-flight side record over a succeeded call is met as after that success (side records before B: ${w.sidesBefore}).\n  control: ${textOf(ctl)}\n  got:     ${textOf(w.b)}`).toEqual(ctl);
          });
        }
      });
    }
  }
});
