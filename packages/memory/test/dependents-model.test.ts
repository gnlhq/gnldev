// What a thread, a run and a person own — and every path that deletes or moves them takes exactly that.
//
// Before C+ step C the list of "what goes with a thread" was kept in eight places, and they had drifted
// (measured on 35b70348, the same world on InMemory, Sqlite and real Postgres —
// raporlar/…/ekler/cplus-c/h5-before-analysis.txt):
//  - deleting a thread (MemoryStore.deleteThread, AgentMemory.deleteThread, Studio DELETE /threads/:id)
//    removed its memory-store rows and nothing else: its 6 runs and their 46 journal keys (prompts,
//    tool arguments, the approval waiting on it), its observer summaries (`om:`), its idempotency
//    window (`xthr:`), its owner record and its observation vector all stayed;
//  - purgeThread removed exactly the journal half and nothing else: the messages stayed;
//  - only eraseSubject reached all of it, through a third list of its own;
//  - adoptIntoOrg: on InMemory the adopted threads kept their old id inside the record, so the
//    organization listed none of them and read none of their messages; on Sqlite it moved a platform
//    meta key (`__eeuser__:…`) into the organization; the three stores reported different skipped keys.
//
// The promises held here, on every store:
//  P1 deleting a thread takes its runs and everything the thread owns — and nothing else;
//  P2 every door that deletes a thread leaves the same store;
//  P3 an erasure is the person's threads' deletion plus their own records — nothing of anyone else;
//  P4 organizations: a root delete never touches an organization's data, nor the reverse;
//  P5 a thread with a run in flight is refused, untouched, until the run is canceled or the caller says so;
//  P6 a deletion killed half-way leaves the thread gated by its owner and finishes when run again;
//  P7 exactly-once: a cross-run claim a deleted run made still answers every run that remains;
//  P8 adoptIntoOrg moves the same things on every store;
//  P9 for the same world, each path leaves the same store on InMemory, Sqlite and real Postgres.
import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, it, expect, afterEach } from 'vitest';
import {
  eraseSubject, purgeThread, purgeRun, toJournal, withOrg, user, admitThreadRun, cancelAgentRun, threadOwnerKey,
  ThreadRunsInFlightError, mintCallId, createGnl, gnlTool,
} from '@gnldev/durable';
import { z } from 'zod';
import { KINDS, makeBackend, closeBackends, bothWorlds, world, dump, portable, scopeOf, effects, type Backend } from './dependents-world.js';
import { registerOrganizationOnStore } from '@gnldev/durable';
import { dumpStoreTables, threadOnStore, frozenOnStore, usageAndDailyStatsOnStore, crossRunClaimsOnStore, failPurgeRunAt, countPurgeRunCalls } from './store-rows.js';

// Each test's stores are closed when it ends: a Postgres store holds a pool and its own liveness session
// (one per database), and a file of 27 open databases measured 98 of the server's 100 connections.
afterEach(closeBackends);

