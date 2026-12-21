// AJ4 (K-1 round 12; verifier finding H5): three cells for rules no test held — N2, N12, N13 as the seventh
// verification describes them. Real processes, real Postgres, no process liveness (claims judged by their TTL alone);
// P1 runs A, the body of `pay` runs 24 s, claim TTL 3 s; as the body starts P1 is cut off from its journal.
//
//   N2   a renewal must not erase a person's answer. P2 continues A and is refused as outcome-unknown (the engine's mark
//        on P1's claim); the person answers "it did not run" (accepted: no liveness can say P1 lives). Then P1 reaches
//        the store again and tries to renew: the record now holds P1's stamp + the mark + the ANSWER, so it is not "its
//        own stamp with only the mark" — the renewal loses, and the answer stays on the record.
//   N12  an answer given from an OLDER listing must not land on a claim renewed since: the person takes the item while
//        P1 is cut off (stale by its TTL), P1 comes back and renews (its stamp is re-dated), and the answer is given
//        afterwards with the old item — refused (false): the settler checks the attempt it answers. Nothing is written.
//   N13  the engine writes its mark only over the record it judged: P2 is about to mark P1's claim, and P1's renewal
//        lands just before the engine reads the record for the mark (the race made exact: the worker re-dates the claim
//        right before that read — its index is found from a first, identical, traced run). The mark is not written over
//        the renewed claim.
// PROPOSED SURFACE: none.
import { describe, it, expect, afterAll } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { PG, freshDb, cleanupAll, runProcess, textOf, pool, withStorage, untilFileOrExit, type Db, type Exit } from './call-record-truth/harness.js';
import { scopeOf } from '../src/store-scope.js';
import { mintCallId } from '../src/call-identity.js';
import type { CallRow } from '../src/store/tool-calls/types.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { pendingWork, declareInDoubtNotDone } from '../src/index.js';

afterAll(cleanupAll);
const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'a-holder-cut-off-from-the-store-worker.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TTL = 3000, BODY = 24000;
type Case = 'N2' | 'N12' | 'N13-probe' | 'N13';

let n = 0;
function proc(db: Db, o: Record<string, unknown>): Promise<Exit> {
  const result = join(db.dir, `p-${n++}.json`);
  return runProcess(WORKER, { db: db.url, threadId: 'th-t12', resourceId: 'u-t12', ref: 'F-9', layer: 'none', decl: 'side', claimTtlMs: TTL, noLiveness: true, ...o, result }, result, 80_000);
}
async function unbound<T>(db: Db, f: (runs: any) => Promise<T>): Promise<T> {
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  try { return await f(storage.runs as any); } finally { await storage.close?.().catch(() => {}); }
}
/** A's call row as the store holds it (0.18: the call's journal record). */
// The store keeps the call under the id the engine minted for the provider's `call-A` (step 0, first call), not the raw one.
const rowOf = (db: Db): Promise<CallRow | undefined> => withStorage(db, async (st) => {
  const s = await scopeOf(st.runs, 'a-renewal');
  return s.store.toolCalls.readCallOf({ ...s.at, runId: 'A', toolCallId: mintCallId('call-A', 'A', 0, 0) } as never);
});
const stamp = (r: CallRow | undefined): string => JSON.stringify(r?.renewedAt ?? null);
const itemOf = async (db: Db) => (await unbound(db, (r) => pendingWork(r))).inDoubt.find((c: any) => c.runId === 'A');

