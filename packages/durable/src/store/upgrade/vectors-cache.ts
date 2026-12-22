// THE VECTORS AND THE CACHE (plan A15d; design §3b.2 `vectors` (C7, F11, PL95e) and §3b P15 "a vector's `org:<id>`
// namespace becomes `org_id`…"; §7b `cache`), the steps `legacy-vectors` and `legacy-cache`. Each 0.18 table is read
// whole, by its key, page by page; each row is one first-wins insert, one transaction per page (a kill resumes).
//   - A VECTOR (`legacy-vectors`): an organization's (`namespace = 'org:<o>'`, id `org:<o>:<id>`, `org-storage.ts:300-315`)
//     → `org_id = <o>`, `vector_id = <id>`, `namespace` NULL; the root's keep their id and their namespace AS STORED (no
//     namespace → NULL, `''` → `''`: today two partitions, PL95e); `subject_id` = `owner`; `shared` = `shared = 1`;
//     `doc` = today's `vectorDocumentOf(metadata)` (`storage.ts:238`, the index today's document query uses); `source`
//     = `metadata.source`; `text`, `embedding`, `metadata` (as today reads it, superjson), `created_at` carried. An
//     OBSERVATION's vector (`metadata.source = 'observational-memory'` with its `threadId`) is the thread's
//     (`legacy-threads` carries it with its observation) and is not written here; it is counted.
//   - A CACHE ENTRY (`legacy-cache`): `[org:<o>:]<key>` (`org-storage.ts:386-388`) → `(org_id, cache_key)`, `value` the
//     stored text as it is (today's superjson, which today's `get` reads back), `expires_at` carried (an entry already
//     expired is carried too: every read filters it, as today's `get` does, `sqlite-storage.ts:2279`).
import { deserialize } from '../../serialize.js';
import { OM_VECTOR_SOURCE } from '../../memory.js';
import { vectorDocumentOf } from '../../storage.js';
import type { Engine } from '../port.js';
import { insertRowsMongo, insertRowsSql, type PlannedRow } from './calls.js';
import { carriedTime, scopeOf } from './carry.js';
import { legacyTableExists, readLegacyPage, LEGACY_PAGE, type LegacyRow, type LegacyTable } from './legacy.js';
import type { ExactTime } from '../time.js';

export interface VectorsReport {
  readonly vectors: number;
  /** Observation vectors left to `legacy-threads` (carried with their observation). */
  readonly observationVectors: number;
}
export interface CacheReport { readonly entries: number }

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const readSuper = (v: unknown): unknown => { if (typeof v !== 'string') return undefined; try { return deserialize(v); } catch { return undefined; } };

/** One 0.18 vector's row, or undefined for an observation's vector (see the file's head). Pure. */
export function planVector(v: LegacyRow, t: (ms: number) => ExactTime): PlannedRow | undefined {
  const metadata = readSuper(v.metadata) as Record<string, unknown> | undefined;
  if (metadata?.source === OM_VECTOR_SOURCE && typeof metadata.threadId === 'string') return undefined;
  const id = String(v.id);
  const ns = str(v.namespace);
  const org = ns !== null && ns.startsWith('org:') && id.startsWith(`${ns}:`) ? ns.slice('org:'.length) : null;
  let embedding: unknown = v.embedding;
  if (typeof embedding === 'string') { try { embedding = JSON.parse(embedding); } catch { embedding = []; } }
  return { table: 'vectors', key: { org_id: ['text', org ?? ''], vector_id: ['text', org !== null ? id.slice(ns!.length + 1) : id] }, values: {
    namespace: ['text', org !== null ? null : ns], subject_id: ['text', str(v.owner)], shared: ['bool', Number(v.shared ?? 0) === 1], thread_id: ['text', null],
    doc: ['text', vectorDocumentOf(metadata) ?? null], source: ['text', str(metadata?.source)], text: ['text', str(v.text)], embedding: ['json', embedding ?? []],
    metadata: ['payload', metadata ?? null], created_at: ['time', t(Number(v.created_at ?? 0))],
  } };
}

/** One 0.18 cache entry's row. Pure. */
export function planCacheEntry(c: LegacyRow, t: (ms: number) => ExactTime): PlannedRow {
  const { orgId, rest } = scopeOf(String(c.key));
  return { table: 'cache', key: { org_id: ['text', orgId], cache_key: ['text', rest] }, values: {
    value: ['text', String(c.value)], expires_at: ['time', c.expires_at === null || c.expires_at === undefined ? null : t(Number(c.expires_at))],
  } };
}

async function pages(engine: Engine, table: LegacyTable, plan: (r: LegacyRow) => PlannedRow | undefined, label: string): Promise<{ written: number; skipped: number }> {
  const out = { written: 0, skipped: 0 };
  if (!(await legacyTableExists(engine, table))) return out;
  let after: unknown[] | undefined;
  do {
    const page = await readLegacyPage(engine, table, after, LEGACY_PAGE);
    const rows: PlannedRow[] = [];
    for (const r of page.rows) { const p = plan(r); if (p) rows.push(p); else out.skipped++; }
    if (rows.length) {
      if (engine.family === 'mongo') await engine.transaction((tx) => insertRowsMongo(tx, engine, rows), { label });
      else await engine.transaction((tx) => insertRowsSql(tx, rows), { label });
    }
    out.written += rows.length;
    after = page.next;
  } while (after !== undefined);
  return out;
}

/** The step `legacy-vectors`. */
export async function moveLegacyVectors(engine: Engine): Promise<VectorsReport> {
  const r = await pages(engine, 'vectors', (v) => planVector(v, (ms) => carriedTime(engine, ms)), 'upgrade.vectors');
  return { vectors: r.written, observationVectors: r.skipped };
}

/** The step `legacy-cache`. */
export async function moveLegacyCache(engine: Engine): Promise<CacheReport> {
  const r = await pages(engine, 'cache', (c) => planCacheEntry(c, (ms) => carriedTime(engine, ms)), 'upgrade.cache');
  return { entries: r.written };
}
