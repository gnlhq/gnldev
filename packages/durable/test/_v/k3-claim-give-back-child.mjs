// k3-b2 child process: a durable tool call in real Postgres fails between its claim and its body (the
// duplicate-marker read fails), and the write that gives its claim back fails once too. The process stays
// alive. Prints GAVE_UP when the call has thrown.
// argv: <pgUrl> <runId> <toolCallId>
import { newStorage } from './backends.mjs';
import { durableTool } from '../../dist/durable-tool.js';
import { scopeOf } from '../../dist/store-scope.js';

const [pgUrl, runId, toolCallId] = process.argv.slice(2);
const storage = await newStorage(pgUrl);

let claimed = false;
let dupFailed = false;
let backFailed = false;
// The faults sit on the store the run is written through: once the claim is taken, the duplicate marker's
// read fails, and then the write that gives the claim back fails once.
const { store } = await scopeOf(storage.runs, 'child');
const tc = store.toolCalls;
const takeClaim = tc.takeClaim.bind(tc);
const readSide = tc.readSide.bind(tc);
const giveBack = tc.giveBack.bind(tc);
tc.takeClaim = async (i) => { const r = await takeClaim(i); if (r.outcome === 'taken') claimed = true; return r; };
tc.readSide = async (i) => {
  if (claimed && !dupFailed && i.kind === 'dup') { dupFailed = true; throw new Error('injected: dup read fails'); }
  return readSide(i);
};
tc.giveBack = async (i) => {
  if (dupFailed && !backFailed) { backFailed = true; throw new Error('injected: the store refuses the give-back'); }
  return giveBack(i);
};
const journal = storage.runs;
const tool = { sideEffect: true, execute: async () => { process.stdout.write('CHILD_RAN\n'); return { by: 'child' }; } };
try {
  await durableTool(tool, { journal, runId }, 'charge').execute({ amount: 1 }, { toolCallId });
  process.stdout.write('UNEXPECTED_OK\n');
} catch (e) {
  process.stdout.write(`GAVE_UP dup=${dupFailed} back=${backFailed} ${String(e?.message).slice(0, 80)}\n`);
}
setInterval(() => {}, 1 << 30);
