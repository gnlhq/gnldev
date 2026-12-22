// Reads a run's recorded processor step through the engine's own entry, without recording anything: the compute it hands
// is never allowed to finish, so a step with no record leaves none (a record that exists answers before the compute runs).
import type { Journal } from '../../src/journal.js';
import { durableProcessorStep } from '../../src/processor.js';

const NOT_RECORDED = Symbol('not recorded');

/** `{ recorded: true, v }` when the run holds the step, else `{ recorded: false }`. */
export async function readProcessorStep<T = unknown>(journal: Journal, runId: string, name: string): Promise<{ recorded: true; v: T } | { recorded: false }> {
  try {
    const v = await durableProcessorStep<T>(journal, runId, name, () => { throw NOT_RECORDED; });
    return { recorded: true, v };
  } catch (e) {
    if (e === NOT_RECORDED) return { recorded: false };
    throw e;
  }
}
