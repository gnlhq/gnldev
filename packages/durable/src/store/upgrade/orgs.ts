// THE ORGANIZATIONS AND THE BUDGET (plan A15, IN8, I:66, I:74, U-7; design §3 `organizations`, `org_settings`; §9g.4 (1)
// THE BUDGET WRITE, PL111b, PL115 minor 7), two steps reading the root journal's records only:
//   `legacy-organizations`: each `__org__:<id>` record (`{ id, label?, createdAt }`, Studio's POST, `server.ts:2831-2832`;
//     `null` = its deletion tombstone) and each purge mark `__org_purged__:<id>` (`{ at, n }`, `erasure-fence.ts:64`)
//     into the `organizations` row of `<id>`: `label` as stored, `registered_at` the record's `createdAt` (NULL for a
//     tombstone), `created_at` the record's `createdAt`, else the mark's `at`, else the upgrade's time; `purged_at` the
//     mark's `at`; `status` `purged` for an id with a purge mark and no live registration, else `active` (today an id
//     whose registration was deleted and created again is in use: `POST /organizations` checks only the record,
//     `server.ts:2830`, so a re-registered purged id stays `active` with its `purged_at`, listed in the report);
//     `adopted_root` false for every row (AD5: 0.18's tombstones are plain sha256 rows, which today's adoption moved
//     with the organization, so no keyed root row of an adopted organization exists to look up).
//   `legacy-budget`: each `__budget__:<id>` document (`budget.ts:14, 287-293`) into the `org_settings` row of `<id>` by
//     THE BUDGET WRITE's rule (`budgetColumns`: `tokenLimit` rounded down to whole tokens, `usdLimit` cut at nine
//     decimals of its shortest decimal form, a value past the column's largest stored as that largest), the values it
//     rounded counted; a document with neither limit writes the row's two limits NULL (read as today's missing
//     document); a limit today's reader would compare but this rule refuses (not a non-negative finite number) is
//     written NULL and listed. `__budget__:default` into the fact `budget_default`, WHOLE as JSON (as Studio stores it).
// RESUMABLE: one first-wins insert per row, each in its own transaction.
import { mongoLong, mongoMoney } from '../mongo-engine.js';
import type { Engine } from '../port.js';
import { firstWinsInsert, mongoInsertIfAbsent } from '../sql-helpers.js';
import { STORE_NOW, type ExactTime } from '../time.js';
import { nanoToMoney } from '../values.js';
import { budgetColumns, DEFAULT_BUDGET_FACT, DEFAULT_BUDGET_ID } from '../owners/rules.js';
import { carriedTime } from './carry.js';
import { journalValue, legacyTableExists, readLegacyRange } from './legacy.js';
import { recordMovedMongo, recordMovedSql } from './moved-keys.js';

const ORG = '__org__:';
const PURGED = '__org_purged__:';
const BUDGET = '__budget__:';

export interface OrganizationPlan {
  readonly orgId: string;
  readonly status: 'active' | 'purged';
  readonly createdAtMs: number | null;
  readonly label: string | null;
  readonly registeredAtMs: number | null;
  readonly purgedAtMs: number | null;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** One organization's row from its registration record and its purge mark (each `undefined` when absent). Pure. */
export function planOrganization(orgId: string, record: unknown, mark: unknown): OrganizationPlan {
  const rec = record && typeof record === 'object' ? (record as { label?: unknown; createdAt?: unknown }) : undefined;
  const m = mark && typeof mark === 'object' ? (mark as { at?: unknown }) : undefined;
  const registered = rec ? num(rec.createdAt) ?? null : null;
  const purgedAt = m ? num(m.at) : null;
  return {
    orgId, status: m && !rec ? 'purged' : 'active',
    createdAtMs: registered ?? purgedAt, label: rec && typeof rec.label === 'string' ? rec.label : null,
    registeredAtMs: rec ? registered ?? null : null, purgedAtMs: purgedAt,
  };
}

export interface OrganizationsReport {
  readonly carried: number;
  /** Ids with a purge mark and a live registration (kept `active`, `purged_at` set). */
  readonly purgedThenRegistered: readonly string[];
  /** Ids whose registration record holds no `createdAt` (registered at the upgrade's time). */
  readonly registeredWithoutTime: readonly string[];
}

/** The MongoDB document's values of an organization's row (exported for the validator test). */
export function organizationValues(engine: Engine, p: OrganizationPlan): Record<string, unknown> {
  const t = (ms: number | null): ExactTime | null => (ms === null ? null : carriedTime(engine, ms));
  return {
    status: p.status, created_at: p.createdAtMs === null ? STORE_NOW : t(p.createdAtMs), purged_at: t(p.purgedAtMs), label: p.label,
    registered_at: p.registeredAtMs === null ? null : t(p.registeredAtMs), adopted_root: false,
  };
}

/** The step `legacy-organizations` (see the file's head). */
export async function moveLegacyOrganizations(engine: Engine): Promise<OrganizationsReport> {
  const out = { carried: 0, purgedThenRegistered: [] as string[], registeredWithoutTime: [] as string[] };
  if (!(await legacyTableExists(engine, 'run_journal'))) return out;
  const records = new Map<string, unknown>();
  const marks = new Map<string, unknown>();
  for (const r of await readLegacyRange(engine, 'run_journal', ORG)) records.set(String(r.key).slice(ORG.length), journalValue(r));
  for (const r of await readLegacyRange(engine, 'run_journal', PURGED)) marks.set(String(r.key).slice(PURGED.length), journalValue(r));
  const ids = [...new Set([...records.keys(), ...marks.keys()])].filter((id) => id !== '' && !id.includes(':')).sort();
  for (const id of ids) {
    const rec = records.get(id) ?? undefined;
    const p = planOrganization(id, rec === null ? undefined : rec, marks.get(id));
    if (p.status === 'active' && p.purgedAtMs !== null) out.purgedThenRegistered.push(id);
    if (rec && p.registeredAtMs === null) out.registeredWithoutTime.push(id);
    const values = organizationValues(engine, p);
    if (rec && p.registeredAtMs === null) values.registered_at = STORE_NOW;
    // THE MOVED KEYS (moved-keys.ts): the registration record and the purge mark the row holds.
    const moved = [...(records.has(id) ? [ORG + id] : []), ...(marks.has(id) ? [PURGED + id] : [])];
    const won = engine.family === 'mongo'
      ? await engine.transaction(async (tx) => { const w = await mongoInsertIfAbsent(tx, { table: 'organizations', key: { org_id: id }, values }); await recordMovedMongo(tx, moved); return w; }, { label: 'upgrade.organizations' })
      : await engine.transaction(async (tx) => { const w = await firstWinsInsert(tx, { table: 'organizations', key: { org_id: id }, values: { ...values, adopted_root: tx.dialect.bindBool(false) } }); await recordMovedSql(tx, moved); return w; }, { label: 'upgrade.organizations' });
    if (won === 'inserted') out.carried++;
  }
  return out;
}

export interface BudgetReport {
  readonly carried: number;
  /** Limits the rule rounded down (or capped), by `<id>.<field>`. */
  readonly rounded: readonly string[];
  /** Limits not a non-negative finite number (written NULL), by `<id>.<field>`. */
  readonly unreadable: readonly string[];
  readonly defaultCarried: boolean;
}

/** One document's two columns, the fields rounded and the fields refused. Pure. */
export function planBudget(doc: unknown): { usdNano: bigint | null; tokens: bigint | null; rounded: string[]; unreadable: string[] } {
  const d = doc && typeof doc === 'object' ? (doc as { usdLimit?: unknown; tokenLimit?: unknown }) : {};
  const rounded: string[] = [], unreadable: string[] = [];
  const ok = (field: 'usdLimit' | 'tokenLimit'): number | undefined => {
    const v = d[field];
    if (v === undefined || v === null) return undefined;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) { unreadable.push(field); return undefined; }
    return v;
  };
  const usd = ok('usdLimit'), tok = ok('tokenLimit');
  const c = budgetColumns(usd, tok);
  if (usd !== undefined && Number(nanoToMoney(c.usdNano!)) !== usd) rounded.push('usdLimit');
  if (tok !== undefined && Number(c.tokens!) !== tok) rounded.push('tokenLimit');
  return { ...c, rounded, unreadable };
}

