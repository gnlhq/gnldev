// K-7b B94 child process (after the verifier's `busy-proc.mts`): a critical workflow on a SQLite file shared with another
// process. argv: FILE MODE. MODE start | holder (resume without input; holds the run's lock until the other process has
// been answered, at most HOLD_MAX_MS) | other (resume with other input — refused while the holder runs — then again once
// the holder is done). The holder prints HOLDING once it holds the lock; every process prints one JSON line at the end.
// The order is enforced by a file, not by a sleep: on a loaded host the second process can take longer to boot than any
// fixed hold, and its first request then met no holder at all.
import { workflow, step, suspendWorkflow } from '@gnldev/workflow';
import { toJournal } from '../../src/index.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { createGnl } from '../../src/registry.js';
import { captureWarnings } from '../k7b2/capture.js';
import { existsSync, writeFileSync } from 'node:fs';

const [file, mode] = process.argv.slice(2) as [string, string];
const ID = 'k7b15-busy-proc';
const ANSWERED = `${file}.other-answered`; // written by `other` once its first request has its answer
const HOLD_MAX_MS = 20_000;
const until = async (done: () => boolean, maxMs: number) => { const end = Date.now() + maxMs; while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 25)); };
const storage = new SqliteStorage(file);
const journal = toJournal(storage.runs);
const wf = workflow<any>().then(step('ask', async (i: any, ctx: any) => {
  const ok = await ctx.resumeData('ok'); if (ok === undefined) suspendWorkflow('ok', {});
  // The step runs under the run's lock: tell the parent the lock is held, so it starts the second process only now.
  if (mode === 'holder') process.stdout.write('HOLDING\n');
  if (mode === 'holder') await until(() => existsSync(ANSWERED), HOLD_MAX_MS);
  return { charged: i?.amount };
}));
const gnl = createGnl({ journal, workflows: { wf } as never, preset: 'critical' } as never);
const w = captureWarnings();
const st = (p: Promise<any>) => p.then((r: any) => (r.suspended ? 'suspended' : r.canceled ? 'canceled' : r.output), (e: any) => `ERR ${e?.name}`);
const result: Record<string, unknown> = { mode };
if (mode === 'start') result.first = await st(gnl.runWorkflow('wf', { amount: 5 }, { runId: ID } as never));
if (mode === 'holder') result.first = await st(gnl.runWorkflow('wf', undefined, { runId: ID, resume: { ok: true } } as never));
if (mode === 'other') {
  result.first = await st(gnl.runWorkflow('wf', { amount: 500 }, { runId: ID, resume: { ok: true } } as never));
  result.warningsAfterFirst = w.about(ID);
  writeFileSync(ANSWERED, '');
  // Again once the holder is done: a request refused busy meanwhile is silent, so asking again until it is admitted adds
  // no warning (bounded).
  const end = Date.now() + HOLD_MAX_MS;
  do result.second = await st(gnl.runWorkflow('wf', { amount: 500 }, { runId: ID, resume: { ok: true } } as never));
  while (result.second === 'ERR RunBusyError' && Date.now() < end && (await new Promise((r) => setTimeout(r, 100)), true));
}
result.warnings = w.about(ID);
w.restore();
await storage.close();
process.stdout.write(`${JSON.stringify(result)}\n`);
process.exit(0);
