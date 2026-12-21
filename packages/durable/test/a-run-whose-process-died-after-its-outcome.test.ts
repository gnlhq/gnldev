// A process that records a run's result and dies before its last events: a reader still gets every
// event the run produced, replayed from the journal — no model call, no tool call.
//
// Sibling of a-run-ended-elsewhere-is-read-whole (a late process ending the run with its events
// refused). Here the run's own process P writes the run's journal to its end — the tool's result, the
// answer, the outcome `completed` — but its event log stops after the tool call and its execution
// record still says it runs: it died in between. The process that takes the run over finds the run
// ended without its log saying so, and replays what the log lacks through the one writer.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { tool } from 'ai';
import { z } from 'zod';
import { DetachedRuns, streamDurable, installProcessLiveness, runKeys, claimRunOwner, user, readRunEvents, type Storage, type ProcessLiveness, type Journal } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { scopeOf } from '../src/store-scope.js';
import { execRowOf } from './fixtures/exec-store.js';
import { unbindLiveness } from '../src/process-liveness.js';
import { readRunOutcome } from '../src/outcome.js';
import { hookCalls } from './fixtures/hook-writes.js';
import { textOf } from './detached/models.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const ends: Array<() => Promise<unknown>> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });
const perTest: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const e of perTest.splice(0).reverse()) await e();
  installProcessLiveness(undefined);
});

const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<Storage>]> = [['sqlite', async () => new SqliteStorage(':memory:')]];
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    // A database of its own: 'D' below answers for no session in the store, so another file's executor reads
    // these runs as dead and takes them, and 'D' reads every other run as dead and takes that.
    const pg = (await import('pg')).default;
    const admin = new pg.Client({ connectionString: PG_URL }); await admin.connect();
    const db = `died_${unique()}`;
    await admin.query(`CREATE DATABASE ${db}`);
    const url = new URL(PG_URL); url.pathname = `/${db}`;
    const s = new PostgresStorage({ connectionString: url.toString() });
    ends.push(async () => { await s.close(); await admin.query(`DROP DATABASE IF EXISTS ${db}`); await admin.end(); });
    return s;
  }]);
}
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: string, ok: () => Promise<boolean>, ms = 8_000) => {
  const end = Date.now() + ms;
  while (!(await ok())) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await sleep(20); }
};
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };

/** Calls `lookup` once, then answers with what it returned. Counts its calls. */
function echoModel(calls: { n: number }): any {
  return {
    specificationVersion: 'v3', provider: 'scripted', modelId: 'echo', supportedUrls: {},
    doGenerate: async () => { throw new Error('stream only'); },
    doStream: async ({ prompt }: any) => {
      calls.n++;
      const result = (prompt as any[]).flatMap((m) => (m.role === 'tool' ? m.content : [])).find((p: any) => p.type === 'tool-result');
      return {
        stream: new ReadableStream({
          start(c) {
            c.enqueue({ type: 'stream-start', warnings: [] });
            if (!result) {
              c.enqueue({ type: 'tool-call', toolCallId: 'call-1', toolName: 'lookup', input: JSON.stringify({ q: 'x' }) });
              c.enqueue({ type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage });
            } else {
              c.enqueue({ type: 'text-start', id: 't' });
              c.enqueue({ type: 'text-delta', id: 't', delta: `saw ${JSON.stringify(result.output?.value ?? result.output)}` });
              c.enqueue({ type: 'text-end', id: 't' });
              c.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage });
            }
            c.close();
          },
        }),
      };
    },
  };
}

const alive = new Set<string>();
const liveness = (id: string): ProcessLiveness => {
  alive.add(id);
  return { id, isAlive: async (o) => alive.has(o), confirm: async () => alive.has(id), close: async () => { alive.delete(id); } };
};

/**
 * Process P dies: once `diesAfter` says so, nothing more of P's event log or executor record lands (the store's event
 * append, the executor's settle/release and the ending's finish, which writes the last status event, are swallowed) while the writes it made before are kept. Its run's own records
 * (steps, the tool's result, the outcome) go in too, as if just before it died. Hooked in place on the journal and its store
 * (a wrapper is not a made object); `over()` ends P's death so the process that takes the run over writes normally.
 */
