// C9 (I:54): a thread's turn for a background continuation is the store's `threads` row (`turn_run_id`,
// `turn_parent_run_id`, `turn_at`; design §8 "take a thread's turn for a background continuation"; 0.18 kept it in the
// journal record `xthr:<thread>:turn`). Direct tests of the moved function (`deferred.ts` `takeThreadTurn`) and of the
// store's round under it, on every store: the SQLite legs always; Postgres, MySQL, MariaDB and MongoDB when
// GNL_PG_URL, GNL_MYSQL_URL, GNL_MARIADB_URL, GNL_MONGO_URL name a server (skipped visibly otherwise). Each test name
// carries the engine's name (the MongoDB leg runs `-t mongodb`).
//   - the round: taken on a quiet live thread; held by another until the engine judges the holder free; waits while
//     another run of the thread executes (the `task:` ids and the taker itself never asked about); a thread that is
//     not `live` (being deleted, a copy being built, not there) is refused at once, nothing written;
//   - who wins: two continuations take one thread's turn at once over two connections — exactly one, 20 rounds;
//   - with real processes (every leg but the in-memory one, which no other process can open), as an app runs it:
//     two continuations of one thread run one after the other; a user's live turn is waited for and the thread
//     reads in order; a continuation's process killed while it answers keeps the turn, and the next one waits for
//     its answer elsewhere; a continuation's turn on a thread that is not `live` ends the task (B3's gate): the wake is
//     refused at once with nothing born or written, the task's next execution is refused on the same thread and
//     parked, and nothing wakes the agent later.
import { afterEach, describe, expect } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeFileSync } from 'node:fs';
import { LEGS, legIt, type Leg } from './store/harness.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { toJournal } from '../src/storage.js';
import type { Storage } from '../src/contract/storage.js';
import type { Journal } from '../src/journal.js';
import { scopeOf } from '../src/store-scope.js';
import { user } from '../src/contract/identity.js';
import { ThreadNotLiveError } from '../src/store/errors.js';
import type { AdmitRunInput, TurnJudge } from '../src/store/admission/types.js';
import { takeThreadTurn } from '../src/deferred.js';
import { mintCallId } from '../src/call-identity.js';
import { rowOf, setThreadState } from './store/admission/fixture.js';
import { startNode, post, waitFor, stopNode, sleep, linesOf, effectCount, type Node, type Store as NodeStore } from './detached/harness.js';
import { mkdtempSync, existsSync } from 'node:fs';
import { engineOf } from '../src/store/port.js';
import type { Store } from '../src/store/port.js';
import type { MongoEngine } from '../src/store/mongo-engine.js';
import { displayMillis } from '../src/store/time.js';
import { readRunEvents } from '../src/run-events.js';
import { tmpdir } from 'node:os';

const fixture = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'deferred-node.ts');
const T = 180_000;

type Opts = { kind: 'sqlite'; path: string } | { kind: 'postgres' | 'mysql' | 'mariadb'; connectionString: string } | { kind: 'mongodb'; connectionString: string; database?: string };

const toClose: Storage[] = [];
const live: Node[] = [];
afterEach(async () => {
  await Promise.all(live.splice(0).map(stopNode));
  for (const s of toClose.splice(0)) await s.close?.().catch(() => undefined);
});

/** The bundled store class over the database `o` names. */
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
async function twoOn(leg: Leg): Promise<{ o: Opts; a: Journal; b: Journal }> {
  const o = (await leg.fresh()).options as unknown as Opts;
  const sa = await openOn(o);
  const sb = leg.memory ? sa : await openOn(o);
  return { o, a: toJournal(sa), b: toJournal(sb) };
}

const ANN = user('ann');
const agentOn = (runId: string, threadId: string, extra: Partial<AdmitRunInput> = {}) =>
  ({ runId, caller: ANN, kind: 'agent' as const, startedBy: 'direct' as const, entityName: 'a', threadId, ...extra });
const TURN = { turn_run_id: 'text', turn_parent_run_id: 'text', turn_at: 'time' } as const;

const NOT_SHARED = 'an in-memory database is not shared with another process';

