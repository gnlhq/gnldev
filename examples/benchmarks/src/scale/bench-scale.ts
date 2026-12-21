// Scale benchmark — puts numbers (not guesses) on "can a large workload use the duplicate layer?".
// Real Postgres, real vector size (2048, same as nemotron-3-embed-1b). The model and the embed closure
// are fake and deterministic: model and API latency are separate line items and must not pollute the
// store cost being measured here.
//
// What the store keeps, and so what is measured: a side-effecting call's duplicate marker and semantic
// record are rows the call writes in its own transaction, so the only way to put N of them in a thread
// is N real calls (`runDurable` with a scripted model, one `createOrder` call per run). The scan and the
// marker read are the engine's own, not a reproduction of them. Each is measured as the time of one
// gated call in a thread that holds N records, next to the same call in an empty thread: the difference
// is what N records cost that call.
//
// Before the tabled store this script timed the journal's key/value calls (`listKeys` + N `get`s, one
// `get` per marker, a `listKeys` scan of the suggestions). Those calls no longer exist: a thread's semantic
// records are one indexed query, a marker one keyed row, the suggestions one query. The figures it
// printed then are not comparable with these.
//
// Requires: DATABASE_URL (any Postgres). Run: pnpm scale
import { PostgresStorage } from '@gnldev/durable/postgres';
import { toJournal, runDurable, createSuggestions, eraseSubject } from '@gnldev/durable';
import { toolCallingModel, echoModel } from '@gnldev/durable/mock';
import { jsonSchema } from 'ai';

const DIM = 2048;
if (!process.env.DATABASE_URL) console.warn('DATABASE_URL is not set — falling back to a local Postgres on 127.0.0.1:5544.');
const storage = new PostgresStorage({ connectionString: process.env.DATABASE_URL ?? 'postgres://gnl:gnl@127.0.0.1:5544/gnl' });
const journal = toJournal(storage);
const RUN = Date.now().toString(36);
// Every run, record and suggestion this script writes belongs to this one person, erased at the end.
const BENCH_SUBJECT = `bench-${RUN}`;

// The skus carry their thread: a sku is the person's identity of the work, so the same sku in another of her threads
// is the same order (a cross-channel duplicate) and would be asked about.
// A distinct sparse vector per text: no two seeded orders look alike, so the scan reads every record and
// asks nobody (a question would change what the timed call does).
function fakeVec(text: string): number[] {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
  const v = new Array(DIM).fill(0);
  for (let i = 0; i < 8; i++) v[(h + i * 977) % DIM] = 1;
  return v;
}
const fakeEmbed = async (texts: string[]) => texts.map(fakeVec);

async function timeIt<T>(fn: () => Promise<T>): Promise<[number, T]> {
  const t0 = performance.now();
  const r = await fn();
  return [performance.now() - t0, r];
}

const tools = {
  createOrder: {
    description: 'Create an order',
    sideEffect: true as const,
    recover: async () => ({ done: false as const }),
    inputSchema: jsonSchema({ type: 'object', properties: { sku: { type: 'string' }, amount: { type: 'number' } }, required: ['sku'] } as never),
    semanticIdentity: { keys: ['sku'], amountFields: ['amount'] },
    execute: async () => ({ ok: true }),
  },
};
const exactLimits = { sideEffectDuplicates: { action: 'suspend' as const, scope: 'thread' as const } };
const semLimits = { sideEffectDuplicates: { ...exactLimits.sideEffectDuplicates, semantic: { embed: fakeEmbed, embedModelId: 'bench', rules: true as const } } };

let seq = 0;
/** One run, one `createOrder` call in `threadId`. Throws when the call did not run plainly (a question would skew the timing). */
async function order(threadId: string, sku: string, limits: object): Promise<void> {
  const r = (await runDurable({
    runId: `bench-${RUN}-${++seq}`, journal, threadId, resourceId: BENCH_SUBJECT, memory: false, limits, tools: tools as never,
    model: toolCallingModel({ toolName: 'createOrder', input: { sku, amount: seq * 10 }, doneText: 'done' }),
    messages: [{ role: 'user', content: `order ${sku}` }],
  } as never)) as { interrupts?: unknown[] };
  if (r.interrupts?.length) throw new Error(`bench: the call for ${sku} was asked about; the timing would not be a plain call's`);
}

