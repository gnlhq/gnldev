// THE RUN'S OWN SMALL RECORDS at the upgrade (B5-S1; design §8 "a processor's step", "a processor's report", "a
// network's route, veto and step records", "a score's memo"): each 0.18 journal record below becomes the run's `steps`
// row under the SAME step key, of the kind the store's records domain writes (store/records/ops.ts), carried by the step
// `legacy-runs` inside the run's one transaction (first wins on each row, its key recorded in gnl_upgrade_moved_keys).
//   - `proc:<name>` (`durableProcessorStep`'s `{ v }`; not a `__gnl_` bookkeeping record, not a side record, not a
//     score's memo) → kind `processor`, `payload` `{ v }`;
//   - `proc:eval:<scorer>` (`memoizeScoring`'s `{ v, basis? }`) → kind `eval`, `payload` `{ v, basis }` (a record with no
//     text `basis` keeps none: the next scorer recomputes it, as 0.18 did);
//   - `procreport:<name>:<phase>` (`{ v: { name, phase, findings, ts } }`) → kind `processor_report`, `payload` `{ v }`;
//   - `net:route:<i>`, `net:route:final`, `net:step:<i>`, `net:veto:<i>` (`{ v }`) → kind `network`, `payload` `{ v }`.
// 0.18 wrote `{ v: undefined }` as `{}`, which its readers answered as `undefined`: such a record is carried as
// `{ v: undefined }` (the payload codec keeps `undefined`). A record that is no object, or a key the store's gate
// refuses, is not carried (it stays in the journal) and the run is listed. Pure over the run's records.
import { gateId } from '../values.js';
import type { RecordKind } from '../records/ops.js';
import { placesSideRecord } from './sides.js';

export interface CarriedRecord { stepKey: string; kind: RecordKind; payload: Record<string, unknown>; atMs: number }

const PROCESSOR = /^proc:(?!__gnl_)(?!eval:)./;
const SCORE = /^proc:eval:./;
const REPORT = /^procreport:.+:[^:]+$/;
const NETWORK = /^net:(?:route:(?:\d+|final)|step:\d+|veto:\d+)$/;

/** The kind a run record of these families is carried as, or undefined (not one of them). */
export function runRecordKind(rest: string): RecordKind | undefined {
  if (SCORE.test(rest)) return 'eval';
  if (PROCESSOR.test(rest) && !placesSideRecord(rest)) return 'processor';
  if (REPORT.test(rest)) return 'processor_report';
  if (NETWORK.test(rest)) return 'network';
  return undefined;
}

/** A run record this step carries (see the file's head). */
export const placesRunRecord = (rest: string): boolean => runRecordKind(rest) !== undefined;

export function carriedRecords(recs: ReadonlyArray<{ rest: string; value: unknown; createdAt: number }>): { rows: CarriedRecord[]; carried: string[]; unreadable: boolean } {
  const out = { rows: [] as CarriedRecord[], carried: [] as string[], unreadable: false };
  for (const r of recs) {
    const kind = runRecordKind(r.rest);
    if (kind === undefined) continue;
    const v = r.value;
    let stepKey: string;
    try { stepKey = gateId('stepKey', r.rest); } catch { out.unreadable = true; continue; }
    if (v === null || typeof v !== 'object' || Array.isArray(v)) { out.unreadable = true; continue; }
    const rec = v as { v?: unknown; basis?: unknown };
    const payload: Record<string, unknown> = { v: rec.v };
    if (kind === 'eval' && typeof rec.basis === 'string') payload.basis = rec.basis;
    out.rows.push({ stepKey, kind, payload, atMs: r.createdAt });
    out.carried.push(r.rest);
  }
  return out;
}

/**
 * THE RUN'S EVENT LOG and its delivery mark (B5-S2, EKSİK 7b; design §8 "append a run event", "deliver a run's completion
 * notice"): each `ev:<seq>` record (`{ v?, seq, kind, data, step, at }`, run-events.ts) becomes the run's `run_events` row
 * `(org_id, run_id, seq)` with `v` = 1, `payload` = `{ kind, data, step }` and `created_at` = the event's `at` (else the
 * record's write time); `ev-delivered` (`{ at, state }`) becomes the run's `completion_delivered_at`. A record whose seq
 * is not its key's, or that is no object with a text `kind`, is not carried (it stays in the journal) and the run is
 * listed. Pure over the run's records.
 */
const EVENT = /^ev:(\d{10})$/;
export const placesEvent = (rest: string): boolean => EVENT.test(rest) || rest === 'ev-delivered';
export interface CarriedEvent { seq: number; payload: Record<string, unknown>; atMs: number }
export function carriedEvents(recs: ReadonlyArray<{ rest: string; value: unknown; createdAt: number }>): { rows: CarriedEvent[]; deliveredAtMs: number | null; carried: string[]; unreadable: boolean } {
  const out = { rows: [] as CarriedEvent[], deliveredAtMs: null as number | null, carried: [] as string[], unreadable: false };
  for (const r of recs) {
    const v = r.value as { seq?: unknown; kind?: unknown; data?: unknown; step?: unknown; at?: unknown } | null;
    const ok = v !== null && typeof v === 'object' && !Array.isArray(v);
    if (r.rest === 'ev-delivered') {
      if (!ok) { out.unreadable = true; continue; }
      out.deliveredAtMs = typeof v.at === 'number' && Number.isFinite(v.at) ? v.at : r.createdAt;
      out.carried.push(r.rest);
      continue;
    }
    const m = EVENT.exec(r.rest);
    if (!m) continue;
    if (!ok || v.seq !== Number(m[1]) || typeof v.kind !== 'string' || v.kind === '') { out.unreadable = true; continue; }
    const payload: Record<string, unknown> = { kind: v.kind, ...(v.data !== undefined ? { data: v.data } : {}), ...(typeof v.step === 'number' ? { step: v.step } : {}) };
    out.rows.push({ seq: v.seq, payload, atMs: typeof v.at === 'number' && Number.isFinite(v.at) ? v.at : r.createdAt });
    out.carried.push(r.rest);
  }
  return out;
}
