// The workflows of the cross-process tests. A child process and the test run the SAME ones (same step ids), each with its own
// `io`: the child's `hang` says READY and never returns; the test's returns at once.
import { workflow, step, retry } from '@gnldev/workflow';

export interface Io { note(k: string): void; count(k: string): number; hang(what: string): Promise<void> }

export const flows: Record<string, (io: Io) => ReturnType<typeof workflow<any>>> = {
  // retry of 5: the third attempt of `is` hangs (the process dies there).
  'retry-crash': (io) => workflow<number>().then(retry(step('is', async () => {
    io.note('is');
    if (io.count('is') === 3) await io.hang('is-3');
    throw new Error(`is #${io.count('is')}`);
  }), { attempts: 5 })),
  // a paying step that never answers: the process dies inside it, the claim written, the effect possibly done
  'pay-crash': (io) => workflow<number>()
    .then(step('pay', async () => { io.note('pay'); await io.hang('pay'); return 'receipt'; }, { sideEffect: true, claimTtlMs: 1 }))
    .then(step('end', async () => { io.note('end'); return 'done'; })),
  // an unmarked step that works for ever
  'long-body': (io) => workflow<number>()
    .then(step('work', async () => { io.note('work'); await io.hang('work'); return 'x'; }))
    .then(step('end', async () => { io.note('end'); return 'done'; })),
};
