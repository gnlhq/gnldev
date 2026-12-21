// DatasetsManager — dataset VERSION HISTORY + experiment
// records + experiment COMPARISON (regression/improvement deltas). Store-backed → persistence comes
// free from the store behind the journal, and the studio can read from the same store.
//
// Records (':' is FORBIDDEN in ids so the keys stay unambiguous — validated below):
//   evals:dataset   <dsId>:v<N>      → the Nth version of the dataset definition ({ dataset, at, hash })
//   evals:dataset   <dsId>:latest    → { version: N }
//   evals:experiment <dsId>:<expId>  → experiment record ({ result, at, label, datasetVersion })
import { stableStringify, assertJournalGuarantees, recordsOf } from '@gnldev/durable';
import type { Journal } from '@gnldev/durable';
import type { Scorer } from './scorer.js';
import { evalDataset } from './dataset.js';
import type { Dataset, EvalRunner, EvalDatasetResult } from './dataset.js';
import { refuseUnknownNames } from '@gnldev/options';
import { RUN_EXPERIMENT_NAMES } from './option-names.js';

export interface DatasetVersion {
  version: number;
  at: number;
  dataset: Dataset;
}

export interface ExperimentRecord {
  id: string;
  datasetId: string;
  /** The dataset version the experiment ran against (latest at the time). */
  datasetVersion: number;
  at: number;
  /** Free-form label (e.g. 'gpt-4o + new-prompt'). */
  label?: string;
  result: EvalDatasetResult;
}

export interface ExperimentDiff {
  datasetId: string;
  baseline: string;
  candidate: string;
  /** Scorer name → total (average) delta. */
  aggregate: Record<string, { baseline: number; candidate: number; delta: number }>;
  /** (case, scorer) pairs whose score CHANGED (delta = candidate - baseline). */
  changes: { caseId: string; scorer: string; baseline: number; candidate: number; delta: number }[];
  regressions: number;
  improvements: number;
}

const ID_RE = /^[^:\s]+$/; // ':' is the journal key separator; whitespace is also forbidden for readability
function assertId(kind: string, id: string): void {
  if (!ID_RE.test(id)) throw new Error(`@gnldev/evals DatasetsManager: ${kind} id cannot contain ':' or whitespace ('${id}')`);
}

export interface RunExperimentOptions {
  dataset?: Dataset; // if given, saveDataset (versioning) runs first
  datasetId?: string; // if given, the latest saved version is used
  run: EvalRunner;
  scorers: Scorer[];
  /** Experiment id (time-based if not given). The SAME id is not run a second time — returns the saved result (idempotent). */
  experimentId?: string;
  label?: string;
  /** For testability: "now" (default Date.now). */
  now?: number;
}

