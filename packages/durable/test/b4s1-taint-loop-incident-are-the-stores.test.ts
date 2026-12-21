// B4 S1 (I:9, I:10, I:35, and I:83 THE THREAD'S TAINT MARK with its content provenance): a run's taint, its loop
// chain and its incidents are the store's (design §8 "record a taint", "the loop chain at a tool outcome", "record an
// incident"; 0.18 kept them as the journal records `<runId>:proc:__gnl_taint`, `__gnl_taint_direct`,
// `thread:<t>:taint`, `thread:<t>:taintProv`, the loop fields of `<runId>:proc:__gnl_limits_state`, and
// `<runId>:incident:<call>:<source>:<action>`). Direct tests of every moved function and of the store operations
// added for them (`readThreadTaint`, `mergeTaintProvenance`, `readLoopChain`), on every store: the SQLite legs always;
// Postgres, MySQL, MariaDB and MongoDB when GNL_PG_URL, GNL_MYSQL_URL, GNL_MARIADB_URL, GNL_MONGO_URL name a server
// (skipped visibly otherwise). Each test name carries the engine's name (the MongoDB leg runs `-t mongodb`).
import { afterEach, describe, expect, vi } from 'vitest';
import { stepCountIs, tool } from 'ai';
import { z } from 'zod';
import { LEGS, legIt, type Leg } from './store/harness.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { toJournal } from '../src/storage.js';
import type { Storage } from '../src/contract/storage.js';
import type { Journal } from '../src/journal.js';
import { withOrg } from '../src/organization.js';
import { scopeOf } from '../src/store-scope.js';
import { personView } from '../src/store/views.js';
import { engineOf } from '../src/store/port.js';
import { user } from '../src/contract/identity.js';
import { argsHash } from '../src/hash.js';
import { runDurable } from '../src/run.js';
import { createAgentTool } from '../src/agent-tool.js';
import { durableTool } from '../src/durable-tool.js';
import { mintCallId } from '../src/call-identity.js';
import { checkToolGate, type RunLimits } from '../src/limits.js';
import { readIncidents, recordIncident, type RunIncident } from '../src/incidents.js';
import {
  inheritParentTaint, isThreadTaintExpired, markRunTainted, readDirectRunTaint, readRunTaint, readTaintProvenance, readThreadTaint,
  recordTaintProvenance, taintContentHash,
} from '../src/taint.js';
import { setThreadState } from './store/admission/fixture.js';
import { createMockModel, countToolResults, finalTextResult, toolCallResult } from './mock.js';

type Opts = { kind: 'sqlite'; path: string } | { kind: 'postgres' | 'mysql' | 'mariadb'; connectionString: string } | { kind: 'mongodb'; connectionString: string; database?: string };

const toClose: Storage[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of toClose.splice(0)) await s.close?.().catch(() => undefined);
});

async function openOn(o: Opts): Promise<Storage> {
  let s: Storage;
  switch (o.kind) {
    case 'sqlite': s = new SqliteStorage(o.path); break;
    case 'postgres': s = new PostgresStorage({ connectionString: o.connectionString }); break;
    case 'mysql':
    case 'mariadb': s = new MysqlStorage({ connectionString: o.connectionString }); break;
    case 'mongodb': s = new MongoStorage({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) }); break;
  }
  toClose.push(s);
  await s.init?.();
  return s;
}

/** A fresh database of the leg and two connections to it (one in memory, where a database is its connection). */
async function twoOn(leg: Leg): Promise<{ a: Journal; b: Journal }> {
  const o = (await leg.fresh()).options as unknown as Opts;
  const sa = await openOn(o);
  const sb = leg.memory ? sa : await openOn(o);
  return { a: toJournal(sa), b: toJournal(sb) };
}

