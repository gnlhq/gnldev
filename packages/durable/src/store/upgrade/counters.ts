// THE COUNTERS' COPY (plan A15, revision 15, PL77a, PL78b, PL78c; design §7b `counters`): today's `gnl_counters`
// rows, read from the renamed table by its primary key, page by page:
//   - a key of NO engine family (a developer's `incrBy`) goes to namespace `user`: `org_id` from today's
//     `org:<o>:` prefix, else `''`; `counter_key` the rest of the key; `field` and `value` as they are; `updated_at`
//     the upgrade's STORE_NOW(); `subject_id` NULL;
//   - `suggstats:<lessonKey>` goes to namespace `suggstats` with `counter_key = <lessonKey>` and `subject_id` the
//     `<res>` of a `lesson:res:<res>:<id>` lesson key, else NULL;
//   - a row of another engine family (`__metrics__:` by `legacy-metrics`, `__usage__`, a run's limits counters, a workflow step's attempts) is not
//     copied here: each family is mapped to its columns by its own conversion (the run's limits by `legacy-runs`).
// THE FAMILY MAP is the one `incrBy` refuses by (`system/rules.ts` `engineCounterFamily`): the same answer for the
// same key, at the upgrade and at every later `incrBy`.
// RESUMABLE: each page is one transaction of first-wins inserts, so a page replayed after a kill inserts nothing twice.
import { mongoBytes } from '../mongo-engine.js';
import type { Engine } from '../port.js';
import { firstWinsInsert, mongoInsertIfAbsent } from '../sql-helpers.js';
import { COUNTER_SUGGSTATS, COUNTER_USER, engineCounterFamily, sha256 } from '../system/rules.js';
import { STORE_NOW } from '../time.js';
import { scopeOf } from './carry.js';
import { isMetricsCounterKey } from './metrics.js';
import { legacyTableExists, readLegacyPage, LEGACY_PAGE } from './legacy.js';
import { requireOptionalPeer } from '../../optional-peer.js';

export interface CountersCopyReport {
  readonly copied: number;
  /** Rows already there (a page replayed after a kill). */
  readonly existed: number;
  /** Rows of an engine family, by family, left to that family's conversion. */
  readonly byFamily: Readonly<Record<string, number>>;
}

interface Target { orgId: string; namespace: string; key: string; field: string; value: number; subjectId: string | null }

/** Where one 0.18 counter row goes, or the engine family that owns it. */
export function counterTarget(key: string, field: string, value: number): Target | { family: string } {
  const { orgId, rest } = scopeOf(key);
  // Today's metrics counters (`metrics.ts:33-56`) are an engine family the store's `engineCounterFamily` does not list:
  // `legacy-metrics` carries them into `daily_stats` and `daily_scores`.
  if (isMetricsCounterKey(rest)) return { family: 'metrics' };
  const family = engineCounterFamily(rest);
  if (family === undefined) return { orgId, namespace: COUNTER_USER, key: rest, field, value, subjectId: null };
  if (family !== 'suggstats') return { family };
  const lessonKey = rest.slice('suggstats:'.length);
  const m = /^lesson:res:(.+):[^:]*$/.exec(lessonKey);
  return { orgId, namespace: COUNTER_SUGGSTATS, key: lessonKey, field, value, subjectId: m ? m[1]! : null };
}

const double = (n: number): unknown => new (requireOptionalPeer<{ Double: new (n: number) => unknown }>('mongodb').Double)(n);

export async function copyLegacyCounters(engine: Engine): Promise<CountersCopyReport> {
  let copied = 0;
  let existed = 0;
  const byFamily: Record<string, number> = {};
  if (!(await legacyTableExists(engine, 'counters'))) return { copied, existed, byFamily };
  let after: unknown[] | undefined;
  do {
    const page = await readLegacyPage(engine, 'counters', after, LEGACY_PAGE);
    const targets: Target[] = [];
    for (const r of page.rows) {
      const t = counterTarget(String(r.key), String(r.field), Number(r.value));
      if ('family' in t) byFamily[t.family] = (byFamily[t.family] ?? 0) + 1;
      else targets.push(t);
    }
    if (targets.length) {
      const won = engine.family === 'mongo'
        ? await engine.transaction(async (tx) => {
          const out: string[] = [];
          for (const t of targets) {
            out.push(await mongoInsertIfAbsent(tx, {
              table: 'counters',
              key: { org_id: t.orgId, namespace: t.namespace, key_hash: mongoBytes(sha256(t.key)), field_hash: mongoBytes(sha256(t.field)) },
              values: { counter_key: t.key, field: t.field, subject_id: t.subjectId, value: double(t.value), updated_at: STORE_NOW },
            }));
          }
          return out;
        }, { label: 'upgrade.counters' })
        : await engine.transaction(async (tx) => {
          const d = tx.dialect;
          const out: string[] = [];
          for (const t of targets) {
            out.push(await firstWinsInsert(tx, {
              table: 'counters',
              key: { org_id: t.orgId, namespace: t.namespace, key_hash: d.bindBytes(sha256(t.key)), field_hash: d.bindBytes(sha256(t.field)) },
              values: { counter_key: t.key, field: t.field, subject_id: t.subjectId, value: t.value, updated_at: STORE_NOW },
            }));
          }
          return out;
        }, { label: 'upgrade.counters' });
      for (const w of won) if (w === 'inserted') copied++; else existed++;
    }
    after = page.next;
  } while (after !== undefined);
  return { copied, existed, byFamily };
}
