// The erasure domain's rules, the same on every store: which tables an organization's purge deletes by `org_id` and in
// what order, read from the checked-in schema (no table list is copied here), and the rule IN DOUBT of a cross-run ROW
// the developer's setting keeps (§4.4 THE WINDOW'S ROW, IN DOUBT; W34).
import { readSqlSchema, type DdlFile } from '../schema/ddl.js';
import { payloadOf, payloadText } from '../values.js';

/** A table of the organization purge's pass: its short name and its primary key's columns. */
export interface PurgeTable { readonly table: string; readonly key: readonly string[] }

/**
 * Tables the purge's table-by-table pass never deletes by `org_id` (§7 "purge an organization"): `organizations` stays
 * `purged` (D:9330); `event_topics`/`event_consumers` are not an organization's (D:9383, D:9385); `audit_log` is
 * ANONYMISED instead (P7-19); `runs` go only through the run batches (their counts and feed with them). The staff
 * package's tables are its own eraser's (`purgeOrganizationMembers`; `staff_audit` survives, D:9392).
 */
const NOT_BY_ORG = new Set(['organizations', 'event_topics', 'event_consumers', 'audit_log', 'runs']);

const cache = new Map<DdlFile, PurgeTable[]>();

/** Every table with an `org_id` column, children before parents (the schema file's order, reversed). */
export function purgeTables(file: DdlFile): PurgeTable[] {
  const hit = cache.get(file);
  if (hit) return hit;
  const out: PurgeTable[] = [];
  for (const block of readSqlSchema(file).tables) {
    if (block.pkg === 'staff' || NOT_BY_ORG.has(block.table)) continue;
    const create = block.statements.find((s) => s.kind === 'table')?.sql ?? '';
    if (!/^\s*["`]org_id["`]\s/m.test(create)) continue;
    const pk = /PRIMARY KEY \(([^)]*)\)/.exec(create);
    if (!pk) continue;
    out.push({ table: block.table, key: pk[1]!.split(',').map((c) => c.trim().replace(/["`]/g, '')) });
  }
  out.reverse();
  cache.set(file, out);
  return out;
}


/** A copy's `tool-result` event with its output blanked (P7-18); a payload that is not an object is replaced whole. */
export function blankedPayload(text: string): string {
  // The event's payload is the payload codec's text (PL132): decoded, blanked, encoded again.
  let v: unknown;
  try { v = payloadOf(text); } catch { return payloadText({ output: null, outputErased: true }); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return payloadText({ output: null, outputErased: true });
  const o = { ...(v as Record<string, unknown>) };
  for (const k of ['output', 'result']) if (k in o) o[k] = null;
  o.outputErased = true;
  return payloadText(o);
}
