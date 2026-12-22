// K-12 K12-38 (O1 of the fifth verification): EVERY QUESTION THAT NAMES A TWIN HAS ONE SHAPE.
//
// The ruling: one constructor builds every suspended question that can name twins, and writes ONE normalized shape. `twinCalls`
// is the complete seen list; every entry has the same fields, `key` included on every path that knows it. This file drives EVERY
// path that writes such a question and records every question the engine writes for call B, as the store's `askPerson` takes it. For each question:
//   - `twinCalls` is a non-empty list;
//   - every entry has the core fields `runId`, `toolCallId`, `key`, `match`, `state` (non-empty), and no field outside the core
//     and the semantic decorations (`priorCanonical`, `priorHash`, `amountsDiffer`);
//   - `key` is the store key of the twin's own call record (every twin here is a real call, so every path can know it);
//   - one twin named by several questions of a cell is named with the same `runId`/`toolCallId`/`key`/`match` each time;
//   - if the question still carries `twin`/`twinCall` (derived for older readers, or removed — the implementer's choice),
//     they agree with an entry of the list.
//
// The paths (durable-tool.ts at 0b727505; line numbers for orientation only):
//   confirm            the confirm question decorated with the repeat (:2342) — identical twin in flight, completed; xid twin
//   semantic           the semantic gate's own question (:2581)
//   arbiter            the semantic gate's arbiter (gray) question (:2648), then its re-ask (askedAgain, :2104)
//   askedAgain         a twin that appeared since: the re-ask of a confirm question (:2104)
//   read-time          the duplicate question over a COMPLETED identical twin, outside a chain (:2484; a chain never reaches it)
//   claim, fresh       K12-37: the claim's duplicate question outside a chain (:3264, `chainFields` → `{ twinCalls: [named] }`)
//   xid, fresh         K12-37: the cross-channel claim's duplicate question outside a chain (:3324)
//   claim, chain       the claim's duplicate question for a call already in a re-ask chain (:3264 via `chainFields`, K12-35): E
//                      (B's exact arguments, never shown) takes the marker between B's re-read and B's claim — injected at B's
//                      first write to its duplicate marker, E a real process that dies in its body
//   xid, chain         the same at the cross-channel claim (:3324): X2 (B's identity, another channel) takes the id between B's
//                      re-read and B's claim; the id B's chain listed aged past the policy's `ttlMs` window, so X2 can take it
//
// Twins are real processes (fixtures/k12-order-worker.ts; dead ones by SIGKILL in their body). B runs in this process on the same
// store, so its writes can be recorded. SQLite always; Postgres with GNL_PG_URL; MySQL with GNL_MYSQL_URL.
import { describe, it, expect, afterAll } from 'vitest';
import { z } from 'zod';
import { stepCountIs } from 'ai';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runDurable, resumeRun, user, gnlTool, storeLiveness, livenessFor } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { callRecordOnStore } from './store-side-rows.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { KINDS, skipKind, orderWorld, oturn, ranOf, qidOf, briefR, untilFileO, runOrderCleanups, type OWorld } from './semantic-in-doubt/order-harness.js';

afterAll(runOrderCleanups, 120_000);
const T = { timeout: 600_000 };
const THREAD = 'th-k1238s';
const USER = 'u-k1238s';
const base = { threadId: THREAD, resourceId: USER };
const other = { threadId: 'th-k1238s-other', channel: 'batch' };
const MAX_APPROVALS = 5;
/** The `ttlMs` window of the `xid, chain` cell: long enough for B's first question, short enough to wait out. */
const WINDOW_MS = 3_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const CORE = ['runId', 'toolCallId', 'key', 'match', 'state'] as const;
const DECORATIONS = ['priorCanonical', 'priorHash', 'amountsDiffer'];
const MATCHES = ['identical-arguments', 'same-business-identity'];
const STATES = ['in-flight', 'completed'];

const embed = async (texts: string[]): Promise<number[][]> => texts.map(() => new Array(32).fill(0).map((_, i) => (i === 0 ? 1 : 0)));
type Policy = 'suspend-nosem' | 'semantic' | 'arbiter';
const JUDGE = {
  complete: async () => 'SAME', judgeModelId: 'jm',
  qualification: { v: 1 as const, fixtureSetId: 'fx', judgeModelId: 'jm', judgePromptVersion: '1', paraphraseRecall: 0.9, nearMissFp: 0.02, paraphrasePairs: 20, nearMissAnswered: 20, passedAt: Date.now() },
};
const limitsOf = (p: Policy, ttlMs?: number) => {
  const ttl = ttlMs !== undefined ? { ttlMs } : {};
  return p === 'suspend-nosem' ? { sideEffectDuplicates: { action: 'suspend', scope: 'thread', ...ttl } }
    : { sideEffectDuplicates: { action: 'suspend', scope: 'thread', ...ttl, semantic: { embed, embedModelId: 'fake-embed', rules: true, ...(p === 'arbiter' ? { judge: JUDGE } : {}) } } };
};
const workerPolicy = (p: Policy) => (p === 'suspend-nosem' ? { policy: 'suspend-nosem' } : {});