async function seed(threadId: string, n: number, limits: object): Promise<number> {
  const t0 = performance.now();
  for (let i = 0; i < n; i++) await order(threadId, `${threadId}-sku-${i}`, limits);
  return n ? (performance.now() - t0) / n : 0;
}

/** Cold, then warm: two gated calls (new skus) in the thread. */
async function probe(threadId: string, limits: object, tag: string): Promise<[number, number]> {
  const [cold] = await timeIt(() => order(threadId, `${threadId}-probe-${tag}-1`, limits));
  const [warm] = await timeIt(() => order(threadId, `${threadId}-probe-${tag}-2`, limits));
  return [cold, warm];
}

async function benchSem(n: number, base: [number, number]) {
  const threadId = `bench-sem-${n}-${RUN}`;
  const seedMs = await seed(threadId, n, semLimits);
  const [cold, warm] = await probe(threadId, semLimits, 'sem');
  console.log(`sem  N=${String(n).padStart(5)}  seed=${seedMs.toFixed(1)}ms/call  gated call: cold=${cold.toFixed(0)}ms warm=${warm.toFixed(0)}ms  (empty thread ${base[0].toFixed(0)}/${base[1].toFixed(0)}ms → N records add ~${(warm - base[1]).toFixed(0)}ms)`);
}

async function benchExact(n: number) {
  const empty = `bench-ex-0-${RUN}`;
  const full = `bench-ex-${n}-${RUN}`;
  await seed(full, n, exactLimits);
  const avg = async (threadId: string, tag: string) => {
    const [ms] = await timeIt(async () => { for (let i = 0; i < 100; i++) await order(threadId, `${threadId}-probe-${tag}-${i}`, exactLimits); });
    return ms / 100;
  };
  const a0 = await avg(empty, 'e0');
  const aN = await avg(full, 'eN');
  console.log(`exact marker (100 gated calls): empty thread ${a0.toFixed(2)}ms/call, thread with ${n} markers ${aN.toFixed(2)}ms/call`);
}

/** The learning pass's model: a distinct lesson per call, so every pass births its own suggestion. */
let lesson = 0;
const learnModel = {
  specificationVersion: 'v4', provider: 'mock', modelId: 'bench-learn', supportedUrls: {},
  doGenerate: async () => ({
    content: [{ type: 'text', text: JSON.stringify({ found: true, rule: `Confirm the warehouse before booking batch ${++lesson}.`, mechanism: 'A wrong warehouse is the costly mistake.' }) }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } },
    warnings: [],
  }),
  doStream: async () => { throw new Error('bench: the learning pass does not stream'); },
};

async function benchSuggestions(n: number) {
  const sugg = createSuggestions(journal, { generate: true, apply: false, model: learnModel as never });
  const resourceId = BENCH_SUBJECT; // only this run's records, never the database's own
  for (let i = 0; i < n; i++) {
    const runId = `bench-${RUN}-sugg-${i}`;
    await runDurable({ runId, journal, model: echoModel(), resourceId, memory: false, messages: [{ role: 'user', content: `task ${i}` }] } as never);
    await sugg.generateFor({ runId, resourceId, prompt: `task ${i}`, output: 'done' });
  }
  const [ms, rows] = await timeIt(() => sugg.list({ scope: 'personal', resourceId }));
  console.log(`suggestions inbox read (${rows.length} records): ${ms.toFixed(0)}ms → ${(ms / Math.max(rows.length, 1)).toFixed(2)}ms/record`);
}

console.log(`\n— SCALE BENCH (real Postgres, vector dim=${DIM}) —\n`);
await benchExact(2000);
const base = await probe(`bench-sem-0-${RUN}`, semLimits, 'base');
for (const n of [100, 500, 2000]) await benchSem(n, base);
await benchSuggestions(2000);
await eraseSubject(storage, BENCH_SUBJECT, { deleteCrossRunCalls: true });
await (storage as { close?: () => Promise<void> }).close?.();
console.log();
