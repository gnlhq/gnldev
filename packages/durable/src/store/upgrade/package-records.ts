// THE PACKAGES' KEPT RECORDS (the lab, the evals, the optimizer and the Studio lab; §7b `ext_records`, §7d
// `person_records`): 0.18 kept them as journal keys of each scope (the root's, and each organization's under
// `org:<id>:`, `scopedKey`); today's writers keep them as the store's records, and their readers read nothing else.
// Carried by the step `legacy-suggestions` (after `legacy-runs`: a run's experiment takes its labels from its run's
// row), in one pass over the journal table:
//   - `kept:res:<n>.<person>:lab:scenario:<agent>:<id>` (a person's saved scenario, 0.18 `personRecordKey`) → the
//     `person_records` row `(subject_id = <person>, namespace 'lab:scenario', record_key = <agent>:<id>)`;
//     `__lab__:scenario:<agent>:<id>` (a scenario that names no person) → the `ext_records` row (`lab:scenario`,
//     `<agent>:<id>`). `<agent>` stays URI-encoded, as `scenarioKey` writes it.
//   - `ds:def:<rest>` (a dataset's version and its `latest` mark) → `ext_records` (`evals:dataset`, `<rest>`);
//     `ds:exp:<rest>` (an experiment) → (`evals:experiment`, `<rest>`).
//   - `__optimizer__:exp:<rest>` (a kept replay) → (`optimizer:exp`, `<rest>`).
//   - `__lab__:exp:<rest>` (an agent's best-form experiment) → (`lab:exp`, `<rest>`);
//     `<run>:derived:lab:exp:<kind>:<stamp>` (an experiment on a run) → (`lab:exp`, `<kind>:<encoded run>:<stamp>`),
//     labelled as Studio labels it (`labelsOfRun`): the run's id, and its family root and person from the run's row
//     (a run the store does not hold: its id only), so the run's purge and its person's erasure reach it.
// A row holds the record's value whole (the payload codec, as `putRecord` / `putPersonRecord` write it), an
// `ext_records` row its journal row's time; the readers keep their own checks (a scenario's `v`, its agent). Each row
// first-wins in its own transaction with its 0.18 key recorded as moved (moved-keys.ts). A `null` value is a deletion
// and carries nothing. A record the store cannot hold (no object, an id the store refuses): an organization's is
// listed under `unreadable` and stays; one about a person (a person's scenario, an experiment on a run) is a DROPPED
// key (moved-keys.ts), recorded as moved in its own transaction and listed under `dropped`.
//   - Studio's records: `__studio_wf__<name>` (a managed workflow; no separator, as 0.18's `WF_STORE_PRE + name`) →
//     (`studio:workflow`, `<name>`); `__studio_agent__:<name>` (an agent's versions) → (`studio:agent`, `<name>`);
//     `__alert__:<id>` (an alert marker, `appendLog`'s `{ id, payload, at }`) → (`studio:alert`, `<id>`), the form
//     `appendLog('__alert__', …)` and Studio's `appendRecord` write. A workflow deleted in 0.18 (`put(key, null)`) is a
//     `null` value and carries nothing.
// RESUMABLE: a second run changes nothing.
import { StoreValueError } from '../errors.js';
import type { MongoEngine } from '../mongo-engine.js';
import type { Engine } from '../port.js';
import { firstWinsInsert, mongoInsertIfAbsent } from '../sql-helpers.js';
import { gateId, payloadText } from '../values.js';
import { carriedTime, scopeOf, whole } from './carry.js';
import { journalValue, legacyRows, legacyTableExists } from './legacy.js';
import { recordMoved } from './moved-keys.js';

export interface PackageRecordsReport {
  /** Rows carried, by namespace. */
  readonly carried: Readonly<Record<string, number>>;
  /** Rows already there (an earlier run): left as they are. */
  readonly existed: number;
  /** 0.18 keys of an organization's records the store could not hold: not carried, they stay. */
  readonly unreadable: readonly string[];
  /** 0.18 keys of records about a person the store could not hold: not carried, deleted with the moved keys. */
  readonly dropped: readonly string[];
}

type Labels = { subject_id: string | null; run_id: string | null; family_root_id: string | null };
type Place =
  | { table: 'ext_records'; namespace: string; key: string; person: boolean; run?: string }
  | { table: 'person_records'; namespace: string; key: string; subject: string };

const PERSON = 'kept:res:';
const SCENARIO = 'lab:scenario:';
const FLAT: ReadonlyArray<readonly [string, string]> = [
  ['__lab__:scenario:', 'lab:scenario'],
  ['__lab__:exp:', 'lab:exp'],
  ['__optimizer__:exp:', 'optimizer:exp'],
  ['ds:def:', 'evals:dataset'],
  ['ds:exp:', 'evals:experiment'],
  ['__studio_wf__', 'studio:workflow'],
  ['__studio_agent__:', 'studio:agent'],
  ['__alert__:', 'studio:alert'],
];
/** `<run>:derived:lab:exp:<kind>:<stamp>` (Studio 0.18 `runRecordPrefix(run, 'derived') + 'lab:exp:' + kind + ':' + stamp`). */
const RUN_EXPERIMENT = /^(.+):derived:lab:exp:(explain|capsule|thread):([^:]+)$/;