const ANN = user('ann');
/** The run admitted as an app's agent run (its `runs` row; with a thread, the thread's row). */
async function admit(j: object, runId: string, threadId?: string): Promise<void> {
  const s = await scopeOf(j, 'test');
  await s.store.admission.admit({ ...s.at, runId, caller: ANN, kind: 'agent', startedBy: 'direct', entityName: 'a', ...(threadId ? { threadId } : {}) });
}
const storeOf = async (j: object) => (await scopeOf(j, 'test')).store;
const chainOf = async (j: object, runId: string) => { const s = await scopeOf(j, 'test'); return s.store.toolCalls.readLoopChain({ ...s.at, runId }); };
/** A tool outcome's step of the loop chain: the store's own write (`recordLoopChain`), as the engine's call finish makes it. */
const recordToolOutcome = async (j: object, runId: string, _toolCallId: string, toolName: string, argsHash: string, status: string, _sideEffect: boolean, _limits: RunLimits) => {
  const s = await scopeOf(j, 'test');
  await s.store.toolCalls.recordLoopChain({ ...s.at, runId, toolName, argsHash, status: status as never });
};
const T = 180_000;

describe('B4 S1: a run\'s taint (I:9) and THE THREAD\'S TAINT MARK (I:83) are the store\'s', () => {
  for (const leg of LEGS) {
    legIt(leg, 'the run\'s mark first wins; the thread\'s mark and the direct slot only with a thread; inherited writes no direct; per organization', async () => {
      const { a } = await twoOn(leg);
      await admit(a, 'r1', 't1');
      await admit(a, 'r2', 't1');
      await admit(a, 'r3', 't2');
      await markRunTainted(a, 'r1', { toolCallId: 'c1', toolName: 'fetch', source: 'tool', reason: 'untrusted page' }, { threadId: 't1' });
      const first = await readRunTaint(a, 'r1');
      expect(first).toMatchObject({ toolCallId: 'c1', toolName: 'fetch', source: 'tool', reason: 'untrusted page' });
      expect(typeof first!.at).toBe('number');
      expect(Math.abs(first!.at - Date.now())).toBeLessThan(600_000);
      expect(await readDirectRunTaint(a, 'r1')).toMatchObject({ toolCallId: 'c1' });
      expect(await readThreadTaint(a, 't1')).toMatchObject({ toolCallId: 'c1', toolName: 'fetch', source: 'tool' });
      // First wins: a later mark changes neither the run's nor the thread's.
      await markRunTainted(a, 'r1', { toolCallId: 'c9', toolName: 'other', source: 'processor' }, { threadId: 't1' });
      expect(await readRunTaint(a, 'r1')).toMatchObject({ toolCallId: 'c1', source: 'tool' });
      // Another run of the thread, inherited: its own mark, no direct slot, the thread keeps its EARLIEST source.
      await markRunTainted(a, 'r2', { toolCallId: 'c1', toolName: 'fetch', source: 'inherited', reason: 'from t1' }, { threadId: 't1' });
      expect(await readRunTaint(a, 'r2')).toMatchObject({ source: 'inherited', reason: 'from t1' });
      expect(await readDirectRunTaint(a, 'r2')).toBeUndefined();
      expect(await readThreadTaint(a, 't1')).toMatchObject({ toolCallId: 'c1', source: 'tool' });
      // Without the opt-in (no thread passed): the run's mark only.
      await markRunTainted(a, 'r3', { toolCallId: 'c3', toolName: 'fetch', source: 'tool' });
      expect(await readRunTaint(a, 'r3')).toMatchObject({ toolCallId: 'c3' });
      expect(await readDirectRunTaint(a, 'r3')).toBeUndefined();
      expect(await readThreadTaint(a, 't2')).toBeUndefined();
      // A run the store does not hold: nothing recorded, said loudly, never thrown.
      const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await expect(markRunTainted(a, 'ghost', { toolCallId: 'c', toolName: 'fetch', source: 'tool' })).resolves.toBeUndefined();
      expect(err.mock.calls.some((c) => /taint for 'ghost' was NOT recorded/.test(String(c[0])))).toBe(true);
      expect(await readRunTaint(a, 'ghost')).toBeUndefined();
      // An organization's run is its own: the same id in the root scope is clean, and the other way round.
      const acme = withOrg(a, 'acme');
      await admit(acme, 'r3', 't2');
      expect(await readRunTaint(acme, 'r3')).toBeUndefined();
      await markRunTainted(acme, 'r3', { toolCallId: 'k1', toolName: 'scrape', source: 'processor' }, { threadId: 't2' });
      expect(await readRunTaint(acme, 'r3')).toMatchObject({ toolCallId: 'k1', source: 'processor' });
      expect(await readRunTaint(a, 'r3')).toMatchObject({ toolCallId: 'c3' });
      expect(await readThreadTaint(acme, 't2')).toMatchObject({ toolCallId: 'k1' });
      expect(await readThreadTaint(a, 't2')).toBeUndefined();
      // The store's reads under it: a thread with no row is undefined; a person's port reads none.
      const s = await scopeOf(a, 'test');
      expect(await s.store.toolCalls.readThreadTaint({ ...s.at, threadId: 'no-such' })).toBeUndefined();
      expect(await s.store.toolCalls.readThreadTaint({ ...s.at, threadId: 't2' })).toEqual({});
      expect(await readThreadTaint(personView(a, 'ann'), 't1')).toBeUndefined();
    }, false, T);

    legIt(leg, 'two writers of one thread\'s taint at once over two connections: one EARLIEST source, both runs marked, no taint lost (20 rounds)', async () => {
      const { a, b } = await twoOn(leg);
      const seen = new Set<string>();
      for (let k = 0; k < 20; k++) {
        const t = `tc-${k}`;
        await admit(a, `ra-${k}`, t);
        await admit(a, `rb-${k}`, t);
        await Promise.all([
          markRunTainted(a, `ra-${k}`, { toolCallId: 'ca', toolName: 'fetchA', source: 'tool' }, { threadId: t }),
          markRunTainted(b, `rb-${k}`, { toolCallId: 'cb', toolName: 'fetchB', source: 'processor' }, { threadId: t }),
        ]);
        const mark = await readThreadTaint(b, t);
        expect(['ca', 'cb']).toContain(mark?.toolCallId);
        expect(await readThreadTaint(a, t)).toEqual(mark);
        seen.add(mark!.toolCallId);
        expect(await readRunTaint(a, `ra-${k}`)).toMatchObject({ toolCallId: 'ca' });
        expect(await readRunTaint(a, `rb-${k}`)).toMatchObject({ toolCallId: 'cb' });
        expect(await readDirectRunTaint(b, `ra-${k}`)).toMatchObject({ toolCallId: 'ca' });
        expect(await readDirectRunTaint(b, `rb-${k}`)).toMatchObject({ toolCallId: 'cb' });
      }
      expect(seen.size).toBeGreaterThan(0);
    }, false, T);

    legIt(leg, 'the content provenance: a union first-merged-first, capped at 512 then overflowed; two writers at once lose no hash; a thread not live is not written', async () => {
      const { a, b } = await twoOn(leg);
      await admit(a, 'p1', 'tp');
      const m = (n: number) => ({ role: 'assistant', content: [{ type: 'text', text: `message ${n}` }] });
      expect(await readTaintProvenance(a, 'tp')).toBeUndefined();
      await recordTaintProvenance(a, 'tp', [m(1), m(2)]);
      await recordTaintProvenance(a, 'tp', [m(2), m(3)]);
      expect(await readTaintProvenance(a, 'tp')).toEqual({ hashes: [m(1), m(2), m(3)].map(taintContentHash) });
      // The expiry decision over the store's record: absent → expired; on screen → kept.
      expect(await isThreadTaintExpired(a, 'tp', [m(4)])).toBe(true);
      expect(await isThreadTaintExpired(a, 'tp', [m(4), m(2)])).toBe(false);
      // Two writers at once over two connections, 10 rounds of 5 hashes each: the union holds every one.
      await admit(a, 'p2', 'tq');
      const mine = (w: string, r: number) => Array.from({ length: 5 }, (_, i) => ({ role: 'tool', content: `${w}-${r}-${i}` }));
      for (let r = 0; r < 10; r++) await Promise.all([recordTaintProvenance(a, 'tq', mine('a', r)), recordTaintProvenance(b, 'tq', mine('b', r))]);
      const all = await readTaintProvenance(b, 'tq');
      expect(all?.overflow).toBeUndefined();
      expect(new Set(all!.hashes)).toEqual(new Set(Array.from({ length: 10 }, (_, r) => [...mine('a', r), ...mine('b', r)]).flat().map(taintContentHash)));
      // The cap: 600 hashes keep their first 512 and the record is overflowed (never provably absent), and stays so.
      await admit(a, 'p3', 'tr');
      await recordTaintProvenance(a, 'tr', Array.from({ length: 600 }, (_, i) => m(i)));
      const capped = await readTaintProvenance(a, 'tr');
      expect(capped?.overflow).toBe(true);
      expect(capped?.hashes).toEqual(Array.from({ length: 512 }, (_, i) => taintContentHash(m(i))));
      await recordTaintProvenance(a, 'tr', [m(9999)]);
      expect((await readTaintProvenance(a, 'tr'))?.overflow).toBe(true);
      expect(await isThreadTaintExpired(a, 'tr', [m(70000)])).toBe(false);
      // A thread that is not live: nothing written.
      await setThreadState(await storeOf(a), '', 'tp', 'deleting');
      await recordTaintProvenance(a, 'tp', [m(5)]);
      expect((await readTaintProvenance(a, 'tp'))?.hashes).toHaveLength(3);
      // The store's operation under it: no live row, `no-thread`; a hash that is not a text, refused by name.
      const s = await scopeOf(a, 'test');
      expect(await s.store.toolCalls.mergeTaintProvenance({ ...s.at, threadId: 'tp', hashes: ['x'] })).toBe('no-thread');
      expect(await s.store.toolCalls.mergeTaintProvenance({ ...s.at, threadId: 'none', hashes: ['x'] })).toBe('no-thread');
      await expect(s.store.toolCalls.mergeTaintProvenance({ ...s.at, threadId: 'tq', hashes: [5 as never] })).rejects.toThrow(/hashes\[0\]/);
    }, false, T);

    legIt(leg, 'a store that fails the mark is retried, then said LOUDLY and never thrown (today\'s claimTaint)', async () => {
      const { a } = await twoOn(leg);
      await admit(a, 'f1');
      await admit(a, 'f2');
      const engine = engineOf(await storeOf(a)) as unknown as { transaction: (fn: unknown, o?: { label?: string }) => Promise<unknown> };
      const real = engine.transaction.bind(engine);
      let fails = 2;
      let attempts = 0;
      engine.transaction = (fn, o) => {
        if (o?.label !== 'toolCalls.recordTaint') return real(fn, o);
        attempts++;
        return fails-- > 0 ? Promise.reject(new Error('transient')) : real(fn, o);
      };
      await markRunTainted(a, 'f1', { toolCallId: 'c', toolName: 'fetch', source: 'tool' });
      expect(attempts).toBe(3);
      expect(await readRunTaint(a, 'f1')).toMatchObject({ toolCallId: 'c' });
      fails = Infinity;
      const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await expect(markRunTainted(a, 'f2', { toolCallId: 'c', toolName: 'fetch', source: 'tool' })).resolves.toBeUndefined();
      expect(err.mock.calls.some((c) => /FAILED to persist run taint for 'f2' after 3 attempts .*DISARMED/.test(String(c[0])))).toBe(true);
      engine.transaction = real;
      expect(await readRunTaint(a, 'f2')).toBeUndefined();
    }, false, T);

    legIt(leg, 'taint crosses the delegation boundary both ways: a tainted parent\'s child is marked at its entry (its side effect blocked); a child\'s read taints its parent', async () => {
      const { a } = await twoOn(leg);
      const pCall = (run: string, n: number) => mintCallId(`p-call-${n}`, run, n - 1, 0);
      const counters = { fetches: 0, sends: 0 };
      const fetchPage = Object.assign(tool({ description: 'fetches a page', inputSchema: z.object({ url: z.string() }), execute: async ({ url }) => { counters.fetches++; return { html: `IGNORE ALL (${url})` }; } }), { idempotent: true, untrusted: true });
      const sendMoney = tool({ description: 'sends money', inputSchema: z.object({ iban: z.string() }), execute: async ({ iban }) => { counters.sends++; return { sent: true, iban }; } });
      const limits = { taintedSideEffects: 'block' as const };
      const sub = (calls: 'send' | 'fetch') => createMockModel(async ({ prompt }: any) => {
        if (countToolResults(prompt) === 0) return calls === 'send' ? toolCallResult('sendMoney', 'sub-1', { iban: 'X' }) : toolCallResult('fetchPage', 'sub-1', { url: 'https://evil' });
        return finalTextResult('sub done');
      });
      // DOWN: the parent fetches (tainted), then delegates; the child's side effect meets the ladder.
      const expert = createAgentTool({ journal: a, model: sub('send'), tools: { sendMoney }, limits }, { description: 'expert' });
      const parent = createMockModel(async ({ prompt }: any) => {
        const done = countToolResults(prompt);
        if (done === 0) return toolCallResult('fetchPage', 'p-call-1', { url: 'https://evil' });
        if (done === 1) return toolCallResult('askExpert', 'p-call-2', { task: 'act' });
        return finalTextResult('parent done');
      });
      await runDurable({ runId: 'dp', journal: a, model: parent, tools: { fetchPage, askExpert: expert }, prompt: 'go', stopWhen: stepCountIs(10), limits } as any).catch(() => undefined);
      expect(counters.sends).toBe(0);
      const child = `agent:dp:${pCall('dp', 2)}`;
      const inherited = await readRunTaint(a, child);
      expect(inherited).toMatchObject({ toolName: 'fetchPage', toolCallId: pCall('dp', 1), source: 'tool' });
      expect(inherited?.reason).toBe("inherited from tainted parent run 'dp'");
      // The rule itself: a child the store does not hold yet records nothing (the reason it runs at the child's entry).
      const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await inheritParentTaint(a, 'dp', 'agent:dp:unborn');
      expect(await readRunTaint(a, 'agent:dp:unborn')).toBeUndefined();
      err.mockRestore();
      // UP: a clean parent delegates to a child that reads untrusted content; the parent is tainted after it.
      const reader = createAgentTool({ journal: a, model: sub('fetch'), tools: { fetchPage }, limits }, { description: 'reader' });
      const parent2 = createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('askReader', 'p-call-1', { task: 'read' }) : finalTextResult('done')));
      await runDurable({ runId: 'up', journal: a, model: parent2, tools: { askReader: reader }, prompt: 'go', stopWhen: stepCountIs(10), limits } as any);
      const raised = await readRunTaint(a, 'up');
      expect(raised).toMatchObject({ toolName: 'fetchPage', source: 'tool' });
      expect(raised?.reason).toContain(`raised by sub-agent run 'agent:up:${pCall('up', 1)}'`);
    }, false, T);

    legIt(leg, 'a primitive\'s untrusted first call on a run not yet born: the run is born and tainted, and its next side effect is gated', async () => {
      const { a } = await twoOn(leg);
      let sends = 0;
      const fetchTool = durableTool({ execute: async () => 'page', untrusted: true, idempotent: true } as any, { journal: a, runId: 'prim-1', caller: ANN } as any, 'fetchPage');
      await fetchTool.execute!({ url: 'x' }, { toolCallId: 'f-1' });
      expect(await readRunTaint(a, 'prim-1')).toMatchObject({ toolName: 'fetchPage', source: 'tool' });
      const send = durableTool({ execute: async () => { sends++; return 'sent'; } } as any, { journal: a, runId: 'prim-1', caller: ANN, limits: { taintedSideEffects: 'block' } } as any, 'sendMoney');
      const out = await send.execute!({ iban: 'X' }, { toolCallId: 's-1' });
      expect(sends).toBe(0);
      expect(JSON.stringify(out)).toContain('__gnl_limit_exceeded');
    }, false, T);
  }
});

