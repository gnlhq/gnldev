// THE SETTINGS DOCUMENTS (I:67 pricing, I:68 policy, I:69 agent registry; the B2 families), three steps reading the
// journal rows 0.18 kept them in, per scope (the root's, and each organization's under `org:<id>:`, `scopedKey`):
//   `legacy-pricing`: the `__pricing__` document of a scope (`pricing.ts` `PRICING_KEY`) into the `ext_records` row
//     (`registry:pricing`, key `__pricing__`) of that scope, which `writePricing` / `readPricing` use.
//   `legacy-policy`: the `__policy__` document (`policy.ts` `POLICY_KEY`) into the row (`registry:policy`, key
//     `__policy__`) of that scope. Only the default key is carried: a policy a host kept under another `key` option
//     was never reachable from Studio and is not a platform document.
//   `legacy-agents`: each `__agent_registry__:<name>` record (`agent-registry.ts`) into the row (`registry:agent`, key
//     `<name>`) of that scope.
// A row is the document's own stored text (`payloadText`, as `putRecord` writes it), its `created_at` and `updated_at`
// the journal row's time. A document the runtime's readers could not use (no readable value, not an object, a `models`
// that is no table, a rule with no tool or an unknown action, a registry record with another name or status) is NOT
// carried and is listed by its 0.18 key: it is never repaired into something the user did not write. A `null` value is
// a deletion and carries nothing.
// RESUMABLE: one first-wins insert per row, each in its own transaction; a second run changes nothing.
import { StoreValueError } from '../errors.js';
import type { Engine } from '../port.js';
import { firstWinsInsert, mongoInsertIfAbsent } from '../sql-helpers.js';
import { gateId, payloadText } from '../values.js';
import { carriedTime, scopedKey, whole } from './carry.js';
import { journalValue, legacyKeyIn, legacyTableExists, readLegacyRange, type LegacyRow } from './legacy.js';
import { recordMovedMongo, recordMovedSql } from './moved-keys.js';

const PRICING_KEY = '__pricing__';
const POLICY_KEY = '__policy__';
const REGISTRY_PRE = '__agent_registry__:';
const ORG = 'org:';
const ACTIONS = ['allow', 'deny', 'confirm', 'approve', 'require-approval'];
const STATUSES = ['pending', 'approved', 'changed', 'blocked'];

