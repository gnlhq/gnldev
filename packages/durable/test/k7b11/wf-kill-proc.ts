// K-7b B63/B68 child process: a workflow run on a SQLite file. PHASE=crash: the step named by WHERE kills its own process
// (SIGKILL) in the middle of its body. PHASE=retry: a fresh process calls the same run id with AMOUNT.
// Every step body appends what it saw to SEEN (a file: the crashing process cannot report). Prints one JSON line:
// { result, warnings } — warnings = the K-7b lines about RUN_ID seen in this process.
// env: FILE, SEEN, RUN_ID, PHASE, WHERE (first|second|inner2), AMOUNT, DOOR (registry|standalone), KIND (plain|sideEffect|sub)
// Every value carries `tag` ('OLD' for AMOUNT 1, 'NEW' otherwise) through each step, so a body records whether what it
// saw came from the new input.
import { appendFileSync } from 'node:fs';
import { workflow, step, asStep } from '@gnldev/workflow';
import { toJournal } from '../../src/index.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { createGnl } from '../../src/registry.js';
import { captureWarnings } from '../k7b2/capture.js';

const { FILE, SEEN, RUN_ID, PHASE, WHERE, AMOUNT, DOOR, KIND } = process.env as Record<string, string>;
const storage = new SqliteStorage(FILE);
const journal = toJournal(storage.runs);
const saw = (stepId: string, v: any) => appendFileSync(SEEN, `${JSON.stringify({ phase: PHASE, step: stepId, saw: v, tag: v?.tag })}\n`);
const kill = (stepId: string) => { if (PHASE === 'crash' && WHERE === stepId) process.kill(process.pid, 'SIGKILL'); };
const se = KIND === 'sideEffect' ? { sideEffect: true } : {};
const first = step('first', async (i: any) => { saw('first', i); kill('first'); return { reserved: i.amount, tag: i.tag }; }, se as never);
const second = step('second', async (i: any) => { saw('second', i); kill('second'); return { charged: i.reserved, tag: i.tag }; }, se as never);
const wf = KIND === 'sub'
  ? workflow<any>().then(asStep('sub', workflow<any>()
      .then(step('inner1', async (i: any) => { saw('inner1', i); kill('inner1'); return { reserved: i.amount, tag: i.tag }; }))
      .then(step('inner2', async (i: any) => { saw('inner2', i); kill('inner2'); return { charged: i.reserved, tag: i.tag }; }))))
  : workflow<any>().then(first).then(second);
const w = captureWarnings();
let result: unknown;
try {
  const input = { amount: Number(AMOUNT), tag: Number(AMOUNT) === 1 ? 'OLD' : 'NEW' };
  result = DOOR === 'standalone'
    ? await wf.runResumable(input, { runId: RUN_ID, journal: journal as never })
    : await createGnl({ journal, workflows: { wf } as never }).runWorkflow('wf', input, { runId: RUN_ID } as never);
} catch (e) {
  result = `ERR ${(e as Error)?.name}: ${(e as Error)?.message?.slice(0, 120)}`;
}
const warnings = w.about(RUN_ID);
w.restore();
await storage.close();
process.stdout.write(`${JSON.stringify({ result, warnings })}\n`);
process.exit(0);