/** A twin approved at every question it is shown, until it completes / dies in its body. */
async function twinTurns(w: OWorld, runId: string, ref: string, body: 'ok' | 'die-after-effect', o: Record<string, unknown>) {
  let r: any = await oturn(w, { ...base, ...o, runId, ref, body });
  for (let i = 0; i < 6 && qidOf(r); i++) r = await oturn(w, { ...base, ...o, runId, ref, body, start: false, approvals: { [qidOf(r)!]: true } });
  if (body === 'ok') expect(ranOf(r), `setup: ${runId} completed: ${briefR(r)}`).toBe(true);
  else expect(r.signal, `setup: ${runId} died in its body: ${briefR(r)}`).toBe('SIGKILL');
}
const completedTwin = (w: OWorld, runId: string, ref: string, o: Record<string, unknown> = {}) => twinTurns(w, runId, ref, 'ok', o);
const killedTwin = (w: OWorld, runId: string, ref: string, o: Record<string, unknown> = {}) => twinTurns(w, runId, ref, 'die-after-effect', o);

/** Every suspended question written for run `runId`'s tool calls, in write order (the sentinel the store's `askPerson` takes, copied). */
async function recordQuestions(journal: any, runId: string): Promise<any[]> {
  const out: any[] = [];
  const { store } = await scopeOf(journal, 'recordQuestions');
  const ops = store.toolCalls as unknown as Record<string, (...a: any[]) => Promise<any>>;
  const real = ops.askPerson!.bind(ops);
  ops.askPerson = async (input: any) => {
    const r = await real(input);
    const sus = input?.sentinel?.__gnl_suspend;
    if (input?.runId === runId && sus && r?.outcome === 'asked') out.push(JSON.parse(JSON.stringify(sus)));
    return r;
  };
  return out;
}

/**
 * Runs `inject` once, right before the first `takeClaim` this journal's store makes for run B whose input names `prefix` (the
 * claim carries the call's planned side records, with the keys of its markers) while `armed()` holds: another call takes the slot between B's re-read and
 * B's claim, deterministically.
 */
async function injectBeforeFirstClaim(journal: any, prefix: string, armed: () => boolean, inject: () => Promise<void>): Promise<{ fired: () => boolean }> {
  let fired = false;
  const { store } = await scopeOf(journal, 'injectBeforeFirstClaim');
  const ops = store.toolCalls as unknown as Record<string, (...a: any[]) => Promise<any>>;
  const real = ops.takeClaim!.bind(ops);
  ops.takeClaim = async (input: any) => {
    if (!fired && armed() && input?.runId === 'B' && JSON.stringify(input).includes(prefix)) { fired = true; await inject(); }
    return real(input);
  };
  return { fired: () => fired };
}

interface Cell {
  name: string; path: string;
  policy: Policy; confirm?: boolean; channel?: string; ttlMs?: number; ref?: string;
  setup?(w: OWorld): Promise<void>;
  /** In-process twin (the arbiter cell): started before B, held in its body; `release` lets it finish. */
  held?: { runId: string; ref: string };
  /** Before the approval of question number `at` (0 = b1). */
  between?: { at: number; run(w: OWorld): Promise<void> };
  inject?: { prefix: string; run(w: OWorld): Promise<void> };
  /** The path under test was taken: a predicate over the questions written. */
  hit(qs: any[]): boolean;
}

// What B's claim carries (its planned side records) for the two markers an injected twin takes.
const dupPrefix = `"dupKey":"xthr:${THREAD}:dup-pay-`;
const xidPrefix = `"xid":{"resourceId":"${USER}","toolName":"pay"`;