/** Where a 0.18 key of these families goes, or undefined (not one of them). Pure. */
export function placeOf(rest: string): Place | undefined {
  if (rest.startsWith(PERSON)) {
    // `kept:res:<length>.<id>:<rest>`: the id's length is in the key (0.18 `personRecordPrefix`).
    const tail = rest.slice(PERSON.length);
    const dot = tail.indexOf('.');
    const n = Number(tail.slice(0, dot));
    if (dot <= 0 || !/^\d+$/.test(tail.slice(0, dot)) || !Number.isSafeInteger(n)) return undefined;
    const subject = tail.slice(dot + 1, dot + 1 + n);
    const after = tail.slice(dot + 1 + n);
    if (subject.length !== n || !after.startsWith(`:${SCENARIO}`)) return undefined;
    return { table: 'person_records', namespace: 'lab:scenario', key: after.slice(SCENARIO.length + 1), subject };
  }
  for (const [pre, namespace] of FLAT) if (rest.startsWith(pre)) return { table: 'ext_records', namespace, key: rest.slice(pre.length), person: false };
  const m = RUN_EXPERIMENT.exec(rest);
  if (m) return { table: 'ext_records', namespace: 'lab:exp', key: `${m[2]}:${encodeURIComponent(m[1]!)}:${m[3]}`, person: true, run: m[1]! };
  return undefined;
}

/** A run's labels from its row, as `labelsOfRun` reads them (a run with no row: its id only). */
async function runLabels(engine: Engine, orgId: string, runId: string): Promise<Labels> {
  if (engine.family === 'mongo') {
    const r = await (engine as MongoEngine).coll('runs').findOne({ org_id: orgId, run_id: runId }, { projection: { family_root_id: 1, subject_id: 1 } });
    const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
    return { run_id: runId, family_root_id: r ? s(r.family_root_id) : null, subject_id: r ? s(r.subject_id) : null };
  }
  const d = engine.dialect;
  const [r] = (await engine.query(`SELECT family_root_id, subject_id FROM ${d.table('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId])).rows;
  return { run_id: runId, family_root_id: r ? d.readText(r.family_root_id) : null, subject_id: r ? d.readText(r.subject_id) : null };
}

const isObject = (v: unknown): boolean => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The carry (see the file's head). */
export async function moveLegacyPackageRecords(engine: Engine): Promise<PackageRecordsReport> {
  const out = { carried: {} as Record<string, number>, existed: 0, unreadable: [] as string[], dropped: [] as string[] };
  if (!(await legacyTableExists(engine, 'run_journal'))) return out;
  const insert = (table: string, key: Record<string, unknown>, values: Record<string, unknown>, legacyKey: string) => engine.family === 'mongo'
    ? engine.transaction(async (tx) => { const w = await mongoInsertIfAbsent(tx, { table, key, values }); await recordMoved(tx, [legacyKey]); return w; }, { label: 'upgrade.package-records' })
    : engine.transaction(async (tx) => { const w = await firstWinsInsert(tx, { table, key, values }); await recordMoved(tx, [legacyKey]); return w; }, { label: 'upgrade.package-records' });
  for await (const row of legacyRows(engine, 'run_journal')) {
    const legacyKey = String(row.key);
    const { orgId, rest } = scopeOf(legacyKey);
    const place = placeOf(rest);
    if (!place) continue;
    const value = journalValue(row);
    if (value === null) continue; // a deletion: nothing to carry
    const aboutPerson = place.table === 'person_records' || place.person;
    let won: 'inserted' | 'existed';
    try {
      if (!isObject(value)) throw new StoreValueError('value', 'is no record (not an object)');
      if (place.key === '') throw new StoreValueError('key', 'is empty');
      const text = payloadText(value);
      const o = gateId('orgId', orgId);
      if (place.table === 'person_records') {
        won = await insert('person_records', { org_id: o, subject_id: gateId('subjectId', place.subject), namespace: place.namespace, record_key: gateId('key', place.key) }, { value: text }, legacyKey);
      } else {
        const labels: Labels = place.run !== undefined ? await runLabels(engine, o, gateId('runId', place.run)) : { subject_id: null, run_id: null, family_root_id: null };
        const at = carriedTime(engine, typeof row.created_at === 'number' ? row.created_at : 0);
        won = await insert('ext_records', { org_id: o, namespace: place.namespace, record_key: gateId('key', place.key) }, {
          subject_id: labels.subject_id, thread_id: null, run_id: labels.run_id, family_root_id: labels.family_root_id,
          value: text, rev: whole(engine, 'rev', 1), created_at: at, updated_at: at,
        }, legacyKey);
      }
    } catch (e) {
      if (!(e instanceof StoreValueError)) throw e;
      if (aboutPerson) {
        await engine.transaction((tx) => recordMoved(tx as never, [legacyKey]), { label: 'upgrade.package-records.drop' });
        out.dropped.push(legacyKey);
      } else out.unreadable.push(legacyKey);
      continue;
    }
    if (won === 'inserted') out.carried[place.namespace] = (out.carried[place.namespace] ?? 0) + 1;
    else out.existed++;
  }
  return out;
}
