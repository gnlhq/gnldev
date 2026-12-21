// A REAL run written by the engine on a store (not hand-seeded journal keys): one step with three tool calls — `look`
// runs and succeeds, `pay` is held by the guard (a question: suspended), `wipe` is refused by the guard (denied) — then
// the run waits. Shared by the entry-reader tests (inspect / run / fork / rm / sweep) so each proves its command on
// the same run, on every store leg the repo reaches.
import { z } from 'zod';
import { tool } from 'ai';
import { InMemoryStorage, toJournal, runDurable, STAFF } from '../../durable/src/index.js';
import { SqliteStorage } from '../../durable/src/sqlite-storage.js';
import { PostgresStorage } from '../../durable/src/postgres-storage.js';
import { freshPostgresDatabase, mysqlStores, mongoStores } from '../../durable/test/real-backends.js';
import { createMockModel, finalTextResult, countToolResults } from '../../durable/test/mock.js';

export const CALLS = { ok: 'call-look', ask: 'call-pay', denied: 'call-wipe' } as const;

export interface StoreLeg { name: string; make: () => Promise<{ storage: any; close: () => Promise<void> }> }

const leg = (name: string, mk: () => Promise<any> | any): StoreLeg => ({ name, make: async () => { const storage = await mk(); return { storage, close: async () => { await storage.close?.(); } }; } });

/** Every store the repo reaches here: sqlite always; postgres / mysql / mariadb / mongo when their env url is set. */
export const STORE_LEGS: StoreLeg[] = [
  leg('sqlite', () => new SqliteStorage(':memory:')),
  ...(process.env.GNL_PG_URL ? [leg('postgres', async () => new PostgresStorage({ connectionString: await freshPostgresDatabase(process.env.GNL_PG_URL!) }))] : []),
  ...mysqlStores().map(([name, mk]) => leg(name, mk)),
  ...mongoStores().map(([name, mk]) => leg(name, mk)),
];

export const memoryLeg = leg('in-memory', () => new InMemoryStorage());

const calls = () => ({
  content: [
    { type: 'tool-call', toolCallId: CALLS.ok, toolName: 'look', input: JSON.stringify({ q: 'a' }) },
    { type: 'tool-call', toolCallId: CALLS.ask, toolName: 'pay', input: JSON.stringify({ amount: 5 }) },
    { type: 'tool-call', toolCallId: CALLS.denied, toolName: 'wipe', input: JSON.stringify({ all: true }) },
  ],
  finishReason: { unified: 'tool-calls', raw: 'tool-calls' } as any,
  usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
  warnings: [] as any[],
});

/** Writes the run through the engine and returns the journal the store reads it with. */
export async function writeRealRun(storage: any, runId: string): Promise<{ journal: any; effects: { look: number; pay: number; wipe: number } }> {
  const journal = toJournal(storage.runs);
  const effects = { look: 0, pay: 0, wipe: 0 };
  const t = (name: keyof typeof effects) => tool({ description: name, inputSchema: z.object({}).passthrough(), execute: async () => { effects[name]++; return { done: name }; } });
  const model = createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? calls() : finalTextResult('all done')));
  await runDurable({
    runId, journal, model, prompt: 'go',
    tools: { look: t('look'), pay: t('pay'), wipe: t('wipe') },
    guard: (c: any) => (c.toolName === 'pay' ? { action: 'require-approval', reason: 'a human decides' } : c.toolName === 'wipe' ? { action: 'deny', reason: 'never' } : { action: 'allow' }),
  } as any);
  return { journal, effects };
}

/** The id the engine minted for `toolName`'s call in this run (the provider's id plus the engine's suffix). */
export async function callIdOf(journal: any, runId: string, toolName: string): Promise<string> {
  const e = (await journal.readRun(runId)).find((x: any) => x.kind === 'tool' && x.value?.toolName === toolName);
  if (!e) throw new Error(`no ${toolName} call in ${runId}`);
  return String(e.key).slice(`${runId}:tool:`.length);
}

/** The pending question is answered: approve `pay`, the run finishes (the same engine, the same journal). */
export async function approvePay(storage: any, runId: string): Promise<void> {
  const journal = toJournal(storage.runs);
  const id = await callIdOf(journal, runId, 'pay');
  const t = (name: string) => tool({ description: name, inputSchema: z.object({}).passthrough(), execute: async () => ({ done: name }) });
  const model = createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? calls() : finalTextResult('all done')));
  await runDurable({
    runId, journal, model, prompt: 'go', approvals: { [id]: true }, caller: STAFF,
    tools: { look: t('look'), pay: t('pay'), wipe: t('wipe') },
    guard: (c: any) => (c.toolName === 'pay' ? { action: 'require-approval', reason: 'a human decides' } : c.toolName === 'wipe' ? { action: 'deny', reason: 'never' } : { action: 'allow' }),
  } as any);
}

// J6 (no `_v` on an entry's value), J7 (no sideRecords / sideRecordsDue / mirrorOf / input on a tool entry's value) and
// J10 (the resolved-call lists are completed on every status) name the fields the entry reader intentionally changes;
// they, the clock and the engine's per-run id suffix are left out of a comparison, everything else is compared.
const DROP = ['_v', 'sideRecords', 'sideRecordsDue', 'mirrorOf', 'input', 'resolvedToolCallIds', 'resolvedBy'];
const strip = (v: any, root: boolean): any => {
  if (Array.isArray(v)) return v.map((x) => strip(x, false));
  if (v && typeof v === 'object') {
    const o: any = {};
    for (const [k, x] of Object.entries(v)) if (!(root && DROP.includes(k))) o[k] = strip(x, false);
    return o;
  }
  return v;
};
/** A run's entries as the commands show them, minus the named J-fields, the clock, and the minted id suffix and run id. */
export function shape(entries: any[], runId: string): any[] {
  const text = JSON.stringify(entries.map((e) => ({ key: e.key, kind: e.kind, seq: e.seq, value: strip(e.value, true) })));
  const out: any[] = JSON.parse(text.replace(/\.gnl-[a-z0-9]+-\d+-\d+/g, '').split(`${runId}:`).join('RUN:'));
  // The calls of one step settle concurrently and the store lists records in their write order, which is no promise: the
  // model entry first, then the tool entries by key; `seq` is that write order, so it is left out too.
  return out.map(({ seq: _seq, ...e }) => e).sort((a, b) => (a.kind === b.kind ? (a.key < b.key ? -1 : 1) : a.kind === 'model' ? -1 : 1));
}
