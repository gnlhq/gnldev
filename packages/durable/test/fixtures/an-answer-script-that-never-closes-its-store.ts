// A script that answers an outcome question through a store it NEVER closes (AO2, K-1 round 13): it opens a
// PostgresStorage, lists the pending work (no liveness bound by itself), answers the run's call with one settler, writes
// what the settler returned to `result` and then simply ends — nothing is closed, no exit is forced. The test measures
// how long the process takes to exit after the answer: a settler that bound the store's liveness for its own check and
// kept it would hold the process open.
//   `root` (optional): the checkout whose @gnldev/durable runs this script (the branch by default; an earlier tip to
//   measure "as before").
//   argv[2]: JSON { root?, db, runId, op: 'not-done' | 'done' | 'recover', result }
import { writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cfg = JSON.parse(process.argv[2]!) as { root?: string; db: string; runId: string; op: 'not-done' | 'done' | 'recover'; result: string };
const here = dirname(fileURLToPath(import.meta.url));
const root = cfg.root ?? join(here, '..', '..', '..', '..');
const src = (p: string) => import(pathToFileURL(join(root, 'packages', 'durable', 'src', p)).href);
const D: any = await src('index.ts');
const { PostgresStorage } = await src('postgres-storage.ts');
const storage: any = new PostgresStorage({ connectionString: cfg.db });
storage.pool?.on?.('error', () => {});
const item = (await D.pendingWork(storage.runs)).inDoubt.find((c: any) => c.runId === cfg.runId);
let answer: string;
if (!item) answer = 'not listed';
else if (cfg.op === 'not-done') answer = String(await D.declareInDoubtNotDone(storage.runs, item, { by: 'script' }));
else if (cfg.op === 'done') answer = String(await D.declareInDoubtDone(storage.runs, item, { by: 'script' }));
else answer = String(await D.recoverInDoubt(storage.runs, item, { recover: async () => ({ done: false }) }));
writeFileSync(cfg.result, JSON.stringify({ answer, at: Date.now() }));
// Deliberately nothing more: the store stays open, as in a script that forgets to close it.
