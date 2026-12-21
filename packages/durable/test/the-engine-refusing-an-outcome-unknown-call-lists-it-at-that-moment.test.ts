// AC7 (K-1 round 8; verifier finding E7; R20: the engine never refuses a call as outcome-unknown while pendingWork
// lists nothing to answer): when the engine refuses a call with the outcome-unknown error, `pendingWork` lists that call
// as answerable AT THAT MOMENT — the engine and pendingWork judge "this attempt is dead" by one predicate.
//
// The world: an idempotent tool `charge` whose every body is SIGKILLed after its effect, up to the ceiling (engine
// default maxRetries): turns 1..3 die in the body; the next turn is refused with OutcomeUnknownError ("started N times
// without ever reporting a result … its outcome is unknown"). Right after that refusal returns, the test reads
// pendingWork from the raw store (the `gnl pending` path) and requires the call in `inDoubt`. Measured on aa09d608 by
// the verifier: at that moment the call is only under `running` (holder: the dead process) and moves to in-doubt about
// a claim TTL (30 s) later.
// Real Postgres, real processes, exact-pid SIGKILL. PROPOSED SURFACE: none.
import { describe, it, expect, afterAll } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PG, freshDb, cleanupAll, runProcess, listing, sql, textOf } from './call-record-truth/harness.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { pendingWork } from '../src/index.js';

afterAll(cleanupAll);
const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'an-outcome-unknown-refusal-is-listed-worker.ts');

describe.skipIf(!PG)('AC7 · the engine refusing an outcome-unknown call lists it at that moment', () => {
  let seen: { bare: any; listed: any[]; l: any } | undefined;
  it('every body killed up to the ceiling: at the refusal, pendingWork lists the call in doubt', { timeout: 240_000 }, async () => {
    const db = freshDb('ac7');
    const runId = 'ac7-ceiling';
    let n = 0;
    const turnOf = (die: boolean) => { const result = join(db.dir, `r-${n++}.json`); return runProcess(WORKER, { db: db.url, runId, die, result }, result); };
    const turns: string[] = [];
    let refusal: any;
    for (let i = 0; i < 6 && !refusal; i++) {
      const t = await turnOf(true);
      if (t.signal === 'SIGKILL') { turns.push('killed in its body'); continue; }
      turns.push(textOf(t.result).slice(0, 200));
      refusal = t.result;
    }
    // Read at once: the moment the engine refused. First as a library caller that opens the store and calls pendingWork
    // with no liveness registered (how the verifier read it), then as `gnl pending` reads it (the store's liveness).
    const bare = await (async () => {
      const storage = new PostgresStorage({ connectionString: db.url });
      (storage as any).pool?.on?.('error', () => {});
      try { return await pendingWork(storage.runs as any); } finally { await storage.close?.().catch(() => {}); }
    })();
    console.log(`[t8-ac7] bare pendingWork inDoubt=${textOf(bare.inDoubt.map((c: any) => c.key))} running=${textOf(bare.running).slice(0, 300)}`);
    const at = Date.now();
    const l = await listing(db);
    const readMs = Date.now() - at;
    const bodies = Number((await sql(db, 'SELECT count(*)::int AS n FROM ceiling_effects'))[0].n);
    console.log(`[t8-ac7] turns=${textOf(turns)} bodies=${bodies} readMs=${readMs} inDoubt=${textOf(l.inDoubt).slice(0, 400)} running=${textOf(l.running).slice(0, 400)}`);
    expect(refusal, `setup: the engine refused after every body was killed: ${textOf(turns)}`).toBeDefined();
    expect(refusal.ok, 'setup: the turn was refused').toBe(false);
    expect(String(refusal.name) + ' ' + String(refusal.message), 'setup: with the outcome-unknown error').toMatch(/OutcomeUnknown|outcome is unknown/i);
    expect(bodies, 'setup: the body started up to the ceiling (engine default maxRetries 3)').toBe(3);
    const listed = l.inDoubt.filter((c: any) => c.runId === runId && c.toolName === 'charge');
    seen = { bare, listed, l };
    expect(listed, `AC7/R20: the engine refused the call as outcome-unknown, so pendingWork lists it as answerable at that moment.\n  inDoubt: ${textOf(l.inDoubt)}\n  running: ${textOf(l.running)}`).toHaveLength(1);
  });
  // AF3(b): a reader with NO liveness registered (a library caller that opens the store and calls pendingWork, as the
  // verifier read it) lists the call too — the engine records its conclusion on the claim (`concludedDead`), and every
  // reader reads it. Read first, right after the refusal returned (before the liveness read above).
  it('the same moment, read by pendingWork with no liveness registered: the call is listed as answerable', (ctx) => {
    if (!seen) return ctx.skip();
    const listed = seen.bare.inDoubt.filter((c: any) => c.runId === 'ac7-ceiling' && c.toolName === 'charge');
    expect(listed, `AC7/AF3: a reader without liveness must list the refused call at once.\n  inDoubt: ${textOf(seen.bare.inDoubt)}\n  running: ${textOf(seen.bare.running)}`).toHaveLength(1);
  });
});