export interface SettingsReport {
  readonly carried: number;
  /** Rows already there (an earlier run, or the runtime's own write): left as they are. */
  readonly existed: number;
  /** 0.18 keys of documents not carried because the runtime could not read them. */
  readonly unreadable: readonly string[];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Whether the pricing document is one `readPricing` callers can use. Pure. */
export function pricingReadable(doc: unknown): boolean {
  return isObject(doc) && (doc.models === undefined || isObject(doc.models));
}

/** Whether the policy document is one `evaluatePolicy` reads as written. Pure. */
export function policyReadable(doc: unknown): boolean {
  if (!isObject(doc)) return false;
  if (doc.rules === undefined) return true;
  return Array.isArray(doc.rules) && doc.rules.every((r) => isObject(r) && typeof r.tool === 'string' && typeof r.action === 'string' && ACTIONS.includes(r.action));
}

/** Whether the registry record is the one of agent `name`. Pure. */
export function agentReadable(doc: unknown, name: string): boolean {
  return isObject(doc) && doc.name === name && typeof doc.status === 'string' && STATUSES.includes(doc.status) && typeof doc.fingerprint === 'string';
}

/** Every organization id that has a journal key under `org:<id>:` (a skip over the key, one query per organization). */
export async function legacyOrganizations(engine: Engine): Promise<string[]> {
  const ids: string[] = [];
  let from = ORG;
  for (;;) {
    const key = await legacyKeyIn(engine, 'run_journal', from, 'org;');
    if (key === undefined) return ids;
    const end = key.indexOf(':', ORG.length);
    if (end <= ORG.length) { from = `${key}\0`; continue; }
    const id = key.slice(ORG.length, end);
    ids.push(id);
    from = `${ORG}${id};`; // the first key after every `org:<id>:…`
  }
}

/** One 0.18 journal row bound for an `ext_records` row: its scope, namespace and record key, value and time. */
export type Row = { orgId: string; namespace: string; key: string; doc: unknown; at: number; legacyKey: string };

/** Each row first-wins into `ext_records` in the form `putRecord`/`appendRecord` write it; `valid` false: listed. */
export async function carry(engine: Engine, rows: readonly Row[], valid: (r: Row) => boolean): Promise<SettingsReport> {
  const out = { carried: 0, existed: 0, unreadable: [] as string[] };
  for (const r of rows) {
    if (r.doc === null) continue;
    let text: string | undefined;
    try {
      if (valid(r)) { gateId('key', r.key); gateId('orgId', r.orgId); text = payloadText(r.doc); }
    } catch (e) {
      if (!(e instanceof StoreValueError)) throw e;
    }
    if (text === undefined) { out.unreadable.push(r.legacyKey); continue; }
    const at = carriedTime(engine, r.at);
    const key = { org_id: r.orgId, namespace: r.namespace, record_key: r.key };
    const values = { subject_id: null, thread_id: null, run_id: null, family_root_id: null, value: text, rev: whole(engine, 'rev', 1), created_at: at, updated_at: at };
    // The 0.18 key is recorded as moved with its row (moved-keys.ts); an unreadable or null document stays.
    const moved = [r.legacyKey];
    const won = engine.family === 'mongo'
      ? await engine.transaction(async (tx) => { const w = await mongoInsertIfAbsent(tx, { table: 'ext_records', key, values }); await recordMovedMongo(tx, moved); return w; }, { label: 'upgrade.settings' })
      : await engine.transaction(async (tx) => { const w = await firstWinsInsert(tx, { table: 'ext_records', key, values }); await recordMovedSql(tx, moved); return w; }, { label: 'upgrade.settings' });
    if (won === 'inserted') out.carried++; else out.existed++;
  }
  return out;
}

export const timeOf = (row: LegacyRow): number => (typeof row.created_at === 'number' ? row.created_at : 0);

/** One document per scope under `rest` (the root's, then each organization's). */
async function singleDocuments(engine: Engine, rest: string, namespace: string): Promise<Row[]> {
  const rows: Row[] = [];
  for (const orgId of ['', ...(await legacyOrganizations(engine))]) {
    const legacyKey = scopedKey(orgId, rest);
    const [row] = await readLegacyRange(engine, 'run_journal', legacyKey, true);
    if (row) rows.push({ orgId, namespace, key: rest, doc: journalValue(row), at: timeOf(row), legacyKey });
  }
  return rows;
}

/** The step `legacy-pricing` (see the file's head). */
export async function moveLegacyPricing(engine: Engine): Promise<SettingsReport> {
  if (!(await legacyTableExists(engine, 'run_journal'))) return { carried: 0, existed: 0, unreadable: [] };
  return carry(engine, await singleDocuments(engine, PRICING_KEY, 'registry:pricing'), (r) => pricingReadable(r.doc));
}

/** The step `legacy-policy` (see the file's head). */
export async function moveLegacyPolicy(engine: Engine): Promise<SettingsReport> {
  if (!(await legacyTableExists(engine, 'run_journal'))) return { carried: 0, existed: 0, unreadable: [] };
  return carry(engine, await singleDocuments(engine, POLICY_KEY, 'registry:policy'), (r) => policyReadable(r.doc));
}

/** The step `legacy-agents` (see the file's head). */
export async function moveLegacyAgents(engine: Engine): Promise<SettingsReport> {
  if (!(await legacyTableExists(engine, 'run_journal'))) return { carried: 0, existed: 0, unreadable: [] };
  const rows: Row[] = [];
  for (const orgId of ['', ...(await legacyOrganizations(engine))]) {
    const prefix = scopedKey(orgId, REGISTRY_PRE);
    for (const row of await readLegacyRange(engine, 'run_journal', prefix)) {
      const legacyKey = String(row.key);
      rows.push({ orgId, namespace: 'registry:agent', key: legacyKey.slice(prefix.length), doc: journalValue(row), at: timeOf(row), legacyKey });
    }
  }
  return carry(engine, rows, (r) => agentReadable(r.doc, r.key));
}
