// One process of a cross-process test: one call of a workflow run on a SQLite file another process shares. It writes
// `READY <what>` when its body has reached the point the test waits for and then hangs there until it is killed (SIGKILL).
// env: FILE, LEDGER (an append-only file, one line per effect), RUN_ID, SCENARIO.
import { appendFileSync, readFileSync, existsSync } from 'node:fs';
import { toJournal } from '../../src/index.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { flows } from './flows.js';

const { FILE, LEDGER, RUN_ID, SCENARIO } = process.env as Record<string, string>;
const storage = new SqliteStorage(FILE);
const journal = toJournal(storage.runs) as never;
const wf = flows[SCENARIO]!({
  note: (k) => appendFileSync(LEDGER, `${k}\n`),
  count: (k) => (existsSync(LEDGER) ? readFileSync(LEDGER, 'utf8').split('\n').filter((l) => l === k).length : 0),
  hang: (what) => { process.stdout.write(`READY ${what}\n`); return new Promise(() => { setInterval(() => undefined, 1000); }); }, // keeps the process alive until it is killed
});
const out = await (wf as any).runResumable(1, { runId: RUN_ID, journal }).then((r: any) => r.status, (e: any) => `ERR ${e?.name}`);
process.stdout.write(`END ${out}\n`);
await storage.close();
process.exit(0);