// ── the app, in real processes (fixtures/deferred-node.ts on the leg's database) ─────────────────────────────────────
function appStore(o: Opts): NodeStore {
  const dir = mkdtempSync(join(tmpdir(), 'gnl-c9-'));
  return { kind: 'sqlite', where: join(dir, 'unused.db'), dir, effects: join(dir, 'effects.log'), drop() {} };
}
const node = async (s: NodeStore, o: Opts, env: Record<string, string> = {}) => {
  const n = await startNode(s, { DF_STORE: JSON.stringify(o), DF_DEADLINE_MS: '170000', ...env }, fixture);
  live.push(n);
  return n;
};
const get = async (n: Node, path: string) => (await fetch(n.url(path))).json();
const chat = async (n: Node, body: Record<string, unknown>) => (await post(n, '/chat', body)).json();
const thread = (n: Node, threadId: string): Promise<Array<{ role: string; text: string }>> => get(n, `/thread?threadId=${encodeURIComponent(threadId)}`);
const results = (msgs: Array<{ role: string; text: string }>) => msgs.filter((m) => m.role === 'user' && m.text.startsWith('Background task'));
const roles = (msgs: Array<{ role: string; text: string }>) => msgs.map((m) => (m.role === 'user' && m.text.startsWith('Background task') ? 'R' : m.role[0])).join(' ');
const calls = (s: NodeStore) => linesOf(`${s.effects}.calls`).map((l) => l.split(' '));
const contCalls = (s: NodeStore) => calls(s).filter((c) => c[1] === 'cont');
const done = async (n: Node, runId: string) => (await get(n, `/outcome?runId=${encodeURIComponent(runId)}`))?.status === 'completed';
const gid = (runId: string, callId = 'call-1', index = 0) => mintCallId(callId, runId, 0, index);

/** Each continuation's answer window: its first model call and its answer's end (the `.calls` lines). */
function windows(s: NodeStore, parent: string): Array<{ c: string; start: number; lastStart: number; end: number }> {
  const all = calls(s);
  return [gid(parent, 'call-1', 0), gid(parent, 'call-2', 1)].map((c) => {
    const tag = `task:${parent}:${c}`;
    const starts = all.filter((x) => x[1] === 'cont' && x.slice(3).join(' ').includes(tag)).map((x) => Number(x[2]));
    const end = all.find((x) => x[1] === 'cont-end' && x.slice(3).join(' ').includes(tag));
    return { c, start: Math.min(...starts), lastStart: Math.max(...starts), end: Number(end?.[2]) };
  }).sort((x, y) => x.end - y.end);
}