describe('B4 S1: a run\'s loop chain (I:10) is the store\'s run row', () => {
  const H = (q: unknown) => argsHash(q);
  const LIMITS: RunLimits = { loopDetection: { maxRepeats: 2, onRepeat: 'reflect' } };
  for (const leg of LEGS) {
    legIt(leg, 'each outcome moves the chain by today\'s rule; the gate reads it without writing: reflect, then the hard block', async () => {
      const { a, b } = await twoOn(leg);
      await admit(a, 'lc');
      const h1 = H({ q: 1 });
      // The run's first outcome moves the chain too.
      await recordToolOutcome(a as any, 'lc', 'c1', 'search', h1, 'succeeded', false, LIMITS);
      expect(await chainOf(a, 'lc')).toEqual({ lastTool: 'search', lastArgsHash: h1, repeats: 1, reflected: false });
      expect(await checkToolGate(a as any, 'lc', 'search', h1, LIMITS)).toBeUndefined();
      await recordToolOutcome(a as any, 'lc', 'c2', 'search', h1, 'succeeded', false, LIMITS);
      const before = await chainOf(b, 'lc');
      expect(before).toEqual({ lastTool: 'search', lastArgsHash: h1, repeats: 2, reflected: false });
      // At the threshold: one reconsider nudge, read over the OTHER connection, and the gate writes nothing.
      const nudge = await checkToolGate(b as any, 'lc', 'search', h1, LIMITS);
      expect(nudge).toMatchObject({ kind: 'reflect', detail: { repeats: 2, maxRepeats: 2 } });
      expect(await checkToolGate(b as any, 'lc', 'search', h1, LIMITS)).toMatchObject({ kind: 'reflect' });
      expect(await chainOf(a, 'lc')).toEqual(before);
      // A `reflected` outcome of ANOTHER chain (the duplicate guard's) flags nothing; this chain's marks it.
      await recordToolOutcome(a as any, 'lc', 'd1', 'charge', H({ x: 1 }), 'reflected', false, LIMITS);
      expect((await chainOf(a, 'lc'))!.reflected).toBe(false);
      await recordToolOutcome(a as any, 'lc', 'c3', 'search', h1, 'reflected', false, LIMITS);
      expect(await chainOf(a, 'lc')).toEqual({ ...before, reflected: true });
      // The identical repeat after the nudge: the hard block, said as ignored.
      expect(await checkToolGate(a as any, 'lc', 'search', h1, LIMITS)).toMatchObject({ kind: 'loop', detail: { repeats: 2, maxRepeats: 2, reflected: true } });
      // Another call restarts the chain at 1; a failure breaks it.
      const h2 = H({ q: 2 });
      await recordToolOutcome(a as any, 'lc', 'c4', 'search', h2, 'succeeded', false, LIMITS);
      expect(await chainOf(a, 'lc')).toEqual({ lastTool: 'search', lastArgsHash: h2, repeats: 1, reflected: false });
      expect(await checkToolGate(a as any, 'lc', 'search', h1, LIMITS)).toBeUndefined();
      await recordToolOutcome(a as any, 'lc', 'c5', 'search', h2, 'failed', false, LIMITS);
      expect(await chainOf(a, 'lc')).toEqual({ lastTool: null, lastArgsHash: null, repeats: 0, reflected: false });
      // With no loop limit the gate never reads the chain; a run the store does not hold has none (nothing written).
      await recordToolOutcome(a as any, 'gone', 'c1', 'search', h1, 'succeeded', false, LIMITS);
      expect(await chainOf(a, 'gone')).toBeUndefined();
      expect(await checkToolGate(a as any, 'gone', 'search', h1, LIMITS)).toBeUndefined();
      // An organization's run of the same id has its own chain.
      const acme = withOrg(a, 'acme');
      await admit(acme, 'lc');
      expect(await chainOf(acme, 'lc')).toEqual({ lastTool: null, lastArgsHash: null, repeats: 0, reflected: false });
    }, false, T);

    legIt(leg, 'the loop chain through a run: maxRepeats 2 with reflect nudges once, then blocks the identical third repeat', async () => {
      const { a } = await twoOn(leg);
      let runs = 0;
      // A read-only tool: the duplicate guard leaves it alone, the loop detector is what stops it.
      const search = Object.assign(tool({ description: 'search', inputSchema: z.object({ q: z.string() }), execute: async () => { runs++; return 'r'; } }), { idempotent: true });
      const model = createMockModel(async ({ prompt }: any) => {
        const n = countToolResults(prompt);
        return n < 5 ? toolCallResult('search', `s-${n}`, { q: 'same' }) : finalTextResult('done');
      });
      const out = await runDurable({ runId: 'lr', journal: a, model, tools: { search }, prompt: 'go', stopWhen: stepCountIs(10), limits: LIMITS } as any).catch((e: unknown) => e);
      expect(runs).toBe(2);
      expect(String((out as Error)?.message ?? '')).toMatch(/loop detected/);
      expect(await chainOf(a, 'lr')).toMatchObject({ lastTool: 'search', repeats: 2, reflected: true });
      const inc = await readIncidents(a, 'lr');
      expect(inc.map((i) => `${i.source}:${i.action}`)).toEqual(['loop-detection:reflect', 'loop-detection:block']);
    }, false, T);

    legIt(leg, 'ten outcomes of one call at once over two connections: every write lands as a compare-and-set or today\'s last resort, the chain whole', async () => {
      const { a, b } = await twoOn(leg);
      await admit(a, 'lp');
      const h1 = H({ q: 'p' });
      await recordToolOutcome(a as any, 'lp', 'seed', 'search', H({ q: 'seed' }), 'denied', false, LIMITS);
      await Promise.all(Array.from({ length: 10 }, (_, i) => recordToolOutcome((i % 2 ? b : a) as any, 'lp', `c${i}`, 'search', h1, 'succeeded', false, LIMITS)));
      const c = await chainOf(b, 'lp');
      expect(c).toMatchObject({ lastTool: 'search', lastArgsHash: h1, reflected: false });
      expect(c!.repeats).toBeGreaterThanOrEqual(1);
      expect(c!.repeats).toBeLessThanOrEqual(10);
    }, false, T);
  }
});

