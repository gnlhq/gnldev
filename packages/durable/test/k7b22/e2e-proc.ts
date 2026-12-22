// K-7b B120 child process (modelled on the 36-cell probe of `k7b-dogrulama-11.md`, `S/e2e/child.mjs`): one call of a workflow run
// on a real store. PHASE=start: a start with KIND's input (it suspends at `ask`). PHASE=resume: a resume `{ ok: true }` with KIND's
// input; with HANG=slow the `slow` step prints HANG and never returns, so the parent can SIGKILL the process there.
// Prints `STEP <id>` per step body, `K7BWARN` per same-id-different-input warning (console.warn), and one `RESULT {json}` line.
// env: STORE (sqlite:<file> | pg:<url>), DOOR (critical | workKey | raw), TAG, PHASE, KIND, HANG
import { workflow, step, suspendWorkflow } from '@gnldev/workflow';
import { toJournal, type Storage } from '../../src/index.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { createGnl } from '../../src/registry.js';
import { isK7bWarning } from '../k7b2/capture.js';
import { NOT_PLAIN } from './shapes.js';

const { STORE, DOOR, TAG, PHASE, KIND, HANG } = process.env as Record<string, string>;
const say = (s: string) => process.stdout.write(`${s}\n`);
const storage: Storage = STORE!.startsWith('sqlite:')
  ? (new SqliteStorage(STORE!.slice(7)) as unknown as Storage)
  : (new PostgresStorage({ connectionString: STORE!.slice(3) }) as unknown as Storage);
const INPUTS: Record<string, () => unknown> = {
  plain12: () => ({ a: [1, 2] }),
  plain13: () => ({ a: [1, 3] }),
  // B128.1 (k7b24): a field holding `undefined` — set on purpose, or an unset optional field passed along (`{ a, note: opts.note }`).
  undef12: () => ({ a: [1, 2], u: undefined }),
  undef13: () => ({ a: [1, 3], u: undefined }),
  optFields13: () => { const opts: { note?: string; retries?: number } = {}; return { a: [1, 3], note: opts.note, retries: opts.retries }; },
  ...Object.fromEntries(Object.entries(NOT_PLAIN).map(([k, s]) => [k, () => s.make([])])),
};
const original = console.warn;
console.warn = (...a: unknown[]) => { if (isK7bWarning(a.map(String).join(' '))) say('K7BWARN'); };
const wf = workflow<any>()
  .then(step('ask', async (_i: any, ctx: any) => { const ok = ctx?.resumeData ? await ctx.resumeData('ok') : undefined; if (ok === undefined) suspendWorkflow('ok', {}); say('STEP ask'); return 1; }))
  .then(step('slow', async (i: any) => { say('STEP slow'); if (HANG === 'slow') { say('HANG'); setInterval(() => {}, 1000); await new Promise(() => {}); } return i; }))
  .then(step('last', async (i: any) => { say('STEP last'); return i; }));
const gnl = createGnl({ journal: toJournal(storage.runs), ...(DOOR === 'critical' ? { preset: 'critical' } : {}), workflows: { wf } as never } as never);
const opts = DOOR === 'workKey' ? { workKey: `k7b22-${TAG}`, workScope: 'org', context: { __gnl_orgId: `org-${TAG}` } } : { runId: `k7b22-${DOOR}-${TAG}` };
let res: string;
try {
  const r: any = await gnl.runWorkflow('wf', INPUTS[KIND!]!() as never, { ...opts, ...(PHASE === 'resume' ? { resume: { ok: true } } : {}) } as never);
  res = r?.suspended ? 'suspended' : (r?.status ?? 'completed');
} catch (e) { res = `ERR ${(e as Error)?.name}: ${(e as Error)?.message?.slice(0, 120)}`; }
console.warn = original;
say(`RESULT ${JSON.stringify({ res })}`);
await (storage as unknown as { close(): Promise<void> }).close();
process.exit(0);