/** The runs that live on thread t-a in the world: four turns, the fork, the rollover, and r-a1's sub-agent. */
const THREAD_RUNS = ['r-a1', 'r-a1f', 'r-a1n', 'r-a2', 'r-a4', `agent:r-a1:${mintCallId('c-agent_w', 'r-a1', 0, 0)}`];
/** ayse's runs on no thread. */
const PERSON_RUNS = ['r-a3', `agent:r-a3:${mintCallId('c-agent_w', 'r-a3', 0, 0)}`];

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The row of a store table, from the dump's `row <table> org_id=<org> …` lines: scope `p` is '' (the root) or 'org:<org>:'. */
const rowOf = (p: string, tables: string, rest: string) => new RegExp(`^row gnl_(${tables}) org_id=${esc(p ? p.slice(4, -1) : '')} ${rest}`);
/** Everything in a dump that belongs to one of these runs, in scope `p` ('' or 'org:acme:'). */
const ofRuns = (runs: string[], p: string) => (x: string) => runs.some((r) => {
  const id = esc(`${p}${r}`);
  return new RegExp(`^run ${id} `).test(x) || rowOf(p, '[a-z_]+', `(.* )?((run_id|owner_id)=${esc(r)})( |$)`).test(x);
});
/** Everything thread t-a owns in scope `p`: its runs, its owner record, its memory-store rows, its idempotency window, its observation vector. */
const threadFootprint = (p: string) => {
  const runs = ofRuns(THREAD_RUNS, p);
  const t = esc(`${p}t-a`);
  const own = new RegExp(`^((thread|messages|observations) ${t}$|wm ${esc(p)}thread:t-a$|vec ${esc(p)}om:t-a:)`);
  const rows = [rowOf(p, 'messages|message_batches|observations|threads', 'thread_id=t-a( |$)'), rowOf(p, 'working_memory', 'scope_kind=thread scope_id=t-a( |$)'),
    rowOf(p, 'vectors', 'vector_id=om:t-a:'), rowOf(p, 'steps', 'owner_kind=thread owner_id=t-a( |$)'), rowOf(p, 'call_claims', 'kind=idem scope_kind=thread scope_id=t-a( |$)')];
  const view = p ? new RegExp(`^view ${p.slice(4, -1)} (lists thread|reads messages) t-a$`) : /^$/;
  return (x: string) => runs(x) || own.test(x) || rows.some((r) => r.test(x)) || view.test(x);
};
/** What is ayse's own beside her threads: her thread-less runs, her person-keyed records, working memory, document and job. */
const personFootprint = (p: string) => {
  const runs = ofRuns(PERSON_RUNS, p);
  const org = p ? p.slice(4, -1) : '';
  const own = new RegExp(`^(lesson ${esc(p)}ayse:L1$|wm ${esc(p)}resource:ayse$|vec ${esc(p)}doc-a |work jobs ~o~${org}:ayse:)`);
  const rows = [rowOf(p, 'person_records', 'subject_id=ayse '), rowOf(p, 'working_memory', 'scope_kind=(resource|subject) scope_id=ayse( |$)'), rowOf(p, 'vectors', 'vector_id=doc-a( |$)'), new RegExp(`^row gnl_[a-z_]+ .*record_id=~o~${org}:ayse:`)];
  return (x: string) => runs(x) || own.test(x) || rows.some((r) => r.test(x));
};
// The fence a deletion leaves for each run it takes is the store's `erased` tombstone (durable's erasure-fence.ts), written
// in the deletion's transaction: the dump of the journal and the store's data rows gains nothing from a deletion.

async function after(b: Backend, f: () => Promise<unknown>): Promise<{ before: string[]; after: string[]; removed: string[]; added: string[] }> {
  const before = await dump(b);
  await f();
  const a = await dump(b);
  return { before, after: a, removed: before.filter((x) => !a.includes(x)), added: a.filter((x) => !before.includes(x)) };
}


