// K-7b B70 — with the code BEFORE K-7b (2cf7b992) writes `fixtures/base-content-2cf7b992.db` (one run per shape, to be resent
// after the upgrade) and `fixtures/base-content-2cf7b992.json` (for a fresh run of each shape: what the model was given
// and what `:input` recorded). Run only from a checkout of that commit; never regenerate with the code under test.
//   (repo root, at 2cf7b992, after pnpm -r build)  npx tsx packages/durable/test/k7b11/make-base-content.ts
import { rmSync, existsSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { InMemoryStorage, toJournal } from '../../src/index.js';
import { runDurable } from '../../src/run.js';
import { SHAPES, seeingModel, recordOf } from './content-defs.js';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const db = join(dir, 'base-content-2cf7b992.db');
for (const f of [db, `${db}-wal`, `${db}-shm`]) if (existsSync(f)) rmSync(f);
const s = new SqliteStorage(db); const j = toJournal(s.runs);
const expected: Record<string, unknown> = {};
for (const [name, shape] of Object.entries(SHAPES)) {
  const { model } = seeingModel();
  await runDurable({ journal: j, model, runId: `base-${name}`, ...shape() } as never);
  const mj = toJournal(new InMemoryStorage().runs);
  const sm = seeingModel();
  await runDurable({ journal: mj, model: sm.model, runId: `fresh-${name}`, ...shape() } as never);
  expected[name] = { model: sm.seen, record: recordOf(await mj.get(`fresh-${name}:input`)) };
}
await s.close();
writeFileSync(join(dir, 'base-content-2cf7b992.json'), JSON.stringify({ writtenBy: 'make-base-content.ts at 2cf7b992', expected }, null, 1));
console.log(JSON.stringify(expected).slice(0, 400));
