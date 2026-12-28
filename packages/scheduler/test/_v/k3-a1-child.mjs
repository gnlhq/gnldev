// Audit A1 child process: suspends a run on a sleep, lets the waker take the wake ticket, and hangs inside the post-sleep
// step until the parent SIGKILLs it. argv: <pgUrl> <runId>
// ORDER, NOT SPEED: the first call sleeps until far in the future, so it always suspends however slow the store is. The
// workflow the waker resumes with is the same graph with a sleep already past, and both wakers tick with a `now` beyond
// the far sleep (the parent's too: its tick must lie beyond FAR_MS for the wake to be due).
import { newStorage } from '../../../durable/test/_v/backends.mjs';
import { toJournal } from '@gnldev/durable';
import { workflow, step, sleep } from '@gnldev/workflow';
import { createWorkflowWaker } from '../../dist/index.js';

export const FAR_MS = 3_600_000;
const [pgUrl, runId] = process.argv.slice(2);
const pgs = await newStorage(pgUrl);
await pgs.init();
const journal = toJournal(pgs);

let firstReturned = false;
const after = step('after', async () => {
  // Only the waker's call may get here. If the first call had not returned, the run never waited and the test would kill nothing it means to.
  if (!firstReturned) {
    process.stderr.write('FIRST_CALL_DID_NOT_SUSPEND: the post-sleep step ran inside the first call\n');
    process.exit(3);
  }
  process.stdout.write('IN_AFTER\n');
  await new Promise(() => {}); // hang forever: the parent kills us here
});
const graph = (until) => workflow().then(sleep('wake', until)).then(after);
const far = graph(Date.now() + FAR_MS);
const past = graph(0);

const first = await far.runResumable({}, { runId, journal });
firstReturned = true;
if (first.status !== 'suspended') {
  process.stderr.write(`FIRST_CALL_DID_NOT_SUSPEND ${JSON.stringify(first)}\n`);
  process.exit(3);
}
process.stdout.write(`SUSPENDED ${JSON.stringify(first)}\n`);
const waker = createWorkflowWaker({ journal, resume: (id) => past.runResumable({}, { runId: id, journal }) });
process.stdout.write('TICKING\n');
await waker.tick(Date.now() + FAR_MS + 60_000);
