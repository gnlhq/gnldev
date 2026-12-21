// K-7b B86 child process (after the verifier's `wf5-proc.mts`): one call of a workflow run on a SQLite file shared with
// another process. env: FILE, SEEN, RUN_ID, V, DELAY (the `charge` step's sleep), DOOR (registry|standalone).
// Prints one JSON line: { output, warnings } — warnings = the K-7b lines about RUN_ID in this process.
import { appendFileSync } from 'node:fs';
import { workflow, step } from '@gnldev/workflow';
import { toJournal } from '../../src/index.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { createGnl } from '../../src/registry.js';
import { captureWarnings } from '../k7b2/capture.js';

const { FILE, SEEN, RUN_ID, V, DELAY, DOOR } = process.env as Record<string, string>;
const storage = new SqliteStorage(FILE);
const journal = toJournal(storage.runs);
const wf = workflow<any>()
  .then(step('charge', async (i: any) => { appendFileSync(SEEN, `${JSON.stringify({ charge: i.v })}\n`); await new Promise((r) => setTimeout(r, i.delay)); return { charged: i.v }; }))
  .then(step('mail', async (i: any) => { appendFileSync(SEEN, `${JSON.stringify({ mail: i.charged })}\n`); return { mailed: i.charged }; }));
const w = captureWarnings();
const input = { v: Number(V), delay: Number(DELAY) };
const output = await (DOOR === 'standalone'
  ? wf.runResumable(input, { runId: RUN_ID, journal: journal as never })
  : createGnl({ journal, workflows: { wf } as never }).runWorkflow('wf', input, { runId: RUN_ID } as never)
).then((x: any) => x?.output, (e: any) => `ERR ${e?.name}`);
const warnings = w.about(RUN_ID);
w.restore();
await storage.close();
process.stdout.write(`${JSON.stringify({ output, warnings })}\n`);
process.exit(0);
