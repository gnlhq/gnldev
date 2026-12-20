// Captures `a-call-record-is-the-truth-journals-018.json`: what 0.18.0 leaves behind for the round-8 K-1 upgrade cells
// (AC2(c), verifier finding E5). It runs the scenario worker (a-call-record-is-the-truth-worker.ts) with `root` set to
// a checkout of main @ 7cfef901 (0.18.0) — the worker then runs 0.18's own source — on a Postgres server:
//
//   GNL_PG_URL=postgres://…/postgres node --import <tsx loader> packages/durable/test/fixtures/a-call-record-is-the-truth-capture-018.ts <main checkout> <out.json>
//
// States, for each duplicate action ('suspend', 'skip'):
//   torn       0.18's engine is SIGKILLed after the call's `succeeded` record and before its side records are completed
//              (0.18 writes the success first: kill point #1 after the body; the capture checks the write order). The
//              conversation marker and the cross-channel id stay in their in-flight form over a succeeded call.
//   in-doubt   0.18's process dies inside the body (after the effect): the call record is `running`, the side records
//              in flight. The upgraded store lists the call; the cells answer "it ran" before the run is read again.
// The rows are dumped table by table, exactly as 0.18 wrote them.
import { writeFileSync } from 'node:fs';
import { freshDb, cleanupAll, turn, sql } from '../call-record-truth/harness.js';

const [main, outFile] = [process.argv[2]!, process.argv[3]!];
if (!main || !outFile || !process.env.GNL_PG_URL) { console.error('usage: GNL_PG_URL=… <tsx> capture-018.ts <main checkout> <out.json>'); process.exit(2); }
const states: Record<string, { runId: string; trace: unknown; tables: Record<string, unknown[]> }> = {};
try {
  for (const action of ['suspend', 'skip'] as const) {
    for (const state of ['torn', 'in-doubt'] as const) {
      const db = freshDb(`cap018_${action}_${state}`);
      const runId = `r018-${state}-${action}`;
      const t = await turn(db, state === 'torn'
        ? { root: main, runId, action, start: true, body: 'ok', killAfterBody: 1 }
        : { root: main, runId, action, start: true, body: 'crash' });
      if (t.signal !== 'SIGKILL') throw new Error(`capture ${state}/${action}: the 0.18 process was meant to die: ${t.stderr.slice(-500)}`);
      if (state === 'torn' && !(t.writes[0]?.success && t.writes[1]?.side)) throw new Error(`capture torn/${action}: 0.18 was meant to write its success first, then a side record: ${JSON.stringify(t.writes)}`);
      const names = (await sql<{ tablename: string }>(db, "SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).map((r) => r.tablename);
      const tables: Record<string, unknown[]> = {};
      for (const n of names) { const rows = (await sql<{ j: unknown }>(db, `SELECT row_to_json(x) AS j FROM ${n} x`)).map((r) => r.j); if (rows.length) tables[n] = rows; }
      states[`${state}-${action}`] = { runId, trace: t.writes, tables };
    }
  }
  writeFileSync(outFile, JSON.stringify({ capturedOn: 'main @ 7cfef901 (0.18.0)', states }, null, 1));
} finally { cleanupAll(); }
process.exit(0);
