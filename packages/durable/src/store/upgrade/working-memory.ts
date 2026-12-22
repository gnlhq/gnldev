// WORKING MEMORY, AND U-4 THE 0.6 WORKING-MEMORY KEYS (plan A15 U-4; design §9g.3 (3) THE 0.6 KEYS AT THE UPGRADE;
// PL115c, PL117b): the step `legacy-working-memory`. Each row of the renamed `gnl_working_memory`, read by its key:
//   - today's keys (`[org:<o>:]thread:<id>`, `[org:<o>:]resource:<p>`, `storage.ts:192-195`) become the scope's row
//     of `working_memory` (`thread` / `subject`), the value as today reads it (superjson, `sqlite-storage.ts:1921`);
//   - 0.6's keys (`legacyWorkingMemoryScope`, `storage.ts:209-215`): a person's `res:<p>`, and a thread's bare id
//     (an id of a thread the store holds, as `migrateWorkingMemoryKeys` finds it, `memory/src/migrate.ts:43-80`),
//     are MOVED to the same scope when it has no record of today's key, exactly as `migrateWorkingMemoryKeys` does;
//   - every record that function leaves (a 0.6 key whose scope already has one, `kept`; a bare key it does not
//     recognise, `skipped`) is carried whole into `ext_records`, namespace `legacy-working-memory`, `record_key` its
//     0.18 key in the scope, labelled with the person (`subject_id`) or the thread (`thread_id`) it names, `rev = 1`
//     (IN7), and listed in the report. So no person's data is lost, nothing shows it as working memory, and the
//     person's erasure reaches it by its label.
// U-5: a ROOT thread scope whose id begins `org:` is the thread's place as `legacy-threads` decides it
// (`placeOfThread`): kept in the root scope as `legacy-<id>` unless an organization's owner record makes it that
// organization's (its root row then stays as it is, as today's `migrateReservedRootThreads` leaves it).
// RESUMABLE: first-wins inserts, one transaction per legacy row.
import { deserialize } from '../../serialize.js';
import { workingMemoryScopeOf } from '../memory/ops.js';
import type { Engine } from '../port.js';
import { firstWinsInsert, mongoInsertIfAbsent } from '../sql-helpers.js';
import { carriedTime, jsonValue, scopeOf, scopedKey, whole } from './carry.js';
import { payloadText } from '../values.js';
import { legacyTableExists, readLegacyPage, readLegacyRange, LEGACY_PAGE } from './legacy.js';
import { placeOfThread } from './threads.js';

/** U-5: a root thread scope's id under its place (see the file's head). */
async function rootThreadId(engine: Engine, orgId: string, id: string): Promise<string> {
  if (orgId !== '' || !id.startsWith('org:')) return id;
  const p = await placeOfThread(engine, id);
  return p.verdict === 'root' || p.verdict === 'undecided' ? p.threadId : id;
}

export const LEGACY_WORKING_MEMORY = 'legacy-working-memory';

export interface WorkingMemoryReport {
  readonly copied: number;
  /** 0.6 keys moved to their scope, as `migrateWorkingMemoryKeys` reports them (`moved`), by 0.18 key. */
  readonly moved: readonly string[];
  /** Records carried into `ext_records` (`legacy-working-memory`), by 0.18 key: kept (the scope had one) or unrecognised. */
  readonly legacy: readonly string[];
  readonly existed: number;
}

type Place =
  | { readonly to: 'scope'; readonly kind: 'thread' | 'subject'; readonly id: string; readonly moved: boolean }
  | { readonly to: 'legacy'; readonly subjectId: string | null; readonly threadId: string | null };

/** Where one 0.18 working-memory row goes (`orgId` from its prefix; `rest` its key in the scope). */
async function placeOf(engine: Engine, orgId: string, rest: string): Promise<Place> {
  const now = workingMemoryScopeOf(rest);
  if (now) return { to: 'scope', kind: now.kind, id: now.kind === 'thread' ? await rootThreadId(engine, orgId, now.id) : now.id, moved: false };
  const hasCurrent = async (key: string) => (await readLegacyRange(engine, 'working_memory', scopedKey(orgId, key), true)).length > 0;
  if (rest.startsWith('res:')) {
    const p = rest.slice('res:'.length);
    return (await hasCurrent(`resource:${p}`)) ? { to: 'legacy', subjectId: p, threadId: null } : { to: 'scope', kind: 'subject', id: p, moved: true };
  }
  // A bare id: a thread's 0.6 key when the store holds that thread (an id shaped like a scope key is never one).
  const thread = !/^(thread|resource|res):/.test(rest) && (await legacyTableExists(engine, 'threads'))
    && (await readLegacyRange(engine, 'threads', scopedKey(orgId, rest), true)).length > 0;
  if (!thread) return { to: 'legacy', subjectId: null, threadId: null };
  return (await hasCurrent(`thread:${rest}`)) ? { to: 'legacy', subjectId: null, threadId: rest } : { to: 'scope', kind: 'thread', id: await rootThreadId(engine, orgId, rest), moved: true };
}

export async function moveLegacyWorkingMemory(engine: Engine): Promise<WorkingMemoryReport> {
  const out = { copied: 0, moved: [] as string[], legacy: [] as string[], existed: 0 };
  if (!(await legacyTableExists(engine, 'working_memory'))) return out;
  let after: unknown[] | undefined;
  do {
    const page = await readLegacyPage(engine, 'working_memory', after, LEGACY_PAGE);
    for (const row of page.rows) {
      const full = String(row.scope_id);
      const { orgId, rest } = scopeOf(full);
      const place = await placeOf(engine, orgId, rest);
      const data = deserialize(String(row.data));
      const at = carriedTime(engine, Number(row.updated_at ?? 0));
      const key = place.to === 'scope'
        ? { table: 'working_memory', key: { org_id: orgId, scope_kind: place.kind, scope_id: place.id }, values: { data: data === null || data === undefined ? null : payloadText(data), rev: whole(engine, 'rev', 1), updated_at: at } }
        : {
          table: 'ext_records', key: { org_id: orgId, namespace: LEGACY_WORKING_MEMORY, record_key: rest },
          values: { subject_id: place.subjectId, thread_id: place.threadId, run_id: null, family_root_id: null, value: jsonValue(engine, data), rev: whole(engine, 'rev', 1), created_at: at, updated_at: at },
        };
      const won = engine.family === 'mongo'
        ? await engine.transaction((tx) => mongoInsertIfAbsent(tx, key), { label: 'upgrade.workingMemory' })
        : await engine.transaction((tx) => firstWinsInsert(tx, key), { label: 'upgrade.workingMemory' });
      // Listed whether this call or an earlier one (before a kill) wrote it: the report is the store's.
      if (place.to === 'legacy') out.legacy.push(full);
      else if (place.moved) out.moved.push(full);
      if (won === 'existed') out.existed++; else out.copied++;
    }
    after = page.next;
  } while (after !== undefined);
  return out;
}