/** A promise settled from outside. */
function deferred() { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; }
/** An agent `live` whose TOOL waits at `gate` (and says `entered` when it is inside it): a run that is really in flight, a tool claimed `running`. */
function liveScope(storage: Backend['storage'], gate: ReturnType<typeof deferred>, entered: ReturnType<typeof deferred>) {
  const usage = { inputTokens: { total: 1, text: 1 }, outputTokens: { total: 1, text: 1, reasoning: undefined }, totalTokens: 2 };
  const model: any = {
    specificationVersion: 'v4', provider: 'mock', modelId: 'live', supportedUrls: {},
    // The thread's history holds tool answers of earlier turns: only those after this turn's user message count.
    doGenerate: async ({ prompt }: any) => ((() => { const ms: any[] = prompt ?? []; let lu = -1; ms.forEach((m, i) => { if (m.role === 'user') lu = i; }); return ms.slice(lu + 1).some((m) => m.role === 'tool'); })()
      ? { content: [{ type: 'text', text: 'late' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }
      : { content: [{ type: 'tool-call', toolCallId: 'c-slow', toolName: 'slow', input: '{}' }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] }),
  };
  const slow = gnlTool({ description: 'slow', inputSchema: z.object({}), execute: async () => { entered.resolve(); await gate.promise; return { done: true }; } } as any, { sideEffect: true });
  const { memory } = scopeOf(storage);
  return { gnl: createGnl({ storage, memory, agents: { live: { model, tools: { slow } } } } as never) };
}

for (const kind of KINDS) {
  describe(`dependents — ${kind}`, () => {
    it('P1: deleting a thread takes its runs and everything the thread owns — and nothing else', async () => {
      const b = await makeBackend(kind);
      await bothWorlds(b.storage);
      const d = await after(b, () => scopeOf(b.storage).memory.deleteThread('t-a'));
      expect(d.removed.sort()).toEqual(d.before.filter(threadFootprint('')).sort());
      expect(d.added).toEqual([]);
      // Nothing of t-a is readable any more, by run or by thread.
      const J = toJournal(b.storage.runs);
      for (const r of THREAD_RUNS) expect((await frozenOnStore(b.storage, r)).inp, r).toBeUndefined();
      // (A root listing names every organization's runs too; acme's t-a is another thread.)
      expect((await J.listRunsPaged!({ threadId: 't-a', limit: 50 })).items.filter((r) => !r.runId.startsWith('org:'))).toEqual([]);
    }, 120_000);

    it('P2: every door that deletes a thread leaves the same store', async () => {
      const viaMemory = await makeBackend(kind);
      await bothWorlds(viaMemory.storage);
      await scopeOf(viaMemory.storage).memory.deleteThread('t-a');
      const viaPurge = await makeBackend(kind);
      await bothWorlds(viaPurge.storage);
      await purgeThread(toJournal(viaPurge.storage.runs), 't-a', { memory: viaPurge.storage.memory!, vectors: viaPurge.storage.vectors! });
      expect(await dump(viaPurge)).toEqual(await dump(viaMemory));
      // A journal-only purge (BasicMemory keeps the thread in the journal) takes the same journal half.
      const journalOnly = await makeBackend(kind);
      await bothWorlds(journalOnly.storage);
      await purgeThread(toJournal(journalOnly.storage.runs), 't-a');
      const journalHalf = (d: string[]) => d.filter((x) => /^(run |row gnl_(runs|run_details|steps|run_events|run_waits|questions|tool_calls|run_changes) )/.test(x));
      expect(journalHalf(await dump(journalOnly))).toEqual(journalHalf(await dump(viaMemory)));
    }, 180_000);

    it('P3: an erasure is the person\'s threads\' deletion plus their own records — nothing of anyone else', async () => {
      const b = await makeBackend(kind);
      await bothWorlds(b.storage);
      expect((await dumpStoreTables(b.storage)).filter(([, r]) => r.includes('"org_id":""') && r.includes('ayse') && !r.includes('~o~acme:')).length, 'her id is in rows of the root scope before the erasure').toBeGreaterThan(0);
      const d = await after(b, () => eraseSubject(b.storage, 'ayse'));
      const mine = (x: string) => threadFootprint('')(x) || personFootprint('')(x);
      expect(d.removed.sort()).toEqual(d.before.filter(mine).sort());
      // The erasure's own record (keyed by an HMAC of the person, never her id) is all an erasure adds.
      expect(d.added).toEqual(['row gnl_erasures org_id=']);
      // No table holds her id in the root scope any more (the organization's ayse — her job in the root work log is named ~o~acme:ayse — is another person and stays).
      const rootRows = async () => (await dumpStoreTables(b.storage)).filter(([, r]) => r.includes('"org_id":""') && r.includes('ayse') && !r.includes('~o~acme:'));
      expect(await rootRows(), 'her id is in no row of the root scope').toEqual([]);
    }, 120_000);

    it('P4: a root thread delete never touches an organization, and an organization\'s never the root', async () => {
      const b = await makeBackend(kind);
      await bothWorlds(b.storage);
      const org = await after(b, () => scopeOf(b.storage, 'acme').memory.deleteThread('t-a'));
      expect(org.removed.sort()).toEqual(org.before.filter(threadFootprint('org:acme:')).sort());
      expect(org.added).toEqual([]);
      // The root's t-a, on a world where acme's t-a (the same id, and runs that name it) is still whole.
      const r = await makeBackend(kind);
      await bothWorlds(r.storage);
      const root = await after(r, () => scopeOf(r.storage).memory.deleteThread('t-a'));
      expect(root.removed.filter((x) => x.includes('org:acme') || x.includes('~o~acme'))).toEqual([]);
      // …and erasing acme's ayse leaves the root's ayse whole.
      const c = await makeBackend(kind);
      await bothWorlds(c.storage);
      const e = await after(c, () => eraseSubject(c.storage, 'ayse', { orgId: 'acme' }));
      const acmeAyse = (x: string) => threadFootprint('org:acme:')(x) || personFootprint('org:acme:')(x);
      expect(e.removed.sort()).toEqual(e.before.filter(acmeAyse).sort());
    }, 180_000);

    it('P5: a thread with a run in flight is refused and left whole — until the run is canceled, or the caller allows it', async () => {
      // A run really in flight: its model step is held at a gate, so the store holds it `running` on t-a.
      const gate = deferred();
      const entered = deferred();
      const gate2 = deferred();
      const entered2 = deferred();
      try {
      const startLive = async (b: Backend, runId: string) => {
        const { gnl } = liveScope(b.storage, gate, entered);
        const done = (gnl as any).run('live', { runId, prompt: 'hold', threadId: 't-a', caller: user('ayse') }).catch((e: unknown) => ({ error: String((e as Error)?.stack ?? e) }));
        // The run is inside its tool; or it ended before getting there, and the test says why.
        await Promise.race([entered.promise, done.then((r: unknown) => { throw new Error('the live run ended before its tool: ' + JSON.stringify(r)?.slice(0, 600)); })]);
        return { done };
      };
      const b = await makeBackend(kind);
      await world(b.storage);
      const J = toJournal(b.storage.runs);
      const live = (await startLive(b, 'r-live')).done;
      const before = await dump(b);
      const memory = scopeOf(b.storage).memory;
      const err = await memory.deleteThread('t-a').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ThreadRunsInFlightError);
      expect((err as ThreadRunsInFlightError).runIds).toEqual(['r-live']);
      await expect(purgeThread(J, 't-a')).rejects.toBeInstanceOf(ThreadRunsInFlightError);
      expect(await dump(b)).toEqual(before);
      // A CANCELED run still inside its step (its tool claimed `running`) is in flight too: the step finishes before the cancel takes effect, and
      // would write into the deleted thread.
      await cancelAgentRun(J as any, 'r-live', { reason: 'operator' });
      const err2 = await memory.deleteThread('t-a').catch((e: unknown) => e);
      expect((err2 as ThreadRunsInFlightError).runIds).toEqual(['r-live']);
      // The way out the error names: the step finishes (the run ends canceled), then delete.
      gate.resolve();
      await live;
      await memory.deleteThread('t-a');
      expect((await J.listRunsPaged!({ threadId: 't-a', limit: 50 })).items).toEqual([]);
      // …or say the run is abandoned (its worker is gone): allowInFlight deletes under it.
      const c = await makeBackend(kind);
      await world(c.storage);
      const { gnl: gnl2 } = liveScope(c.storage, gate2, entered2);
      const live2 = (gnl2 as any).run('live', { runId: 'r-live', prompt: 'hold', threadId: 't-a', caller: user('ayse') }).catch(() => undefined);
      await entered2.promise;
      await scopeOf(c.storage).memory.deleteThread('t-a', { allowInFlight: true });
      expect((await toJournal(c.storage.runs).listRunsPaged!({ threadId: 't-a', limit: 50 })).items).toEqual([]);
      gate2.resolve();
      await live2;
      } finally { gate.resolve(); gate2.resolve(); } // never leave a run held at its gate: a closing store would wait for it
    }, 180_000);

    it('P6: a deletion killed half-way keeps the thread gated by its owner, and the next attempt finishes it', async () => {
      const clean = await makeBackend(kind);
      await world(clean.storage);
      await scopeOf(clean.storage).memory.deleteThread('t-a');
      const done = portable(await dump(clean));
      // Every point the deletion can die at: count its store calls once, then kill it at each.
      const calls = await countDeleteCalls(kind);
      const points = kind === 'InMemory' || kind === 'Sqlite' ? [...Array(calls).keys()] : [0, Math.floor(calls / 2), calls - 1];
      for (const k of points) {
        const b = await makeBackend(kind);
        await world(b.storage);
        const undo = killAt(b, k);
        await expect(asEraser(() => scopeOf(b.storage).memory.deleteThread('t-a')), `crash point ${k}`).rejects.toThrow(/killed/);
        undo();
        const J = toJournal(b.storage.runs);
        const left = (await dump(b)).filter(threadFootprint(''));
        if (left.length > 0) {
          // Something of the thread is still there, so its owner record must be too: no one else can open it.
          expect((await threadOnStore(b.storage, 't-a'))?.resourceId, `crash point ${k}: ${left.slice(0, 3).join(', ')}`).toBe('ayse'); // the store's thread row still names its owner
          await expect(admitThreadRun(J, undefined, 't-a', user('mallory')), `crash point ${k}`).rejects.toThrow(/belongs to/);
        }
        await scopeOf(b.storage).memory.deleteThread('t-a');
        expect(portable(await dump(b)), `crash point ${k}`).toEqual(done);
      }
    }, 600_000);

    it('P10: a run purge — whole or killed half-way and retried — leaves org_usage and daily_stats unchanged (B21: no deletion subtracts)', async () => {
      // Owner ruling B21: no deletion subtracts from the organization's usage — the runs count included. The usage row and the
      // daily statistics are the history of what the organization spent, not a census of the rows still held.
      const snapshot = (b: Backend) => usageAndDailyStatsOnStore(b.storage);
      const clean = await makeBackend(kind);
      await world(clean.storage);
      const before = await snapshot(clean);
      expect(before.usage).not.toBe('[]'); // there is a usage row to compare
      await purgeRun(toJournal(clean.storage.runs) as any, 'r-a1');
      expect(await snapshot(clean)).toEqual(before);
      // A run's purge is the store's `cancel.purgeRun`, one transaction per run of the tree (children first): the points a process can
      // die at are between those calls (inside one, its transaction rolls back and the run stays whole). The journal's key-value
      // deletes the old killer aimed at are gone, so the kill is aimed at the store's own purge operation.
      const cleanB = await makeBackend(kind);
      await world(cleanB.storage);
      const calls = await countPurgeRunCalls(cleanB.storage, () => purgeRun(toJournal(cleanB.storage.runs) as any, 'r-a1'));
      expect(calls, 'the tree of r-a1 is purged by more than one store call (the run and its sub-agent run), so there is a half-way').toBeGreaterThan(1);
      for (let k = 0; k < calls; k++) {
        const b = await makeBackend(kind);
        await world(b.storage);
        const was = await snapshot(b);
        const kill = await failPurgeRunAt(b.storage, k, () => true);
        await expect(purgeRun(toJournal(b.storage.runs) as any, 'r-a1'), `crash point ${k}`).rejects.toThrow(/killed/);
        kill.undo();
        expect(await snapshot(b), `crash point ${k}: a purge killed half-way changes neither the usage row nor the daily statistics`).toEqual(was);
        await purgeRun(toJournal(b.storage.runs) as any, 'r-a1');
        expect(await snapshot(b), `crash point ${k}`).toEqual(was);
      }
    }, 600_000);

    it('P11: an erasure killed half-way finishes when the request is retried — nothing of her outlives the retry', async () => {
      const clean = await makeBackend(kind);
      await world(clean.storage);
      await eraseSubject(clean.storage, 'ayse');
      const done = portable(await dump(clean));
      const calls = await countCalls(kind, (b) => eraseSubject(b.storage, 'ayse'));
      const points = kind === 'InMemory' || kind === 'Sqlite' ? [...Array(calls).keys()] : [0, Math.floor(calls / 3), Math.floor((2 * calls) / 3), calls - 1];
      for (const k of points) {
        const b = await makeBackend(kind);
        await world(b.storage);
        const undo = killAt(b, k);
        await expect(asEraser(() => eraseSubject(b.storage, 'ayse')), `crash point ${k}`).rejects.toThrow(/killed/);
        undo();
        await eraseSubject(b.storage, 'ayse');
        expect(portable(await dump(b)), `crash point ${k}`).toEqual(done);
      }
    }, 900_000);

    it('P7: a cross-run claim made by a run of the deleted thread still answers the runs that remain — the effect does not fire twice', async () => {
      const b = await makeBackend(kind);
      const { gnl } = scopeOf(b.storage);
      effects.charge = 0;
      await gnl.run('main', { runId: 'r-c1', prompt: 'CHARGE', threadId: 't-c', caller: user('ayse') });
      expect(effects.charge).toBe(1);
      const claims = await crossRunClaimsOnStore(b.storage, 'charge'); // the cross-run window's rows on the store
      expect(claims.length).toBeGreaterThan(0);
      await scopeOf(b.storage).memory.deleteThread('t-c');
      expect((await frozenOnStore(b.storage, 'r-c1')).inp).toBeUndefined();
      expect(await crossRunClaimsOnStore(b.storage, 'charge')).toEqual(claims);
      // Another person, another thread, the same work: answered from the claim, not executed again.
      await gnl.run('main', { runId: 'r-c2', prompt: 'CHARGE', threadId: 't-d', caller: user('bob') });
      expect(effects.charge).toBe(1);
    }, 120_000);

    it('P8: adoptIntoOrg moves the same things on every store — the organization reads what it adopted, and platform keys stay', async () => {
      const b = await makeBackend(kind);
      await bothWorlds(b.storage);
      await registerOrganizationOnStore(toJournal(b.storage.runs), 'acme2');
      const report = await (b.storage as any).adoptIntoOrg('acme2', { allowInFlight: true });
      const d = await dump(b);
      expect(d).toEqual(expect.arrayContaining([
        'view acme2 lists thread t-a', 'view acme2 lists thread t-b', 'view acme2 reads messages t-a', 'view acme2 reads messages t-b',
        'row gnl_ext_records org_id= namespace=meta record_key=__eeuser__:u1', 'row gnl_ext_records org_id=acme2 namespace=meta record_key=app-setting',
      ]));
      // The platform key stays at the root; the ordinary one moved into the organization. (0.18's `run_tombstones_current` meta row is gone with its gate.)
      expect(d.filter((x) => x.startsWith('row gnl_ext_records ') && x.includes('namespace=meta'))).toEqual([
        'row gnl_ext_records org_id= namespace=meta record_key=__eeuser__:u1', 'row gnl_ext_records org_id=acme2 namespace=meta record_key=app-setting',
      ]);
      // 0.18 skipped three journal key families (`__eeuser__`, `__exec__`, `__org__`); a store holds none of them as journal keys, so it
      // skips none — the platform meta row staying at the root is asserted on the rows above.
      expect(report.skippedPlatformKeys).toEqual([]);
    }, 120_000);
  });
}

describe('P9: for the same world, each path leaves the same store on every store', () => {
  const PATHS: Array<[string, (b: Backend) => Promise<unknown>]> = [
    ['AgentMemory.deleteThread(t-a)', (b) => scopeOf(b.storage).memory.deleteThread('t-a')],
    ['acme AgentMemory.deleteThread(t-a)', (b) => scopeOf(b.storage, 'acme').memory.deleteThread('t-a')],
    ['purgeThread(t-a)', (b) => purgeThread(toJournal(b.storage.runs), 't-a')],
    ['acme purgeThread(t-a)', (b) => purgeThread(withOrg(toJournal(b.storage.runs), 'acme'), 't-a')],
    ['purgeRun(r-a1)', (b) => purgeRun(toJournal(b.storage.runs) as any, 'r-a1')],
    ['eraseSubject(ayse)', (b) => eraseSubject(b.storage, 'ayse')],
    ['eraseSubject(ayse, acme)', (b) => eraseSubject(b.storage, 'ayse', { orgId: 'acme' })],
    ['adoptIntoOrg(acme2)', async (b) => { await registerOrganizationOnStore(toJournal(b.storage.runs), 'acme2'); return (b.storage as any).adoptIntoOrg('acme2', { allowInFlight: true }); }],
  ];
  for (const [name, path] of PATHS) {
    it(name, async () => {
      const dumps: Record<string, string[]> = {};
      for (const kind of KINDS) {
        const b = await makeBackend(kind);
        await bothWorlds(b.storage);
        await path(b);
        dumps[kind] = portable(await dump(b));
      }
      // As the two differences, so a failure names the rows rather than two 260-line arrays.
      for (const kind of KINDS) {
        expect({ [`only on ${kind}`]: dumps[kind]!.filter((x) => !dumps.InMemory!.includes(x)), 'only on InMemory': dumps.InMemory!.filter((x) => !dumps[kind]!.includes(x)) })
          .toEqual({ [`only on ${kind}`]: [], 'only on InMemory': [] });
      }
    }, 300_000);
  }
});

/**
 * Kills the k-th store call a thread deletion makes (journal deletes and memory-store deletes, in the
 * order they happen) by throwing, as a process dying there would leave it. Returns the undo.
 */
// The calls counted and killed are the ERASURE's own: an executor of the same store may delete an erased
// run's execution record at the same moment (its sweep), and counting that call moved every crash point
// under load — the last one was then never reached and the erasure finished (seen in CI, not locally).
const eraser = new AsyncLocalStorage<true>();
const asEraser = <T>(f: () => Promise<T>): Promise<T> => eraser.run(true, f);
function killAt(b: Backend, k: number): () => void {
  let n = 0;
  const targets: Array<[any, string]> = [[b.storage.runs, 'deletePrefix'], [b.storage.memory, 'deleteThread'], [b.storage.vectors, 'delete']];
  const saved = targets.map(([o, m]) => [o, m, o[m]] as const);
  for (const [o, m, f] of saved) {
    o[m] = async (...a: unknown[]) => {
      if (eraser.getStore() && n++ === k) throw new Error(`killed at store call ${k} (${m})`);
      return f.apply(o, a);
    };
  }
  return () => { for (const [o, m] of saved) delete o[m]; };
}
/** How many store calls `f` makes in the world (journal deletes, memory-store deletes, vector deletes). */
async function countCalls(kind: string, f: (b: Backend) => Promise<unknown>): Promise<number> {
  const b = await makeBackend(kind);
  await world(b.storage);
  let n = 0;
  const targets: Array<[any, string]> = [[b.storage.runs, 'deletePrefix'], [b.storage.memory, 'deleteThread'], [b.storage.vectors, 'delete']];
  for (const [o, m] of targets) { const g = o[m]; o[m] = async (...a: unknown[]) => { if (eraser.getStore()) n++; return g.apply(o, a); }; }
  await asEraser(() => f(b));
  return n;
}
/** How many store calls one thread deletion makes in the world. */
const countDeleteCalls = (kind: string) => countCalls(kind, (b) => scopeOf(b.storage).memory.deleteThread('t-a'));
