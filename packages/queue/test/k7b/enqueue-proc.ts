// K-7b round 2 child process: a fresh Node process opens the store and enqueues one job id with one payload.
// Prints one JSON line: { id, warnings } — the K-7b warnings about the job id it saw.
// env: STORE=sqlite|postgres, URL, JOB_ID, PAYLOAD (JSON).
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { enqueue } from '../../src/index.js';
import { captureWarnings } from '../../../durable/test/k7b2/capture.js';

const { STORE, URL: url, JOB_ID, PAYLOAD } = process.env as Record<string, string>;
const s: any = STORE === 'postgres' ? new PostgresStorage({ connectionString: url }) : new SqliteStorage(url);
const w = captureWarnings();
let line: string;
try {
  const id = await enqueue(s.work, 'pay', JSON.parse(PAYLOAD), { id: JOB_ID });
  line = JSON.stringify({ id, warnings: w.about(JOB_ID) });
} catch (e) {
  line = JSON.stringify({ error: (e as Error)?.name, message: (e as Error)?.message, warnings: w.about(JOB_ID) });
} finally {
  w.restore();
  await s.close();
}
process.stdout.write(`${line!}\n`);