/** The step `legacy-budget` (see the file's head). */
export async function moveLegacyBudget(engine: Engine): Promise<BudgetReport> {
  const out = { carried: 0, rounded: [] as string[], unreadable: [] as string[], defaultCarried: false };
  if (!(await legacyTableExists(engine, 'run_journal'))) return out;
  for (const r of await readLegacyRange(engine, 'run_journal', BUDGET)) {
    const id = String(r.key).slice(BUDGET.length);
    const doc = journalValue(r);
    if (id === DEFAULT_BUDGET_ID) {
      const text = JSON.stringify(doc ?? null);
      const k = [String(r.key)];
      const won = engine.family === 'mongo'
        ? await engine.transaction(async (tx) => { const w = await mongoInsertIfAbsent(tx, { table: 'store_facts', key: { fact_key: DEFAULT_BUDGET_FACT }, values: { value: text, value_number: null, updated_at: STORE_NOW } }); await recordMovedMongo(tx, k); return w; }, { label: 'upgrade.budget' })
        : await engine.transaction(async (tx) => { const w = await firstWinsInsert(tx, { table: 'store_facts', key: { fact_key: DEFAULT_BUDGET_FACT }, values: { value: text, value_number: null, updated_at: STORE_NOW } }); await recordMovedSql(tx, k); return w; }, { label: 'upgrade.budget' });
      out.defaultCarried = won === 'inserted' || out.defaultCarried;
      continue;
    }
    if (id === '' || id.includes(':')) continue;
    const p = planBudget(doc);
    for (const f of p.rounded) out.rounded.push(`${id}.${f}`);
    for (const f of p.unreadable) out.unreadable.push(`${id}.${f}`);
    // A document with a limit the store could not hold (written NULL, listed) stays; a rounded one is held by the rule.
    const k = p.unreadable.length ? [] : [String(r.key)];
    const won = engine.family === 'mongo'
      ? await engine.transaction(async (tx) => { const w = await mongoInsertIfAbsent(tx, { table: 'org_settings', key: { org_id: id }, values: {
        budget_usd_limit: p.usdNano === null ? null : mongoMoney(nanoToMoney(p.usdNano)), budget_token_limit: p.tokens === null ? null : mongoLong('budget_token_limit', p.tokens),
      } }); await recordMovedMongo(tx, k); return w; }, { label: 'upgrade.budget' })
      : await engine.transaction(async (tx) => { const w = await firstWinsInsert(tx, { table: 'org_settings', key: { org_id: id }, values: {
        budget_usd_limit: p.usdNano === null ? null : tx.dialect.bindMoney(nanoToMoney(p.usdNano)), budget_token_limit: p.tokens === null ? null : tx.dialect.bindInt(p.tokens),
      } }); await recordMovedSql(tx, k); return w; }, { label: 'upgrade.budget' });
    if (won === 'inserted') out.carried++;
  }
  return out;
}