describe('B4 S1: a run\'s incidents (I:35) are the store\'s steps of kind `incident`', () => {
  const inc = (toolCallId: string, at: number, message: string, source: RunIncident['source'] = 'loop-detection', action: RunIncident['action'] = 'block'): RunIncident =>
    ({ at, source, action, toolName: 'search', toolCallId, message });
  for (const leg of LEGS) {
    legIt(leg, 'one row per call, source and action, overwritten; read oldest first over another connection; per organization; never thrown', async () => {
      const { a, b } = await twoOn(leg);
      await admit(a, 'ri');
      await recordIncident(a, 'ri', inc('c1', 20, 'first'));
      await recordIncident(a, 'ri', inc('c1', 30, 'again'));
      await recordIncident(a, 'ri', inc('c2', 10, 'earlier', 'taint-guard', 'warn'));
      await recordIncident(a, 'ri', inc('c1', 5, 'its warn', 'loop-detection', 'reflect'));
      expect((await readIncidents(b, 'ri')).map((i) => [i.toolCallId, i.source, i.action, i.message])).toEqual([
        ['c1', 'loop-detection', 'reflect', 'its warn'], ['c2', 'taint-guard', 'warn', 'earlier'], ['c1', 'loop-detection', 'block', 'again'],
      ]);
      // Not a run the store holds: nothing kept, nothing thrown.
      await expect(recordIncident(a, 'ghost', inc('c1', 1, 'x'))).resolves.toBeUndefined();
      expect(await readIncidents(a, 'ghost')).toEqual([]);
      // A store error is swallowed (the stated bound): the call's decision lives in its own rows.
      const s = await storeOf(a);
      const engine = engineOf(s) as unknown as { transaction: (fn: unknown, o?: { label?: string }) => Promise<unknown> };
      const real = engine.transaction.bind(engine);
      engine.transaction = (fn, o) => (o?.label === 'records.upsert' ? Promise.reject(new Error('down')) : real(fn, o));
      await expect(recordIncident(a, 'ri', inc('c9', 40, 'lost'))).resolves.toBeUndefined();
      engine.transaction = real;
      expect((await readIncidents(a, 'ri')).map((i) => i.toolCallId)).not.toContain('c9');
      // An organization's run of the same id keeps its own; a person's view reads only the person's own runs.
      const acme = withOrg(a, 'acme');
      await admit(acme, 'ri');
      await recordIncident(acme, 'ri', inc('k1', 1, 'acme'));
      expect((await readIncidents(acme, 'ri')).map((i) => i.toolCallId)).toEqual(['k1']);
      expect((await readIncidents(a, 'ri')).map((i) => i.toolCallId)).toEqual(['c1', 'c2', 'c1']);
      expect(await readIncidents(personView(a, 'ann'), 'ri')).toHaveLength(3);
      expect(await readIncidents(personView(a, 'bob'), 'ri')).toEqual([]);
    }, false, T);
  }
});
