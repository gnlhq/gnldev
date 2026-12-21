// K-7b — writes `fixtures/base-2cf7b992.db`: run records as the code BEFORE K-7b writes them (0.18.0 + K-7a,
// commit in base-defs.ts). Run it only from a checkout of that commit; the fixture is committed so the test
// never regenerates it with the code under test.
//
//   (repo root, at 2cf7b992, after pnpm -r build)  npx tsx packages/durable/test/k7b/make-base-store.ts
//
// Measured content (2026-11-15): the agent run's `:input` carries `hash`; the two raw-id workflow runs
// (default preset) carry NO `:wf:_input` — today's registry fingerprints a workflow only under preset
// 'critical' or for an engine-derived id.
import { rmSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { toJournal } from '../../src/index.js';
import { createGnl } from '../../src/registry.js';
import { BASE, baseModel, baseWorkflows } from './base-defs.js';

const out = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'base-2cf7b992.db');
mkdirSync(dirname(out), { recursive: true });
for (const f of [out, `${out}-wal`, `${out}-shm`]) if (existsSync(f)) rmSync(f);
const storage = new SqliteStorage(out);
const journal = toJournal(storage.runs);
const gnl = createGnl({ journal, agents: { a: { model: baseModel({ calls: 0 }) as never, maxSteps: 4 } }, workflows: baseWorkflows({ charges: 0 }) as never });
const r = await gnl.run('a', { runId: BASE.agentRun, prompt: BASE.agentPrompt } as never);
if (r.text !== BASE.agentAnswer) throw new Error(`unexpected answer ${r.text}`);
const done = await gnl.runWorkflow('pay', BASE.wfInput, { runId: BASE.wfDone } as never);
const waiting = await gnl.runWorkflow('payAfterApproval', BASE.wfInput, { runId: BASE.wfWaiting } as never);
const keys = await journal.listKeys('');
console.log(JSON.stringify({ done, waiting: { suspended: waiting.suspended }, keys: keys.filter((k) => k.startsWith('base-')) }, null, 1));
await storage.close();
