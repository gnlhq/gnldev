// Every state the store can hold, read from the one place that decides it: the CHECK of the column in the schema. A test
// that names the states itself would not notice a new one.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Not `new URL(…, import.meta.url)`: under jsdom, where Studio's pages are tested, that is not a file URL.
const DDL = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../src/store/ddl/sqlite.sql'), 'utf8');

function statesOf(table: string, column: string): string[] {
  const body = new RegExp(`CREATE TABLE "${table}" \\(([\\s\\S]*?)\\n\\)`).exec(DDL)?.[1];
  if (!body) throw new Error(`no table ${table} in the schema`);
  // The column's own list: `CHECK (col IN (…))`, or `CHECK (col IS NULL OR col IN (…))` for one that may be empty.
  const list = new RegExp(`CHECK \\((?:"?${column}"? IS NULL OR )?"?${column}"? IN \\(([^)]*)\\)\\)`).exec(body)?.[1];
  if (!list) throw new Error(`${table}.${column} has no list of values in the schema`);
  return [...list.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
}

export const STORED_STATES = {
  /** The states a run is counted under, one row for each. */
  run: statesOf('gnl_org_run_counts', 'status'),
  workflow: statesOf('gnl_runs', 'wf_status'),
  job: statesOf('gnl_jobs', 'status'),
  trigger: statesOf('gnl_triggers', 'status'),
} as const;
