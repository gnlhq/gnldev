// A WORKFLOW RUN'S RECORDS (plan A15, D:6172, D:6175; design §4.1 the `wf_*` columns, §4.3 `steps` kind `workflow`,
// `run_waits`): planned from the run's records and its registry record, written in the run's own transaction.
//   - the registry record `wfrun:<runId>` (`workflow.ts:1262-1283`, the top-level key, read by its exact key):
//     `wf_status` = its `status` (`suspended | completed | canceled`, or `forked` from the fork's record
//     `{ status: 'forked', forkedFrom: { runId, fromStepId } }`, `:1376-1379`), `wf_step_id` = `stepId`,
//     `forked_from_run_id`/`forked_from_step_id` from `forkedFrom`, `suspend_seq` = `suspendSeq` (0 when absent, as
//     `asRunStatus` reads it), `entity_name` the record's `workflowName` where the run has none;
//   - a SUSPENDED status: its wait, `run_waits` (`wait_key` = `waitId`, `waiting`, `step_id`, `reason`, `wait_kind`
//     by `waitKindOf`, `wake_at` a time wait's `untilMs`, `suspend_seq`), and its 1 in `suspended_count`, as the suspend
//     writes them (paths.ts);
//   - each step's output `<run>:wf:<rest>` (its record as written, the void record included) → a `steps` row
//     (`wf:<rest>`, kind `workflow`, `succeeded`, payload); its claim `<key>:_claim` `{ startedAt, released?, failed? }`
//     with no output → `released`, `failed` or `running` (no live worker: the next claim's ladder judges it by age);
//     THE RETRY COUNTER (D:6172): the larger of the two carried, the `incrBy` counter's `n` and the plain record of
//     an earlier version (`readAttempts`, `workflow.ts:1547-1553`); the fallback marker `<key>:_fallback`
//     `{ __gnlFallback, attempts, stepId }` → `fallback_step_key` (`wf:` + the step's own key prefix + `stepId`; the
//     prefix read as the key up to its last `:` or `/`, the marker holding no prefix of its own);
//   - a resume payload `<run>:wf:_resume:<waitId>` → its `run_waits` row's `resume_payload` (`ahead` when the run has
//     not reached the wait, PL52d);
//   - the cancel flag `<run>:wf:_canceled` `{ at, reason? }` → `canceled_at`, `cancel_reason` (`canceled_by = 'caller'`).
import { waitKindOf } from '../steps/rules.js';
import type { Engine } from '../port.js';
import { carriedTime, scopedKey } from './carry.js';
import type { Cell, PlannedRow, RunRec } from './calls.js';
import { journalValue, legacyTableExists, readLegacyRange } from './legacy.js';
import { runRecordPrefix } from '../../run-id-grammar.js';

/** The run's `wf` record family after `<runId>:`, as the grammar spells it (`runRecordPrefix`). */
const WF_REST = runRecordPrefix('', 'wf').slice(1);

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | undefined => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const CONTROL = /:(_claim|attempts|_fallback)$/;

export interface WorkflowPlan {
  /** The `runs` columns this family fills (beside the run's own). */
  readonly runCols: Record<string, Cell>;
  /** The run's `steps` and `run_waits` rows. */
  readonly rows: PlannedRow[];
  /** The registry record's `workflowName`, for `entity_name` where the run has none. */
  readonly workflowName: string | null;
  /** The journal keys these rows hold (recorded in the run's transaction; deleted once every step is done, moved-keys.ts). */
  readonly moved: readonly string[];
  /** The suspension this run's status counts (`suspended_count`): 1 for a suspended run's `waiting` wait, else 0. */
  readonly suspends: number;
}

/** The run records this module places (they are not counted as `deferred`). */
export const placesWorkflowRecord = (rest: string): boolean => rest.startsWith(WF_REST);