describe('C9: a thread\'s turn for a background continuation is the store\'s', () => {
  for (const leg of LEGS) {
    legIt(leg, 'the store\'s round with the engine\'s judge: taken on a quiet thread; held until the holder is free; waits while another run executes; the task and the taker are never asked about', async () => {
      const { a } = await twoOn(leg);
      const s = await scopeOf(a, 'test');
      const ad = s.store.admission;
      await ad.admit({ ...s.at, ...agentOn('parent', 'th') });
      await ad.admit({ ...s.at, ...agentOn('task:parent:c1', 'th', { startedBy: 'task', parentRunId: 'parent' }) });
      let free = false;
      let busy = false;
      const holders: Array<{ runId: string; parentRunId: string | null }> = [];
      const asked: string[][] = [];
      const judge: TurnJudge = {
        holderFree: async (h) => { holders.push({ ...h }); return free; },
        executing: async (ids) => { asked.push([...ids].sort()); return busy; },
      };
      const turn = (runId: string) => ad.takeThreadTurn({ ...s.at, threadId: 'th', runId, parentRunId: 'parent', judge });
      const row = () => rowOf(s.store, 'threads', { org_id: s.at.orgId ?? '', thread_id: 'th' }, TURN);

      // A quiet live thread: taken (the turn written: this continuation, its parent, the store's clock).
      expect((await row())).toMatchObject({ turn_run_id: null, turn_parent_run_id: null, turn_at: null });
      busy = true;
      expect(await turn('cont:parent:c1')).toEqual({ outcome: 'wait', why: 'executing' });
      expect(asked.at(-1), 'the thread\'s other runs asked about: no task, not the taker').toEqual(['parent']);
      const first = (await row())!;
      expect(first).toMatchObject({ turn_run_id: 'cont:parent:c1', turn_parent_run_id: 'parent' });
      expect(typeof first.turn_at).toBe('number');
      busy = false;
      // Its holder asking again: no write (the row as it was), and taken once nothing executes.
      expect(await turn('cont:parent:c1')).toEqual({ outcome: 'taken' });
      expect(await row()).toEqual(first);
      expect(holders, 'its own holder is never judged').toEqual([]);
      // Another continuation: the holder judged not free → held, nothing written.
      expect(await turn('cont:parent:c2')).toEqual({ outcome: 'wait', why: 'held' });
      expect(holders).toEqual([{ runId: 'cont:parent:c1', parentRunId: 'parent' }]);
      expect(await row()).toEqual(first);
      // The holder judged free → the turn moves to the taker.
      free = true;
      await ad.admit({ ...s.at, ...agentOn('cont:parent:c1', 'th', { startedBy: 'continuation', parentRunId: 'parent', threadAccess: 'continuation' }) });
      expect(await turn('cont:parent:c2')).toEqual({ outcome: 'taken' });
      expect(asked.at(-1), 'a born continuation is another run of the thread').toEqual(['cont:parent:c1', 'parent']);
      expect(await row()).toMatchObject({ turn_run_id: 'cont:parent:c2', turn_parent_run_id: 'parent' });
    }, false, T);

    legIt(leg, 'a thread that is not `live` refuses the turn at once with nothing written: being deleted, a copy being built, not there (the store\'s round and `takeThreadTurn`)', async () => {
      const { a } = await twoOn(leg);
      const s = await scopeOf(a, 'test');
      const ad = s.store.admission;
      await ad.admit({ ...s.at, ...agentOn('parent', 'th') });
      const o = s.at.orgId ?? '';
      let asked = 0;
      const executing = async () => { asked++; return false; };
      const me = { runId: 'cont:parent:c1', parentRunId: 'parent', waiting: 'task:parent:c1', baseline: { lineage: ['parent'] } };
      for (const state of ['deleting', 'building'] as const) {
        await setThreadState(s.store, o, 'th', state);
        const t0 = Date.now();
        const err = await takeThreadTurn(a, 'th', me, executing, { pollMs: 5_000 }).then(() => undefined, (e: unknown) => e);
        expect(err, state).toBeInstanceOf(ThreadNotLiveError);
        expect((err as ThreadNotLiveError).state).toBe(state);
        expect(Date.now() - t0, `${state}: refused at its first round, not polled`).toBeLessThan(5_000);
        expect(await rowOf(s.store, 'threads', { org_id: o, thread_id: 'th' }, TURN)).toMatchObject({ turn_run_id: null, turn_at: null });
      }
      expect(asked, 'nothing judged on a thread that is not live').toBe(0);
      await expect(takeThreadTurn(a, 'never-made', me, executing, { pollMs: 5_000 })).rejects.toMatchObject({ name: 'ThreadNotLiveError', state: 'absent' });
      // Live again: the same call takes it.
      await setThreadState(s.store, o, 'th', 'live');
      await takeThreadTurn(a, 'th', me, executing, { pollMs: 20 });
      expect(await rowOf(s.store, 'threads', { org_id: o, thread_id: 'th' }, TURN)).toMatchObject({ turn_run_id: 'cont:parent:c1', turn_parent_run_id: 'parent' });
    }, false, T);

    legIt(leg, 'who wins: two continuations take one thread\'s turn at once over two connections — exactly one, 20 rounds; the holder stays', async () => {
      const { a, b } = await twoOn(leg);
      const sa = await scopeOf(a, 'test');
      const sb = await scopeOf(b, 'test');
      const o = sa.at.orgId ?? '';
      const judge: TurnJudge = { holderFree: async () => false, executing: async () => false };
      for (let r = 0; r < 20; r++) {
        const th = `race-${r}`;
        await sa.store.admission.admit({ ...sa.at, ...agentOn(`p${r}`, th) });
        const [x, y] = await Promise.all([
          sa.store.admission.takeThreadTurn({ ...sa.at, threadId: th, runId: `cont:p${r}:a`, parentRunId: `p${r}`, judge }),
          sb.store.admission.takeThreadTurn({ ...sb.at, threadId: th, runId: `cont:p${r}:b`, parentRunId: `p${r}`, judge }),
        ]);
        const won = [x, y].filter((v) => v.outcome === 'taken');
        expect(won.length, `round ${r}: ${JSON.stringify([x, y])}`).toBe(1);
        const lost = [x, y].find((v) => v.outcome !== 'taken')!;
        expect(['held', 'lost']).toContain((lost as { why: string }).why);
        const holder = (await rowOf(sa.store, 'threads', { org_id: o, thread_id: th }, TURN))!.turn_run_id;
        expect(holder).toBe(x.outcome === 'taken' ? `cont:p${r}:a` : `cont:p${r}:b`);
        // The loser asks again: still held (its holder not free), the holder unchanged.
        const loser = x.outcome === 'taken' ? 'b' : 'a';
        const again = await (loser === 'a' ? sa : sb).store.admission.takeThreadTurn({ ...(loser === 'a' ? sa : sb).at, threadId: th, runId: `cont:p${r}:${loser}`, parentRunId: `p${r}`, judge });
        expect(again).toEqual({ outcome: 'wait', why: 'held' });
        expect((await rowOf(sa.store, 'threads', { org_id: o, thread_id: th }, TURN))!.turn_run_id).toBe(holder);
      }
    }, false, T);

    legIt(leg, 'two continuations of one thread at once (real processes): one turn at a time — the second starts after the first has answered', async () => {
      const o = (await leg.fresh()).options as unknown as Opts;
      const s = appStore(o);
      // The two tasks end on one tick; call-1's wake is slow to write after it looked at the thread, so call-2's wake
      // looks while call-1's continuation holds the turn and is not born yet.
      const env = { DF_TASK_MS: '600', DF_TASK_ALIGN: '1', DF_WAKE_DELAY: 'call-1:150', DF_CONT_MS: '250', DF_SWEEP_MS: '200' };
      const a = await node(s, o, env);
      const b = await node(s, o, env);
      await post(a, '/chat', { runId: 'w4', threadId: 'TW4', text: 'twin tides' });
      await waitFor(async () => (await done(a, `cont:w4:${gid('w4', 'call-1', 0)}`)) && (await done(a, `cont:w4:${gid('w4', 'call-2', 1)}`)), 90_000, 'both continuations');
      const w = windows(s, 'w4');
      expect(w.every((x) => x.start > 0 && x.end >= x.lastStart), JSON.stringify(w)).toBe(true);
      expect(w[1]!.start, `the second continuation started while the first was answering: ${JSON.stringify(w)}`).toBeGreaterThanOrEqual(w[0]!.end);
      expect(effectCount(s), 'side effects').toBe(2);
      const msgs = await thread(b, 'TW4');
      expect(results(msgs).length, 'result messages').toBe(2);
      expect(roles(msgs).endsWith('R a R a'), roles(msgs)).toBe(true);
      expect(contCalls(s).length, 'wakes').toBe(2);
    }, leg.memory ? NOT_SHARED : false, T);

    legIt(leg, 'the user keeps writing while the task runs (real processes): the continuation waits for the live turn; the thread reads in order', async () => {
      const o = (await leg.fresh()).options as unknown as Opts;
      const s = appStore(o);
      const gate = `${s.effects}.gate`;
      const a = await node(s, o, { DF_TASK_GATE: gate, DF_LONG_MS: '80' });
      await chat(a, { runId: 'p6', threadId: 'T6', text: 'research tides' });
      await chat(a, { runId: 'p6b', threadId: 'T6', text: 'hello' });
      // A long answer still streaming when the task ends (30 words × 80 ms): the task is let end once its model call began.
      const long = chat(a, { runId: 'p6c', threadId: 'T6', text: 'long story' });
      await waitFor(() => linesOf(`${s.effects}.calls`).some((l) => l.includes('long story')), 60_000, 'the long turn');
      writeFileSync(gate, '');
      await long;
      await waitFor(() => done(a, `cont:p6:${gid('p6')}`), 60_000, 'the continuation');
      const all = calls(s);
      const contAt = Number(all.find((c) => c[1] === 'cont')![2]);
      const lastLongCall = Math.max(...all.filter((c) => c[3]?.includes('long story')).map((c) => Number(c[2])));
      expect(contAt, 'the continuation started inside a live turn').toBeGreaterThan(lastLongCall);
      // u1 a1(call) t a1(text) | u2 a2 | u3 a3 | R a(answer)
      expect(roles(await thread(a, 'T6'))).toBe('u a t a u a u a R a');
    }, leg.memory ? NOT_SHARED : false, T);

    legIt(leg, 'a crash mid-turn (real processes): the continuation\'s process killed while it answers keeps the turn; another process answers it, and the next continuation waits for that answer', async () => {
      const o = (await leg.fresh()).options as unknown as Opts;
      const s = appStore(o);
      const env = { DF_TASK_MS: '600', DF_TASK_ALIGN: '1', DF_KILL: 'mid-answer', DF_CONT_MS: '150', DF_SWEEP_MS: '200', DF_TRACE: '1' };
      const a = await node(s, o, env);
      const b = await node(s, o, env);
      // A timeout carries both processes' stderr, read when it happens.
      const withStderr = async (wait: Promise<void>): Promise<void> => {
        try { await wait; } catch (e) {
          throw new Error(`${(e as Error).message}\n--- process a stderr ---\n${a.stderr().slice(-3000)}\n--- process b stderr ---\n${b.stderr().slice(-3000)}`);
        }
      };
      // On a red cell the temp dir is KEPT (nothing here removes it) and the message names it: `.calls` (pid, kind, ms, text of
      // every model call), `.killed` (the pid and point of the one self-kill), and which process (a or b) each pid is.
      const t0 = (): number => Math.min(...calls(s).map((c) => Number(c[2])).filter(Number.isFinite));
      const proc = (pid: string) => (pid === String(a.pid) ? 'a' : pid === String(b.pid) ? 'b' : '?');
      const diag = (): string => {
        const killed = linesOf(`${s.effects}.killed`);
        return [
          `kept dir: ${s.dir} (files ${s.effects}.calls, ${s.effects}.killed)`,
          `process a pid ${a.pid}, process b pid ${b.pid}; killed: ${killed.length ? killed.map((k) => `${k} (process ${proc(k.split(' ')[0]!)})`).join('; ') : 'none'}`,
          'model calls (process pid kind +ms text):',
          ...calls(s).map((c) => `  ${proc(c[0]!)} ${c[0]} ${c[1]} +${Number(c[2]) - t0()} ${c.slice(3).join(' ')}`),
        ].join('\n');
      };
      // The store's own rows for the turn and the runs of this cell, read when the cell is red (a dump failure is printed, never hides the error).
      const storeDump = async (): Promise<string> => {
        try {
          const st = await scopeOf(toJournal(await openOn(o)), 'test');
          const org = st.at.orgId ?? '';
          const c1 = gid('k9', 'call-1', 0), c2 = gid('k9', 'call-2', 1);
          const lines: string[] = [];
          const th = await rowOf(st.store, 'threads', { org_id: org, thread_id: 'TK9' }, TURN);
          lines.push(`threads TK9: ${th ? JSON.stringify(th) : 'absent'}`);
          const RUN = { outcome: 'text', exec_status: 'text', exec_at: 'time', holder_process_id: 'text', attempt_epoch: 'int', suspended_count: 'int', parked_reason: 'text' } as const;
          for (const id of ['k9', `task:k9:${c1}`, `task:k9:${c2}`, `cont:k9:${c1}`, `cont:k9:${c2}`]) {
            const r = await rowOf(st.store, 'runs', { org_id: org, run_id: id }, RUN);
            lines.push(`runs ${id}: ${r ? JSON.stringify(r) : 'absent'}`);
          }
          for (const id of [`cont:k9:${c1}`, `cont:k9:${c2}`]) lines.push(`done(b, ${id}): ${await done(b, id)}`);
          return lines.join('\n');
        } catch (de) { return `store dump failed: ${(de as Error).stack ?? String(de)}`; }
      };
      // The tool bodies and the task and continuation runs' rows and writes, on the model calls' clock (+ms from the first model call).
      const bodyDump = async (): Promise<string> => {
        const T0 = t0();
        const lines: string[] = [];
        const rel = (ms: number | null | undefined) => (ms === null || ms === undefined ? 'null' : `+${ms - T0}`);
        const file = (name: string, withMs: boolean) => {
          const f = `${s.effects}${name}`;
          lines.push(`${name || 'effects.log'}${existsSync(f) ? '' : ' (absent)'}:`);
          for (const l of linesOf(f)) {
            const p = l.split(' ');
            lines.push(`  ${proc(p[0]!)} ${withMs && Number.isFinite(Number(p[1])) ? `+${Number(p[1]) - T0} ${p.slice(2).join(' ')}` : p.slice(1).join(' ')}`);
          }
        };
        try { file('', false); file('.started', false); file('.body', true); } catch (de) { lines.push(`file dump failed: ${(de as Error).stack ?? String(de)}`); }
        try {
          const st = await scopeOf(toJournal(await openOn(o)), 'test');
          const org = st.at.orgId ?? '';
          const c1 = gid('k9', 'call-1', 0), c2 = gid('k9', 'call-2', 1);
          const eng = engineOf(st.store as Store);
          for (const id of [`task:k9:${c1}`, `task:k9:${c2}`]) {
            lines.push(`tool_calls of ${id}:`);
            const cols = ['call_id', 'tool_name', 'state', 'holder_process_id', 'claim_epoch', 'attempt', 'started_at', 'renewed_at', 'settled_at'];
            const times = new Set(['started_at', 'renewed_at', 'settled_at']);
            let rows: Array<Record<string, unknown>>;
            if (eng.family === 'sql') {
              const d = eng.dialect;
              const sel = [...cols.map((c) => (times.has(c) ? `${d.exactTimeRead(c)} AS ${d.id(c)}` : d.id(c))), `CASE WHEN ${d.id('result')} IS NULL THEN 0 ELSE 1 END AS has_result`].join(', ');
              const r = await eng.query(`SELECT ${sel} FROM ${d.table('tool_calls')} WHERE org_id = $1 AND run_id = $2`, [org, id]);
              rows = r.rows.map((x: any) => ({
                ...Object.fromEntries(cols.map((c) => [c, x[c] === null || x[c] === undefined ? null : times.has(c) ? rel(displayMillis(d.readTime(x[c])!) as number) : c === 'claim_epoch' || c === 'attempt' ? d.readInt(x[c]) : d.readText(x[c])])),
                result: d.readInt(x.has_result) ? 'present' : 'absent',
              }));
            } else {
              const docs = await (eng as MongoEngine).coll('tool_calls').find({ org_id: org, run_id: id }).toArray();
              rows = docs.map((x: any) => ({
                ...Object.fromEntries(cols.map((c) => [c, x[c] === null || x[c] === undefined ? null : times.has(c) ? rel((x[c] as Date).getTime()) : c === 'claim_epoch' || c === 'attempt' ? Number(x[c]) : x[c]])),
                result: x.result === null || x.result === undefined ? 'absent' : 'present',
              }));
            }
            if (!rows.length) lines.push('  none');
            for (const r of rows) lines.push(`  ${JSON.stringify(r)}`);
          }
          for (const id of [`task:k9:${c1}`, `task:k9:${c2}`]) {
            lines.push(`run_events of ${id} (seq +ms kind):`);
            const evs = await readRunEvents(toJournal(await openOn(o)), id, 0);
            if (!evs.length) lines.push('  none');
            for (const ev of evs) lines.push(`  ${ev.seq} ${rel(ev.at)} ${ev.kind}${ev.kind === 'status' ? ` ${JSON.stringify(ev.data)}` : ''}`);
          }
        } catch (de) { lines.push(`row dump failed: ${(de as Error).stack ?? String(de)}`); }
        try {
          const f = `${s.effects}.trace`;
          lines.push(`trace (process pid +ms store-call run)${existsSync(f) ? '' : ' (absent)'}:`);
          for (const l of linesOf(f)) { const p = l.split(' '); lines.push(`  ${proc(p[0]!)} ${p[0]} +${Number(p[1]) - T0} ${p.slice(2).join(' ')}`); }
        } catch (de) { lines.push(`trace dump failed: ${(de as Error).stack ?? String(de)}`); }
        return lines.join('\n');
      };
      // Every store call, the pool's state and the event loop's delay of each process (`.stall`, DF_TRACE=1), around the first gap of 2 s or
      // more between that process's store writes: 1 s before it to 1 s after it (identical pool lines once; at most ~300 lines).
      const stallDump = (): string => {
        const f = `${s.effects}.stall`;
        if (!existsSync(f)) return '.stall (absent)';
        const T0 = t0();
        const all = linesOf(f).map((l) => { const p = l.split(' '); return { pid: p[0]!, ms: Number(p[1]), kind: p[2]!, rest: p.slice(3).join(' ') }; });
        const out: string[] = [];
        for (const [name, pid] of [['a', a.pid], ['b', b.pid]] as const) {
          const mine = all.filter((x) => x.pid === String(pid));
          const writes = mine.filter((x) => x.kind === 'start' && x.rest.startsWith('W '));
          out.push(`process ${name} (pid ${pid}): ${mine.length} lines, ${writes.length} store writes`);
          for (const n of mine.filter((x) => x.kind === 'note')) out.push(`  note +${n.ms - T0}: ${n.rest}`);
          const gaps: Array<[number, number]> = [];
          for (let i = 1; i < writes.length; i++) if (writes[i]!.ms - writes[i - 1]!.ms >= 2000) gaps.push([writes[i - 1]!.ms, writes[i]!.ms]);
          out.push(`  gaps >= 2 s between store writes (+ms from, to): ${gaps.length ? gaps.map(([x, y]) => `+${x - T0}..+${y - T0}`).join(', ') : 'none'}`);
          if (!gaps.length) continue;
          const [from, to] = gaps[0]!;
          const lastPool = new Map<string, string>();
          let same = 0;
          const win: string[] = [];
          for (const x of mine.filter((y) => y.ms >= from - 1000 && y.ms <= to + 1000 && y.kind !== 'note')) {
            if (x.kind === 'pool') { const idx = x.rest.split(' ')[0]!; if (lastPool.get(idx) === x.rest) { same++; continue; } lastPool.set(idx, x.rest); }
            win.push(`  +${x.ms - T0} ${x.kind} ${x.rest}`);
          }
          out.push(`  window +${from - 1000 - T0}..+${to + 1000 - T0} (first gap; ${same} identical pool lines omitted):`);
          out.push(...(win.length > 300 ? [...win.slice(0, 150), `  ... ${win.length - 300} lines omitted ...`, ...win.slice(-150)] : win));
        }
        return out.join('\n');
      };
      try {
        await post(a, '/chat', { runId: 'k9', threadId: 'TK9', text: 'twin tides' }).catch(() => undefined);
        await withStderr(waitFor(() => linesOf(`${s.effects}.killed`).length > 0, 60_000, 'the kill mid-answer'));
        await withStderr(waitFor(async () => (await done(b, `cont:k9:${gid('k9', 'call-1', 0)}`)) && (await done(b, `cont:k9:${gid('k9', 'call-2', 1)}`)), 120_000, 'both continuations, elsewhere'));
        const w = windows(s, 'k9');
        expect(w.every((x) => x.start > 0 && x.end >= x.lastStart), JSON.stringify(w)).toBe(true);
        // The killed one was asked twice (the kill, then elsewhere); the other once, and only after the first's answer.
        expect(w[0]!.lastStart, `the killed continuation was answered again elsewhere: ${JSON.stringify(w)}`).toBeGreaterThan(w[0]!.start);
        expect(w[1]!.start, `the second continuation started while the first still held the turn: ${JSON.stringify(w)}`).toBeGreaterThanOrEqual(w[0]!.end);
        expect(w[1]!.lastStart).toBe(w[1]!.start);
        expect(effectCount(s), 'side effects').toBe(2);
        const msgs = await thread(b, 'TK9');
        expect(results(msgs).length, 'result messages').toBe(2);
        expect(roles(msgs).endsWith('R a R a'), roles(msgs)).toBe(true);
      } catch (e) {
        throw new Error(`${(e as Error).message}\n--- c9 crash-mid-turn diagnostics ---\n${diag()}\n--- store state ---\n${await storeDump()}\n--- tool bodies, task rows, trace ---\n${await bodyDump().catch((de) => `body dump failed: ${(de as Error).stack ?? String(de)}`)}\n--- store calls, pool state, event-loop delay around the first write gap ---\n${(() => { try { return stallDump(); } catch (de) { return `stall dump failed: ${(de as Error).stack ?? String(de)}`; } })()}`, { cause: e });
      }
    }, leg.memory ? NOT_SHARED : false, T);

    legIt(leg, 'the B3 gate (real processes): a continuation\'s turn on a thread that is not `live` ends the task — its wake refused at once, no continuation born, no turn written; the task\'s next execution is refused on the same thread and parked, and nothing wakes the agent later', async () => {
      const o = (await leg.fresh()).options as unknown as Opts;
      const s = appStore(o);
      const gate = `${s.effects}.gate`;
      // Two processes, as an app runs: an ending that was not done is released and done again by a sweep.
      const a = await node(s, o, { DF_TASK_GATE: gate, DF_SWEEP_MS: '200' });
      const b = await node(s, o, { DF_TASK_GATE: gate, DF_SWEEP_MS: '200' });
      const err = () => `${a.stderr()}\n${b.stderr()}`;
      const refusals = () => err().split('\n').filter((l) => /thread 'TG9' is being deleted/.test(l)).length;
      await chat(a, { runId: 'g9', threadId: 'TG9', text: 'research tides' });
      await waitFor(() => linesOf(`${s.effects}.started`).length === 1, 60_000, 'the body to start');
      const here = toJournal(await openOn(o));
      const sc = await scopeOf(here, 'test');
      const org = sc.at.orgId ?? '';
      await setThreadState(sc.store, org, 'TG9', 'deleting');
      writeFileSync(gate, '');
      const cont = `cont:g9:${gid('g9')}`;
      // The wake: refused by the turn (ThreadNotLiveError), at once — the ending is released, not left waiting.
      await waitFor(() => /the ending of 'task:g9:[^']*' was not done[^\n]*ThreadNotLiveError/.test(err()), 60_000, `the wake refused on a thread being deleted: ${err().slice(-2000)}`);
      // The next execution of the task (a sweep) is refused by the admission on the same thread: the task is parked
      // for a person, not executed again and not woken again.
      await waitFor(() => /run 'task:g9:[^']*' could not be continued here: [^\n]*being deleted[^\n]*parked/.test(err()), 60_000, `the task ended: ${err().slice(-2000)}`);
      const seen = refusals();
      expect(contCalls(s), 'the agent was woken on a thread that is not live').toEqual([]);
      expect(await rowOf(sc.store, 'runs', { org_id: org, run_id: cont }, { run_id: 'text' }), 'a continuation was born').toBeUndefined();
      expect(await rowOf(sc.store, 'threads', { org_id: org, thread_id: 'TG9' }, TURN)).toMatchObject({ turn_run_id: null, turn_at: null });
      // Ended: the thread live again changes nothing — no sweep takes the task up, the agent is not woken.
      await setThreadState(sc.store, org, 'TG9', 'live');
      await sleep(2_000); // ten sweeps
      expect(refusals(), 'the task was tried again').toBe(seen);
      expect(contCalls(s), 'the agent was woken after the task ended').toEqual([]);
      expect(effectCount(s), 'side effects').toBe(1);
      expect(linesOf(`${s.effects}.started`).length, 'the body ran again').toBe(1);
      expect(await rowOf(sc.store, 'runs', { org_id: org, run_id: cont }, { run_id: 'text' })).toBeUndefined();
    }, leg.memory ? NOT_SHARED : false, T);
  }
});