const CELLS: Cell[] = [
  { name: 'confirm, identical twin in flight (dead in its body)', path: 'confirm', policy: 'suspend-nosem', confirm: true, channel: 'chat',
    setup: (w) => killedTwin(w, 'A', 'order 42', { confirm: true, channel: 'chat', policy: 'suspend-nosem' }),
    hit: (qs) => qs.some((q) => q.kind === 'confirm' || q.needs === 'confirm') },
  { name: 'confirm, identical twin completed', path: 'confirm', policy: 'suspend-nosem', confirm: true, channel: 'chat',
    setup: (w) => completedTwin(w, 'A', 'order 42', { confirm: true, channel: 'chat', policy: 'suspend-nosem' }),
    hit: (qs) => qs.length > 0 },
  { name: 'confirm, cross-channel identity twin completed', path: 'confirm (xid)', policy: 'suspend-nosem', confirm: true, channel: 'chat',
    setup: (w) => completedTwin(w, 'X', 'ORDER 42', { confirm: true, ...other, policy: 'suspend-nosem' }),
    hit: (qs) => qs.some((q) => (q.twinCalls ?? []).some((c: any) => c.runId === 'X')) },
  { name: 'semantic gate, paraphrase twin completed', path: 'semantic', policy: 'semantic',
    setup: (w) => completedTwin(w, 'C', 'Order 0042'),
    hit: (qs) => qs.some((q) => q.kind === 'semantic') },
  { name: 'arbiter (gray candidate, judge SAME), twin alive in its body in this process; re-asked while it runs', path: 'arbiter + askedAgain', policy: 'arbiter',
    held: { runId: 'A', ref: 'coupon code invalid' }, ref: 'discount code not working',
    hit: (qs) => qs.filter((q) => q.kind === 'semantic').length >= 2 },
  // A paraphrase twin C appears since: A ('Order 0042', other words than B) is the twin B's question names, and C ('order 0042')
  // is approved over A — that writes the "different work" record for the pair (A, C) only, so B is still asked about C (B1).
  { name: 'askedAgain: confirm question over a dead paraphrase twin; another paraphrase twin completes before the approval', path: 'askedAgain', policy: 'semantic', confirm: true,
    setup: (w) => killedTwin(w, 'A', 'Order 0042', { confirm: true }),
    between: { at: 0, run: (w) => completedTwin(w, 'C', 'order 0042', { confirm: true }) },
    hit: (qs) => new Set(qs.map((q) => q.toolCallId)).size >= 2 },
  // The K12-35 chain: X (B's identity, another channel) completed, then A (B's exact arguments) dead. B's question names A (the
  // marker is read first); the approval finds X, which no question named: asked again with the list [A, X].
  { name: 'askedAgain: confirm question over a dead identical twin; a cross-channel twin completed is found on approval', path: 'askedAgain (xid)', policy: 'suspend-nosem', confirm: true, channel: 'chat',
    setup: async (w) => { await completedTwin(w, 'X', 'ORDER 42', { confirm: true, ...other, policy: 'suspend-nosem' }); await killedTwin(w, 'A', 'order 42', { confirm: true, channel: 'chat', policy: 'suspend-nosem' }); },
    hit: (qs) => new Set(qs.map((q) => q.toolCallId)).size >= 2 },
  { name: 'read-time duplicate question over a completed identical twin (no confirm)', path: 'read-time', policy: 'suspend-nosem', channel: 'chat',
    setup: (w) => completedTwin(w, 'A', 'order 42', { channel: 'chat', policy: 'suspend-nosem' }),
    hit: (qs) => qs.some((q) => q.kind === 'duplicate') },
  { name: 'claim, fresh (K12-37): identical twin dead in its body (no confirm)', path: 'claim, fresh', policy: 'suspend-nosem', channel: 'chat',
    setup: (w) => killedTwin(w, 'A', 'order 42', { channel: 'chat', policy: 'suspend-nosem' }),
    hit: (qs) => qs.some((q) => q.kind === 'duplicate') },
  { name: 'xid, fresh (K12-37): cross-channel twin dead in its body (no confirm)', path: 'xid, fresh', policy: 'suspend-nosem', channel: 'chat',
    setup: (w) => killedTwin(w, 'X', 'ORDER 42', { ...other, policy: 'suspend-nosem' }),
    hit: (qs) => qs.some((q) => q.kind === 'duplicate') },
  { name: 'claim, chain: B (confirm) asked over a completed paraphrase; E takes the marker between B\'s re-read and B\'s claim', path: 'claim, chain', policy: 'semantic', confirm: true,
    setup: (w) => completedTwin(w, 'C', 'order 0042'),
    inject: { prefix: dupPrefix, run: (w) => killedTwin(w, 'E', 'order 42') },
    hit: (qs) => qs.some((q, i) => i > 0 && q.kind === 'duplicate' && q.toolCallId !== qs[0].toolCallId) },
  { name: 'xid, chain: B (confirm) asked over a completed paraphrase whose id aged past the window; X2 takes the id between B\'s re-read and B\'s claim', path: 'xid, chain', policy: 'semantic', confirm: true, ttlMs: WINDOW_MS,
    setup: (w) => completedTwin(w, 'C', 'order 0042', { dupTtlMs: WINDOW_MS }),
    between: { at: 0, run: () => sleep(WINDOW_MS + 1_500) },
    inject: { prefix: xidPrefix, run: (w) => killedTwin(w, 'X2', 'ORDER 42', { ...other, dupTtlMs: WINDOW_MS }) },
    hit: (qs) => qs.some((q, i) => i > 0 && q.kind === 'duplicate' && q.toolCallId !== qs[0].toolCallId) },
];

