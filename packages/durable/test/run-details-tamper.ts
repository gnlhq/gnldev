// A run's frozen input and memory context are `run_details.input` / `memory_layout` (what 0.18 kept in the journal as
// `<run>:input` / `<run>:memctx`). A test that corrupts one the way a stale or partly written record would be does it
// through the store's engine, the way the store tests seed their rows. SQL stores only (the local cells).
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { payloadText } from '../src/store/values.js';

async function rewrite(journal: unknown, runId: string, column: 'memory_layout' | 'input', f: (v: any) => any): Promise<void> {
  const s = await scopeOf(journal, 'tamper');
  const e = engineOf(s.store);
  if (e.family !== 'sql') throw new Error('run-details-tamper: SQL stores only');
  const sq = e as SqlEngine;
  const d = sq.dialect;
  const frozen = await s.store.admission.readFrozenRequest({ ...s.at, runId });
  const cur = column === 'input' ? frozen?.input : frozen?.memoryLayout;
  if (cur === undefined) throw new Error(`run-details-tamper: run ${runId} has no frozen ${column}`);
  await sq.query(`UPDATE ${d.table('run_details')} SET ${d.id(column)} = $1 WHERE org_id = $2 AND run_id = $3`, [column === 'input' ? payloadText(f(cur)) : JSON.stringify(f(cur)), s.at.orgId ?? '', runId]);
}

export const rewriteMemoryLayout = (journal: unknown, runId: string, f: (layout: any) => any) => rewrite(journal, runId, 'memory_layout', f);
export const rewriteFrozenInput = (journal: unknown, runId: string, f: (input: any) => any) => rewrite(journal, runId, 'input', f);
