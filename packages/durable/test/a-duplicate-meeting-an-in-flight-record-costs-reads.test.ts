// AG5 (K-1 round 10; verifier finding G4) — MEASURING cell, prints only. The reads a duplicate costs when it meets an
// IN-FLIGHT record: run A's side-effecting call dies inside its body; B (the same work, same conversation) is asked
// about it. Every call B's process makes on its journal is counted by method; reads = every call that is not a write.
// The ruling asks for needless repeated reads to be removed and the remaining number stated in the CHANGELOG as
// measured; it states NO numeric bound, so this cell asserts nothing about the number — it prints it, with the same
// world on main (7cfef901) and on the round-6 tip (aa09d608) when those checkouts are present (read only, through the
// worker's `root`). The verifier measured 35 (main), 35 (round 6), 40 (ef51eb10) reads in its own counting.
// The only assertion is the setup: B is asked (suspend), not run. PROPOSED SURFACE: none.
import { describe, it, expect, afterAll } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { PG, freshDb, cleanupAll, runProcess, sql, textOf, type Db } from './call-record-truth/harness.js';

afterAll(cleanupAll);
const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'a-holder-cut-off-from-the-store-worker.ts');
const LAB = join(here, '..', '..', '..', '..');
const ROOTS: Array<[string, string | undefined]> = [
  ['branch', undefined],
  ['main 7cfef901', join(LAB, 't8-main')],
  ['round-6 tip aa09d608', join(LAB, 'v5-k1')],
];
const WRITES = new Set(['put', 'putIfAbsent', 'putIfMatch', 'claim', 'applyBatch', 'incrBy', 'delete', 'deletePrefix', 'append']);
let n = 0;
const proc = (db: Db, o: Record<string, unknown>) => {
  const result = join(db.dir, `p-${n++}.json`);
  return runProcess(WORKER, { db: db.url, threadId: 'th-t10', resourceId: 'u-t10', ref: 'F-9', layer: 'thread', decl: 'side', action: 'suspend', ...o, result }, result, 80_000);
};

describe.skipIf(!PG)('AG5 · reads of a duplicate that meets an in-flight record (measured, printed)', () => {
  for (const [label, root] of ROOTS) {
    it(`${label}: B over A's in-flight call — reads printed`, { timeout: 120_000 }, async (ctx) => {
      if (root && !existsSync(join(root, 'packages', 'durable', 'src', 'index.ts'))) return ctx.skip();
      const counts: string[] = [];
      for (let rep = 0; rep < 2; rep++) {
        const db = freshDb(`t10-cost-${label.slice(0, 5)}-${rep}`);
        const a = await proc(db, { ...(root ? { root } : {}), runId: 'cost-a', start: true, body: 'crash' });
        expect(a.signal, 'setup: A died inside its body').toBe('SIGKILL');
        const b = await proc(db, { ...(root ? { root } : {}), runId: 'cost-b', start: true, body: 'ok' });
        const ops: Record<string, number> = b.result?.ops ?? {};
        const reads = Object.entries(ops).filter(([k]) => !WRITES.has(k)).reduce((s, [, v]) => s + v, 0);
        const writes = Object.entries(ops).filter(([k]) => WRITES.has(k)).reduce((s, [, v]) => s + v, 0);
        const ran = Number((await sql(db, 'SELECT count(*)::int AS n FROM k1_t10_effects'))[0].n);
        expect(ran, `setup: B was asked, its body did not run: ${textOf(b.result).slice(0, 300)}`).toBe(1);
        counts.push(`${reads}r/${writes}w ${textOf(ops)}`);
      }
      console.log(`[t10-cost] ${label}: ${counts.join(' | ')}`);
    });
  }
});
