// K-7b B64 — writes `fixtures/base-answered-2cf7b992.db` with the code BEFORE K-7b (0.18.0 + K-7a, 2cf7b992): two runs
// whose question was answered by the base code (so the answer carries no stored request fingerprint). Run only from a
// checkout of that commit; the fixture is committed (`git add -f`, B25) and never regenerated with the code under test.
//   (repo root, at 2cf7b992, after pnpm -r build)  npx tsx packages/durable/test/k7b10/make-base-answered.ts
import { rmSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { toJournal } from '../../src/index.js';
import { runDurable } from '../../src/run.js';
import { ANSWER, answerRig } from './answer-defs.js';

const out = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'base-answered-2cf7b992.db');
for (const f of [out, `${out}-wal`, `${out}-shm`]) if (existsSync(f)) rmSync(f);
const s = new SqliteStorage(out); const j = toJournal(s.runs);
const { model, tools, st } = answerRig();
for (const [runId, answerBody] of [[ANSWER.sameRun, ANSWER.first], [ANSWER.grownRun, ANSWER.grown]] as const) {
  const first: any = await runDurable({ journal: j, model: model(), tools, runId, messages: [...ANSWER.first] } as never);
  const asked = first.interrupts[0].toolCallId;
  const r: any = await runDurable({ journal: j, model: model(), tools, runId, messages: [...answerBody], approvals: { [asked]: true } } as never);
  console.log(JSON.stringify({ runId, asked, text: r.text }));
}
console.log(JSON.stringify({ booked: st.booked }));
await s.close();