interface Seen { setup: string[]; answer?: string; before?: CallRow; after?: CallRow; markIndex?: number; p2?: string; warns: string }
async function world(c: Case, markIndex?: number): Promise<Seen> {
  const db = freshDb(`t12-aj4-${c}`);
  const setup: string[] = [];
  const partition = join(db.dir, 'partition'), started = join(db.dir, 'started'), die = join(db.dir, 'die'), events = join(db.dir, 'events');
  const p1 = proc(db, { runId: 'A', start: true, body: 'ok', bodyMs: BODY, partition, started, dieFile: die, events, tag: 'P1' });
  if (!(await untilFileOrExit(started, p1))) setup.push('P1 never started its body');
  writeFileSync(partition, 'x');
  await sleep(TTL + 2000);
  const out: Seen = { setup, warns: '' };
  if (c === 'N2') {
    const p2 = await proc(db, { runId: 'A', start: false, body: 'ok', bodyMs: 0, tag: 'P2', events });
    out.p2 = String(p2.result?.name);
    const item = await itemOf(db);
    const marked = await rowOf(db);
    if (!marked?.concludedDead) setup.push(`A's claim does not carry the engine's mark: ${textOf(marked)}`);
    out.answer = item ? String(await unbound(db, (r) => declareInDoubtNotDone(r, item, { by: 'operator-n2' }))) : 'not listed';
    if (out.answer !== 'true') setup.push(`"it did not run" (no liveness) was meant to be taken: ${out.answer}`);
    out.before = await rowOf(db);
    rmSync(partition, { force: true });
    await sleep(3000);
  } else if (c === 'N12') {
    const item = await itemOf(db);
    if (!item) setup.push('the stale claim is not listed');
    const listedStamp = stamp(await rowOf(db));
    rmSync(partition, { force: true });
    await sleep(2500);
    out.before = await rowOf(db);
    if (item && stamp(out.before) === listedStamp) setup.push('P1 did not renew after the store came back');
    out.answer = item ? String(await unbound(db, (r) => declareInDoubtNotDone(r, item, { by: 'operator-n12' }))) : 'not listed';
  } else {
    const trace = join(db.dir, 'p2.trace');
    const p2 = await proc(db, { runId: 'A', start: false, body: 'ok', bodyMs: 0, tag: 'P2', events, traceFile: trace, ...(c === 'N13' ? { renewBeforeToolGet: markIndex } : {}) });
    out.p2 = String(p2.result?.name);
    if (c === 'N13-probe') {
      let gets = 0;
      for (const l of readFileSync(trace, 'utf8').split('\n').filter(Boolean)) {
        const t = JSON.parse(l);
        if (t.prop === 'toolCalls.readCallOf' && String(t.tcid).startsWith('call-')) gets++;
        if (t.mark) { out.markIndex = gets; break; }
      }
      if (out.markIndex === undefined) setup.push('the probe run wrote no mark');
    } else if (!(existsSync(events) && /renewed-before-read/.test(readFileSync(events, 'utf8')))) setup.push('the renewal was not injected');
  }
  out.after = await rowOf(db);
  rmSync(partition, { force: true });
  writeFileSync(die, 'x');
  await p1;
  out.warns = existsSync(events) ? readFileSync(events, 'utf8').split('\n').filter((l) => / P1 WARN /.test(l) && !/threadId/.test(l)).slice(-2).join(' | ') : '';
  return out;
}

describe.skipIf(!PG)('AJ4 · a renewal, an old listing and the engine\'s mark respect each other (N2, N12, N13)', () => {
  const seen = new Map<Case, Seen>();
  it('setup: the worlds (N13 first traced, then raced exactly)', { timeout: 300_000 }, async () => {
    const [n2, n12, probe] = await pool<Case, Seen>(['N2', 'N12', 'N13-probe'], 3, (c) => world(c));
    seen.set('N2', n2!); seen.set('N12', n12!); seen.set('N13-probe', probe!);
    seen.set('N13', await world('N13', probe!.markIndex));
    for (const [c, s] of seen) console.log(`[t12-aj4] ${c} setup=${textOf(s.setup)} p2=${s.p2} answer=${s.answer} markIndex=${s.markIndex} before=${textOf({ renewedAt: s.before?.renewedAt, mark: s.before?.concludedDead, answer: s.before?.declaredNotDone !== undefined })} after=${textOf({ startedAt: s.after?.startedAt, mark: s.after?.concludedDead !== undefined, answer: s.after?.declaredNotDone !== undefined })}\n  ${s.warns}`);
  });
  it('N2: a renewal after a person\'s "it did not run" loses; the answer stays on the record', () => {
    const s = seen.get('N2')!;
    expect(s.setup, 'setup').toEqual([]);
    expect(s.after?.declaredNotDone ?? undefined, `Q2/AC3: the renewal erased the person's answer: ${textOf(s.after).slice(0, 300)}`).toBeDefined();
    expect((s.after?.declaredNotDone as { by?: string } | undefined)?.by, 'the answer is the person\'s').toBe('operator-n2');
  });
  it('N12: an answer from a listing older than the holder\'s renewal is refused (false), nothing written', () => {
    const s = seen.get('N12')!;
    expect(s.setup, 'setup').toEqual([]);
    expect(s.answer, `the settler checks the attempt it answers: the claim was renewed since the listing (record: ${textOf(s.after).slice(0, 200)})`).toBe('false');
    expect(s.after?.declaredNotDone ?? undefined, 'no answer on the renewed claim').toBeUndefined();
  });
  it('N13: the engine does not write its mark over a claim renewed between its judgement and its mark', () => {
    const p = seen.get('N13-probe')!; const s = seen.get('N13')!;
    expect(p.setup, 'probe setup').toEqual([]);
    expect(p.after?.concludedDead, 'probe: without the renewal the engine marks the claim (AC7)').toBe(true);
    expect(s.setup, 'setup').toEqual([]);
    expect(s.p2, 'the engine still refuses its own call').toMatch(/OutcomeUnknown/);
    expect(s.after?.concludedDead, `the mark landed on the renewed claim: ${textOf(s.after).slice(0, 300)}`).toBe(false);
  });
});