async function dyingProcess(journal: Journal, diesAfter: (op: string, input: any) => boolean): Promise<{ over: () => void }> {
  let gone = false;
  let active = true;
  await hookCalls(journal, async (c, next) => {
    if (!active || c.source !== 'store') return next();
    if (gone) {
      if (c.name === 'toolCalls.appendRunEvent') return 'appended';
      if (c.name === 'steps.settleExecution') return 'settled';
      if (c.name === 'steps.releaseExecution') return 'released';
      if (c.name === 'endings.finishEnding') return 'cleared';
      return next();
    }
    const out = await next();
    if (diesAfter(c.name, c.input)) gone = true;
    return out;
  }, { scopeOf });
  return { over: () => { active = false; } };
}

describe.each(STORES)('a process that records a run\'s result and dies before its last events — %s', (_name, make) => {
  it('a reader still gets the tool\'s result, the answer and the end, replayed with no model or tool call', async () => {
    const storage = await make();
    const journal = storage.runs as unknown as Journal;
    const runId = `r-died-${unique()}`;
    await claimRunOwner(journal as any, runId, user('alice'));
    const calls = { n: 0 };
    const executions = { n: 0 };
    const lookup = tool({ description: 'reads', inputSchema: z.object({ q: z.string() }), execute: async () => { executions.n++; return 'found it'; } });
    const launch = (j: Journal) => (signal: AbortSignal) => streamDurable({ journal: j, runId, model: echoModel(calls), tools: { lookup }, prompt: 'go', resourceId: 'alice', abortSignal: signal } as any);

    // P executes the run; it dies right after its log has the tool call.
    const p = liveness(`P-${unique()}`);
    const dying = await dyingProcess(journal, (op, input) => op === 'toolCalls.appendRunEvent' && input?.event?.kind === 'tool-call');
    const runsP = new DetachedRuns({ journal, liveness: p, resume: () => launch(journal), sweepMs: 0 });
    perTest.push(() => runsP.close());
    const events = () => readRunEvents(journal, runId, 0);
    await runsP.start({ runId, launch: launch(journal) });
    await until('P wrote the run\'s outcome', async () => (await readRunOutcome(journal, runId))?.status === 'completed');
    await sleep(100);
    // P held the run's ending itself (the run's outcome lands in the same write as the ending starts); P died before its
    // finish, which clears the ending and writes the last status event, so the record still says P is ending the run.
    expect((await execRowOf(journal, runId))?.execStatus, 'setup: the record says P is ending it').toBe('ending');
    await p.close();
    dying.over();
    // P is gone: the store's liveness is D's from here (P and D share this test's one store object).
    unbindLiveness(journal);
    const before = await events();
    expect(before.some((e) => e.kind === 'tool-result'), "P's log stops before the tool's result").toBe(false);
    expect(before.some((e) => e.kind === 'status' && (e.data as any).state === 'completed')).toBe(false);
    const modelCalls = calls.n;
    const toolCalls = executions.n;
    expect(toolCalls).toBe(1);

    // D, alive, finds P gone and takes the run over.
    const d = liveness(`D-${unique()}`);
    const runsD = new DetachedRuns({ journal, liveness: d, resume: () => launch(journal), sweepMs: 0 });
    perTest.push(() => runsD.close());
    expect(await runsD.sweep()).toBe(1);
    await until('the run is read as completed', async () => { const st = (await events()).filter((e) => e.kind === 'status'); return (st[st.length - 1]?.data as any)?.state === 'completed'; });
    const evs = await events();
    expect(evs.filter((e) => e.kind === 'tool-result').map((e) => (e.data as any).output), "the tool's result").toContain('found it');
    expect(textOf(evs as any), 'the answer').toContain('found it');
    const seqs = evs.map((e) => e.seq);
    expect(new Set(seqs).size, 'no event twice').toBe(seqs.length);
    expect(calls.n, 'replayed from the journal: no model call').toBe(modelCalls);
    expect(executions.n, 'and no tool call').toBe(toolCalls);
  });
});