/** The shape violations of one stored question; `store` reads a key. */
async function violationsOf(q: any, read: (runId: string, toolCallId: string) => Promise<any>): Promise<string[]> {
  const out: string[] = [];
  const list = q.twinCalls;
  if (!Array.isArray(list) || list.length === 0) return [`${q.toolCallId} (kind ${q.kind}): no non-empty twinCalls`];
  for (const [i, c] of list.entries()) {
    const at = `${q.toolCallId} (kind ${q.kind}) twinCalls[${i}]`;
    const fields = Object.keys(c);
    for (const f of CORE) if (typeof c[f] !== 'string' || c[f] === '') out.push(`${at}: core field '${f}' missing or empty (fields: ${fields.join(',')})`);
    for (const f of fields) if (!(CORE as readonly string[]).includes(f) && !DECORATIONS.includes(f)) out.push(`${at}: unexpected field '${f}'`);
    if (c.match !== undefined && !MATCHES.includes(c.match)) out.push(`${at}: match '${c.match}'`);
    if (c.state !== undefined && !STATES.includes(c.state)) out.push(`${at}: state '${c.state}'`);
    if (typeof c.key === 'string' && c.key) {
      const rec = typeof c.runId === 'string' && c.runId ? await read(c.runId, c.toolCallId) : undefined;
      if (!rec) out.push(`${at}: key '${c.key}' names no call record in the store (run ${c.runId}, call ${c.toolCallId})`);
      else if (typeof c.runId === 'string' && !c.key.startsWith(`${c.runId}:tool:`)) out.push(`${at}: key '${c.key}' is not a call record of run ${c.runId}`);
    }
  }
  // Derived single-twin fields, if the shape still carries them, agree with the list.
  if (q.twinCall !== undefined) {
    const same = list.find((c: any) => c.toolCallId === q.twinCall.toolCallId && (c.runId ?? '') === (q.twinCall.runId ?? ''));
    if (!same) out.push(`${q.toolCallId}: twinCall ${q.twinCall.runId}/${q.twinCall.toolCallId} is not in twinCalls`);
    else {
      for (const f of Object.keys(q.twinCall)) if (JSON.stringify(q.twinCall[f]) !== JSON.stringify(same[f])) out.push(`${q.toolCallId}: twinCall.${f} differs from its twinCalls entry`);
      if (q.twin !== undefined && q.twin !== same.state) out.push(`${q.toolCallId}: twin '${q.twin}' differs from its entry's state '${same.state}'`);
    }
  } else if (q.twin !== undefined && q.twin !== 'none' && !list.some((c: any) => c.state === q.twin)) out.push(`${q.toolCallId}: twin '${q.twin}' matches no entry's state`);
  return out;
}

const showQ = (q: any) => `${q.toolCallId} kind=${q.kind ?? '-'} twin=${q.twin ?? '-'} twinCall=${q.twinCall ? JSON.stringify(q.twinCall) : '-'} twinCalls=${JSON.stringify(q.twinCalls ?? null)}`;