/** The run's workflow records planned (see the file's head). */
export async function planWorkflow(engine: Engine, orgId: string, runId: string, recs: readonly RunRec[]): Promise<WorkflowPlan> {
  const full = scopedKey(orgId, runId);
  const [reg] = await readLegacyRange(engine, 'run_journal', scopedKey(orgId, `wfrun:${runId}`), true);
  const status = reg ? obj(journalValue(reg)) : undefined;
  const t = (ms: number | null): Cell => ['time', ms === null ? null : carriedTime(engine, ms)];
  const runCols: Record<string, Cell> = {};
  const rows: PlannedRow[] = [];
  const st = str(status?.status);
  const seq = num(status?.suspendSeq) ?? 0;
  // A registry record of a status the run's columns hold is moved; any other stays.
  const moved: string[] = [];
  if (st === 'suspended' || st === 'completed' || st === 'canceled' || st === 'forked') {
    moved.push(String(reg!.key));
    const from = obj(status!.forkedFrom);
    Object.assign(runCols, {
      wf_status: ['text', st], wf_step_id: ['text', st === 'forked' ? null : str(status!.stepId)], suspend_seq: ['int', seq],
      forked_from_step_id: ['text', st === 'forked' ? str(from?.fromStepId) : null],
      ...(st === 'forked' && str(from?.runId) ? { forked_from_run_id: ['text', str(from!.runId)] } : {}),
    });
  }
  const waits = new Map<string, Record<string, Cell>>();
  const waitKey = (k: string): Record<string, Cell> => {
    let w = waits.get(k);
    if (!w) { w = { state: ['text', 'ahead'] }; waits.set(k, w); }
    return w;
  };
  if (st === 'suspended' && str(status!.waitId)) {
    const reason = status!.reason;
    const kind = waitKindOf(reason);
    const until = num(obj(reason)?.untilMs);
    Object.assign(waitKey(status!.waitId as string), {
      state: ['text', 'waiting'], step_id: ['text', str(status!.stepId)], reason: ['payload', reason ?? null], wait_kind: ['text', kind],
      wake_at: t(kind === 'time' && until !== null ? Math.trunc(until) : null), suspend_seq: ['int', seq],
    });
  }
  // The step rows: outputs, claims, counters and fallback markers, by the step's key.
  const steps = new Map<string, { output?: RunRec; claim?: Record<string, unknown>; claimAt?: number; attempts: number; fallback?: string }>();
  const step = (k: string) => { let s = steps.get(k); if (!s) { s = { attempts: 0 }; steps.set(k, s); } return s; };
  for (const r of recs) {
    if (!r.rest.startsWith(WF_REST)) continue;
    // Every record of the family becomes (part of) a `steps`, `run_waits` or `runs` row below.
    moved.push(r.key);
    const rest = r.rest.slice(WF_REST.length);
    if (rest.startsWith('_resume:')) { waitKey(rest.slice('_resume:'.length)).resume_payload = ['value', r.value]; continue; }
    if (rest === '_canceled') {
      const v = obj(r.value);
      Object.assign(runCols, { canceled_at: t(num(v?.at) ?? r.createdAt), cancel_reason: ['payload', v && 'reason' in v ? v.reason : null], canceled_by: ['text', 'caller'] });
      continue;
    }
    const m = CONTROL.exec(rest);
    if (!m) { step(rest).output = r; continue; }
    const key = rest.slice(0, -m[0].length);
    if (m[1] === '_claim') { step(key).claim = obj(r.value) ?? {}; step(key).claimAt = r.createdAt; }
    else if (m[1] === 'attempts') step(key).attempts = Math.max(step(key).attempts, num(r.value) ?? 0);
    else {
      // The marker `{ __gnlFallback, attempts, stepId }`: the fallback's key is the step's own prefix + its id.
      const v = obj(r.value);
      const fb = str(v?.stepId);
      const cut = Math.max(key.lastIndexOf(':'), key.lastIndexOf('/'));
      if (fb) step(key).fallback = `wf:${cut >= 0 ? key.slice(0, cut + 1) : ''}${fb}`;
      step(key).attempts = Math.max(step(key).attempts, num(v?.attempts) ?? 0);
    }
  }
  // THE RETRY COUNTER's other half: the `incrBy` counter (`<run>:wf:<key>:attempts`, field `n`).
  if (await legacyTableExists(engine, 'counters')) {
    for (const c of await readLegacyRange(engine, 'counters', `${full}:wf:`)) {
      const k = String(c.key).slice(`${full}:wf:`.length);
      if (k.endsWith(':attempts') && String(c.field) === 'n') step(k.slice(0, -':attempts'.length)).attempts = Math.max(step(k.slice(0, -':attempts'.length)).attempts, Number(c.value) || 0);
    }
  }
  for (const [key, s] of steps) {
    // A RECORDED OUTPUT is carried as recorded, `undefined` and `null` included, as the store writes one (its NULL is
    // "no output", which runs the step again). 0.9.0 wrote a void step's output as a raw `undefined`, which 0.18 read as
    // a finished void step only beside the attempt's claim (a sideEffect step: replayed, never fired again) and as no
    // record otherwise (a plain step: run once more). The same two readings here.
    if (s.output && s.output.value === undefined && !s.claim) s.output = undefined;
    const claimState = s.claim?.released === true ? 'released' : s.claim?.failed === true ? 'failed' : s.claim ? 'running' : 'released';
    const started = num(s.claim?.startedAt) ?? s.claimAt ?? s.output?.createdAt ?? null;
    const created = s.output?.createdAt ?? s.claimAt ?? started;
    rows.push({
      table: 'steps', key: { org_id: ['text', orgId], owner_kind: ['text', 'run'], owner_id: ['text', runId], step_key: ['text', `wf:${key}`] },
      values: {
        kind: ['text', 'workflow'], state: ['text', s.output ? 'succeeded' : claimState], claim_started_at: t(started ?? 0), attempts: ['int', s.attempts],
        payload: s.output ? ['value', s.output.value] : ['payload', null], fallback_step_key: ['text', s.fallback ?? null], created_at: t(created ?? 0),
        partial: ['bool', false], estimate_charged: ['bool', false],
      },
    });
  }
  for (const [k, w] of waits) rows.push({ table: 'run_waits', key: { org_id: ['text', orgId], run_id: ['text', runId], wait_key: ['text', k] }, values: w });
  const suspends = st === 'suspended' && str(status!.waitId) ? 1 : 0;
  return { runCols, rows, workflowName: str(status?.workflowName), moved, suspends };
}
