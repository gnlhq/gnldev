// The rule itself is `@gnldev/durable`'s (`eval-thresholds.ts`), where Studio's promote gate reads the same one.
import { checkEvalThresholds, describeEvalFailure, type EvalThreshold, type EvalThresholdFailure } from '@gnldev/durable';
import type { EvalDatasetResult } from './dataset.js';

export { checkEvalThresholds, type EvalThreshold, type EvalThresholdFailure };

/** Thrown by `assertEvalThresholds`; `failures` says which scorer, which rule, which case. */
export class EvalThresholdError extends Error {
  readonly failures: EvalThresholdFailure[];
  constructor(datasetId: string, failures: EvalThresholdFailure[]) {
    super(`@gnldev/evals: dataset '${datasetId}' fell short:\n${failures.map((f) => `  ${describeEvalFailure(f)}`).join('\n')}`);
    this.name = 'EvalThresholdError';
    this.failures = failures;
  }
}

/** `checkEvalThresholds`, throwing `EvalThresholdError` when it does not pass — for a test (Vitest, Jest, node:test). */
export function assertEvalThresholds(result: EvalDatasetResult, thresholds: Record<string, EvalThreshold> = {}): void {
  const { pass, failures } = checkEvalThresholds(result, thresholds);
  if (!pass) throw new EvalThresholdError(result.datasetId, failures);
}
