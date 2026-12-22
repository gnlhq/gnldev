// K-7b child process: a fresh Node process (a restart) opens the store and calls one run id with one prompt.
// Prints one JSON line: { text, modelCalls, warnings } — `warnings` = the K-7b warnings about the run id it saw.
// env: STORE=sqlite|postgres, URL=<sqlite file | postgres url>, RUN_ID, PROMPT.
import { toJournal } from '../../src/index.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { runDurable } from '../../src/run.js';
import { createMockModel, finalTextResult } from '../mock.js';
import { captureWarnings } from './capture.js';

const { STORE, URL: url, RUN_ID, PROMPT } = process.env as Record<string, string>;
const storage = STORE === 'postgres' ? new PostgresStorage({ connectionString: url }) : new SqliteStorage(url);
const state = { calls: 0 };
const model = createMockModel(async () => { state.calls++; return finalTextResult(`CHILD-ANSWER#${state.calls}`); });
const w = captureWarnings();
let line: string;
try {
  const r = await runDurable({ journal: toJournal(storage.runs), model, runId: RUN_ID, prompt: PROMPT } as never);
  line = JSON.stringify({ text: r.text, modelCalls: state.calls, warnings: w.about(RUN_ID), warned: w.warned.filter((m) => w.about(RUN_ID).includes(m)) });
} catch (e) {
  line = JSON.stringify({ error: (e as Error)?.name ?? String(e), message: (e as Error)?.message, warnings: w.about(RUN_ID) });
} finally {
  w.restore();
  await storage.close();
}
process.stdout.write(`${line!}\n`);
