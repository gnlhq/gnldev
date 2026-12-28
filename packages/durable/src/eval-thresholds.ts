// DID AN EVALUATION SUITE PASS: the one rule. `@gnldev/evals` exports it (`checkEvalThresholds`, `assertEvalThresholds`),
// `gnl eval` ends its exit code with it, and Studio's gate before a version is promoted asks it. It lives here because
// Studio carries no dependency on `@gnldev/evals` (whose judges need the `ai` package).

/** What the rule reads of a suite's result (`@gnldev/evals` `EvalDatasetResult`). */
export interface EvalSuiteScores {
  readonly cases: readonly { readonly caseId: string; readonly scores: Readonly<Record<string, { score: number; reason?: string }>>; readonly error?: string }[];
  readonly aggregate: Readonly<Record<string, number>>;
}

/**
 * What one scorer must reach for a suite to pass. A number is the least mean (`{ mean: n }`); `every`
 * is the least score of each case. Scores are 0–1, higher is better, as every built-in scorer reports.
 */
export type EvalThreshold = number | { mean?: number; every?: number };

/** One way a suite fell short. */
export interface EvalThresholdFailure {
  scorer: string;
  /** `mean` / `every`: under the threshold; `missing`: the suite has no scorer by that name; `case-error`: a case did not finish. */
  rule: 'mean' | 'every' | 'missing' | 'case-error';
  want?: number;
  got?: number;
  caseId?: string;
  reason?: string;
}

/** One failure as one sentence. */
export function describeEvalFailure(f: EvalThresholdFailure): string {
  switch (f.rule) {
    case 'missing': return `${f.scorer}: no scorer by this name in the suite (a misspelled name would otherwise pass unchecked)`;
    case 'case-error': return `case ${f.caseId}: did not finish — ${f.reason ?? 'error'}`;
    case 'mean': return `${f.scorer}: mean ${fmt(f.got)} < ${fmt(f.want)}`;
    case 'every': return `${f.scorer}: case ${f.caseId} scored ${fmt(f.got)} < ${fmt(f.want)}${f.reason ? ` (${f.reason})` : ''}`;
  }
}
const fmt = (n: number | undefined) => (n === undefined ? '?' : n.toFixed(3));

function bound(scorer: string, rule: string, v: unknown): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
    throw new TypeError(`@gnldev/evals: threshold ${scorer}.${rule} is a number from 0 to 1 (scores are 0–1)`);
  }
  return v;
}

/**
 * Holds a suite's result to thresholds, per scorer. A case that did not finish fails the suite whatever
 * the thresholds say, and whether or not there are any (`thresholds` may be left out: the check is then
 * only that every case finished) — its scores count as 0 in the means, but a suite that crashed on a
 * case has not passed. A threshold naming a scorer the suite does not have fails too, so a typo cannot pass a gate.
 */
export function checkEvalThresholds(
  result: EvalSuiteScores,
  thresholds: Record<string, EvalThreshold> = {},
): { pass: boolean; failures: EvalThresholdFailure[] } {
  const failures: EvalThresholdFailure[] = [];
  // `Array.from`: a suite stopped by its `signal` leaves a hole for each case it never started, and a hole is no pass.
  Array.from(result.cases).forEach((c, i) => {
    if (c === undefined) failures.push({ scorer: '*', rule: 'case-error', caseId: `#${i + 1}`, reason: 'the suite was stopped before this case ran' });
    else if (c.error !== undefined) failures.push({ scorer: '*', rule: 'case-error', caseId: c.caseId, reason: c.error });
  });
  for (const [scorer, t] of Object.entries(thresholds)) {
    const rule = typeof t === 'number' ? { mean: t } : t;
    if (rule === null || typeof rule !== 'object') throw new TypeError(`@gnldev/evals: threshold ${scorer} is a number or { mean?, every? }`);
    const mean = bound(scorer, 'mean', rule.mean);
    const every = bound(scorer, 'every', rule.every);
    if (mean === undefined && every === undefined) throw new TypeError(`@gnldev/evals: threshold ${scorer} names neither \`mean\` nor \`every\``);
    if (!(scorer in result.aggregate)) { failures.push({ scorer, rule: 'missing' }); continue; }
    // Written as "not at least": a mean that is not a number reaches nothing.
    if (mean !== undefined && !(result.aggregate[scorer]! >= mean)) failures.push({ scorer, rule: 'mean', want: mean, got: result.aggregate[scorer] });
    if (every !== undefined) {
      for (const c of result.cases) {
        if (c === undefined || c.error !== undefined) continue; // already a case-error
        const s = c.scores[scorer];
        const got = s?.score ?? 0;
        if (!(got >= every)) failures.push({ scorer, rule: 'every', want: every, got, caseId: c.caseId, ...(s?.reason ? { reason: s.reason } : {}) });
      }
    }
  }
  return { pass: failures.length === 0, failures };
}