/** Journal-based dataset/experiment manager. */
export function createDatasetsManager(journal: Journal) {
  assertJournalGuarantees(journal, 'createDatasetsManager');
  const records = recordsOf(journal, 'createDatasetsManager');
  const DEF = 'evals:dataset';
  const EXP = 'evals:experiment';

  /** Save a versioned dataset: if the content is UNCHANGED, no new version is opened (hash comparison). */
  async function saveDataset(dataset: Dataset, now: number = Date.now()): Promise<DatasetVersion> {
    assertId('dataset', dataset.id);
    const hash = stableStringify(dataset);
    const latest = (await records.getRecord<{ version: number }>(DEF, `${dataset.id}:latest`))?.value;
    if (latest) {
      const cur = (await records.getRecord<{ dataset: Dataset; at: number; hash: string }>(DEF, `${dataset.id}:v${latest.version}`))?.value;
      if (cur && cur.hash === hash) return { version: latest.version, at: cur.at, dataset: cur.dataset };
    }
    const version = (latest?.version ?? 0) + 1;
    await records.putRecord(DEF, `${dataset.id}:v${version}`, { dataset, at: now, hash });
    await records.putRecord(DEF, `${dataset.id}:latest`, { version });
    return { version, at: now, dataset };
  }

  async function getDataset(dsId: string, version?: number): Promise<DatasetVersion | undefined> {
    const v = version ?? (await records.getRecord<{ version: number }>(DEF, `${dsId}:latest`))?.value.version;
    if (v == null) return undefined;
    const rec = (await records.getRecord<{ dataset: Dataset; at: number }>(DEF, `${dsId}:v${v}`))?.value;
    return rec ? { version: v, at: rec.at, dataset: rec.dataset } : undefined;
  }

  /** All versions of a dataset (ascending). */
  async function listVersions(dsId: string): Promise<{ version: number; at: number; cases: number }[]> {
    const rows = await records.listRecords<{ dataset: Dataset; at: number }>(DEF, `${dsId}:v`);
    const out: { version: number; at: number; cases: number }[] = [];
    for (const row of rows) {
      const v = Number(row.key.slice(`${dsId}:v`.length));
      if (!Number.isFinite(v)) continue;
      const rec = row.value;
      if (rec) out.push({ version: v, at: rec.at, cases: rec.dataset.cases.length });
    }
    return out.sort((a, b) => a.version - b.version);
  }

  /**
   * Run and record an experiment. If `experimentId` is given, it's IDEMPOTENT: a second call with the
   * same id does NOT re-run evalDataset, it returns the saved result (evalDataset's own
   * case-memoization is already journaled; this layer also deduplicates the experiment META record).
   */
  async function runExperiment(opts: RunExperimentOptions): Promise<ExperimentRecord> {
    refuseUnknownNames('runExperiment', opts, RUN_EXPERIMENT_NAMES);
    const now = opts.now ?? Date.now();
    let dsv: DatasetVersion | undefined;
    if (opts.dataset) dsv = await saveDataset(opts.dataset, now);
    else if (opts.datasetId) dsv = await getDataset(opts.datasetId);
    if (!dsv) throw new Error('@gnldev/evals DatasetsManager: dataset not found (give a dataset or a saved datasetId)');

    const expId = opts.experimentId ?? `e${now.toString(36)}`;
    assertId('experiment', expId);
    const key = `${dsv.dataset.id}:${expId}`;
    const existing = (await records.getRecord<ExperimentRecord>(EXP, key))?.value;
    if (existing) return existing;

    // scope = dataset+experiment: DIFFERENT experiments on the same dataset don't see each other's
    // memoized cases; a crash-resume of the SAME experiment does (resumable suite is preserved).
    const result = await evalDataset({ dataset: dsv.dataset, run: opts.run, scorers: opts.scorers, journal, scope: `${dsv.dataset.id}:exp:${expId}` });
    const rec: ExperimentRecord = {
      id: expId, datasetId: dsv.dataset.id, datasetVersion: dsv.version, at: now,
      ...(opts.label ? { label: opts.label } : {}), result,
    };
    if ((await records.appendRecord(EXP, key, rec)) === 'existed') return (await records.getRecord<ExperimentRecord>(EXP, key))!.value; // winner of the race
    return rec;
  }

  async function getExperiment(dsId: string, expId: string): Promise<ExperimentRecord | undefined> {
    return (await records.getRecord<ExperimentRecord>(EXP, `${dsId}:${expId}`))?.value;
  }

  /** A dataset's experiments (ascending by time). */
  async function listExperiments(dsId: string): Promise<{ id: string; at: number; label?: string; datasetVersion: number; aggregate: Record<string, number> }[]> {
    const rows = await records.listRecords<ExperimentRecord>(EXP, `${dsId}:`);
    const out: { id: string; at: number; label?: string; datasetVersion: number; aggregate: Record<string, number> }[] = [];
    for (const row of rows) {
      const rec = row.value;
      if (rec) out.push({ id: rec.id, at: rec.at, label: rec.label, datasetVersion: rec.datasetVersion, aggregate: rec.result.aggregate });
    }
    return out.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  }

  /** Compare two experiments: aggregate deltas + (case, scorer) pairs whose score changed. */
  async function compare(dsId: string, baselineId: string, candidateId: string): Promise<ExperimentDiff> {
    const [base, cand] = await Promise.all([getExperiment(dsId, baselineId), getExperiment(dsId, candidateId)]);
    if (!base || !cand) throw new Error(`@gnldev/evals DatasetsManager: experiment not found ('${!base ? baselineId : candidateId}')`);

    const aggregate: ExperimentDiff['aggregate'] = {};
    for (const name of new Set([...Object.keys(base.result.aggregate), ...Object.keys(cand.result.aggregate)])) {
      const b = base.result.aggregate[name] ?? 0;
      const c = cand.result.aggregate[name] ?? 0;
      aggregate[name] = { baseline: b, candidate: c, delta: c - b };
    }

    const baseCases = new Map(base.result.cases.map((c) => [c.caseId, c]));
    const changes: ExperimentDiff['changes'] = [];
    for (const cc of cand.result.cases) {
      const bc = baseCases.get(cc.caseId);
      if (!bc) continue; // new case → delta is meaningless (aggregate already reflects it)
      for (const scorer of Object.keys(cc.scores)) {
        const b = bc.scores[scorer]?.score ?? 0;
        const c = cc.scores[scorer]?.score ?? 0;
        if (b !== c) changes.push({ caseId: cc.caseId, scorer, baseline: b, candidate: c, delta: c - b });
      }
    }
    changes.sort((a, b) => a.delta - b.delta); // worst regression first
    return {
      datasetId: dsId, baseline: baselineId, candidate: candidateId, aggregate, changes,
      regressions: changes.filter((c) => c.delta < 0).length,
      improvements: changes.filter((c) => c.delta > 0).length,
    };
  }

  return { saveDataset, getDataset, listVersions, runExperiment, getExperiment, listExperiments, compare };
}