for (const kind of KINDS) {
  describe.skipIf(skipKind(kind))(`K12-38: every question that names a twin has one shape (${kind})`, () => {
    for (const cell of CELLS) {
      it(`K12-38 shape, ${cell.path}: ${cell.name}`, T, async () => {
        const w = await orderWorld(kind);
        await cell.setup?.(w);
        const s: any = w.kind === 'sqlite' ? new SqliteStorage(w.db) : w.kind === 'pg' ? new PostgresStorage({ connectionString: w.db }) : new MysqlStorage({ connectionString: w.db });
        s.pool?.on?.('error', () => {});
        let release: () => void = () => {};
        try {
          const journal = s.runs;
          if (!livenessFor(journal)) await storeLiveness(journal, { own: () => s.processLiveness?.() });
          let approving = false;
          const injected = cell.inject ? await injectBeforeFirstClaim(journal, cell.inject.prefix, () => approving, () => cell.inject!.run(w)) : undefined;
          const written = await recordQuestions(journal, 'B');
          const ran: string[] = [];
          let entered!: () => void; const inBody = new Promise<void>((r) => { entered = r; });
          const released = new Promise<void>((r) => { release = r; });
          const pay = gnlTool({
            description: 'Charges an order.', inputSchema: z.object({ ref: z.string(), amount: z.number() }),
            execute: async ({ ref }: any) => { ran.push(ref); if (cell.held && ref === cell.held.ref) { entered(); await released; } return { paid: true }; },
          } as any, { sideEffect: true, semanticIdentity: cell.policy === 'arbiter' ? { keys: ['ref'], describe: () => 'pay' } : { keys: ['ref'], amountFields: ['amount'] }, ...(cell.confirm ? { confirm: true } : {}) } as any);
          const modelFor = (runId: string, ref: string) => createMockModel(async ({ prompt }: any) => countToolResults(prompt) === 0 ? toolCallResult('pay', `call-${runId}`, { ref, amount: 50 }) : finalTextResult('paid'));
          const common = (runId: string, ref: string) => ({ journal, model: modelFor(runId, ref), tools: { pay }, limits: limitsOf(cell.policy, cell.ttlMs), stopWhen: stepCountIs(6), ...(cell.channel ? { channel: cell.channel } : {}) });
          let heldDone: Promise<unknown> | undefined;
          if (cell.held) {
            heldDone = runDurable({ ...common(cell.held.runId, cell.held.ref), runId: cell.held.runId, prompt: 'pay', ...base } as any);
            await inBody;
          }
          const bRef = cell.ref ?? 'order 42';
          const turn = async (approvals?: Record<string, boolean>) => {
            try {
              return approvals ? await resumeRun('B', { ...common('B', bRef), caller: user(USER), approvals } as any)
                : await runDurable({ ...common('B', bRef), runId: 'B', prompt: 'pay', ...base, ...(cell.confirm ? { caller: user(USER) } : {}) } as any);
            } catch (e: any) { return { error: `${e?.name}: ${String(e?.message).slice(0, 300)}` }; }
          };
          let r: any = await turn();
          const trail: string[] = [`B -> ${JSON.stringify(r?.interrupts?.map((i: any) => [i.toolCallId, String(i.reason).slice(0, 100)]) ?? r)}`];
          for (let i = 0; i < MAX_APPROVALS && r?.interrupts?.length; i++) {
            if (cell.between?.at === i) await cell.between.run(w);
            approving = true;
            r = await turn({ [r.interrupts[0].toolCallId]: true });
            approving = false;
            trail.push(`approve -> ${r?.text === 'paid' ? 'ran' : JSON.stringify(r?.interrupts?.map((x: any) => [x.toolCallId, String(x.reason).slice(0, 100)]) ?? r)}${injected ? ` injected=${injected.fired()}` : ''}`);
            if (cell.held && i === 0) { release(); await heldDone; trail.push(`${cell.held.runId} released`); }
          }
          const log = `${trail.join('\n')}\nwritten:\n${written.map(showQ).join('\n')}`;
          console.log(`[K12-38 shape ${kind}] ${cell.path}: ${cell.name}\n${log}`);
          if (injected) expect(injected.fired(), `setup: the injection ran:\n${log}`).toBe(true);
          expect(written.length, `setup: B was asked at least once:\n${log}`).toBeGreaterThan(0);
          expect(cell.hit(written), `setup: the path under test (${cell.path}) wrote its question:\n${log}`).toBe(true);
          const problems: string[] = [];
          for (const q of written) problems.push(...(await violationsOf(q, (runId, toolCallId) => callRecordOnStore(journal, runId, toolCallId))));
          // One twin, named by several questions of this cell: named the same way each time (O1).
          const byTwin = new Map<string, string>();
          for (const q of written) for (const c of q.twinCalls ?? []) {
            const id = `${c.runId ?? ''}/${c.toolCallId}`;
            const sig = JSON.stringify({ runId: c.runId, toolCallId: c.toolCallId, key: c.key, match: c.match });
            const was = byTwin.get(id);
            if (was !== undefined && was !== sig) problems.push(`twin ${id} named two ways: ${was} vs ${sig} (in ${q.toolCallId})`);
            byTwin.set(id, was ?? sig);
          }
          expect(problems, `K12-38/O1: every question that names a twin has one shape:\n${log}`).toEqual([]);
        } finally { release(); try { await s.close?.(); } catch { /* best effort */ } }
      });
    }
  });
}
