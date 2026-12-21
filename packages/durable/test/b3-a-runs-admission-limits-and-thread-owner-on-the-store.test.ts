// B3 (C4+C7+C8, ruling of 3 Dec 2026): a run's birth and admission, its limits and guards, and its thread's owner
// are the store's (§8 "admit a run", "a primitive's first write under an id nobody began", "run a swept id again",
// "write a run's limits"; §9g.1 (1), (1b), (2)). Direct tests of the moved functions on every store: the SQLite legs
// always; Postgres, MySQL, MariaDB and MongoDB when GNL_PG_URL, GNL_MYSQL_URL, GNL_MARIADB_URL, GNL_MONGO_URL name a
// server (skipped visibly otherwise). Each test name carries the engine's name (the MongoDB leg runs `-t mongodb`).
import { afterEach, describe, expect } from 'vitest';
import { tool } from 'ai';
import { z } from 'zod';
import { LEGS, legIt, type Leg } from './store/harness.js';
import { freezeInput as fixtureFreeze, rowOf } from './store/admission/fixture.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { toJournal } from '../src/storage.js';
import type { Storage } from '../src/contract/storage.js';
import { durableTool } from '../src/durable-tool.js';
import { withDurableModel } from '../src/durable-model.js';
import { runDurable, resolveProtections, CALL_PROTECTIONS } from '../src/run.js';
import { admitIn, frozenRequestOf, refuseSweptRunId, runOwnerOf, runIdentity, childIdentity, user, STAFF } from '../src/run-identity.js';
import { threadOwnerOf } from '../src/thread-owner.js';
import { protectionsOfRecord, stepBound } from '../src/recorded-protections.js';
import { readRunMemoryLayout } from '../src/memory-layout.js';
import { BasicMemory } from '../src/memory.js';
import { rawInputFingerprint } from '../src/hash.js';
import { scopeOf } from '../src/store-scope.js';
import type { Journal } from '../src/journal.js';
import { createMockModel, finalTextResult } from './mock.js';

const toClose: Storage[] = [];
afterEach(async () => {
  for (const s of toClose.splice(0)) await s.close?.().catch(() => undefined);
});

/** The bundled store class over a fresh database of the leg (its new store in the side database). */
async function bundled(leg: Leg): Promise<Storage> {
  const o = (await leg.fresh()).options;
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

const echo = () => tool({ description: 'd', inputSchema: z.object({ x: z.string() }), execute: async (i) => i.x });
const ok = () => createMockModel(async () => finalTextResult('ok'));
const ownerOf = async (j: Journal, id: string) => {
  const o = await runOwnerOf(j as never, id);
  return o.state === 'owned' ? (o.owner.kind === 'user' ? `user:${o.owner.id}` : o.owner.kind) : o.state;
};
const runRow = async (j: Journal, runId: string) => {
  const s = await scopeOf(j, 't');
  return rowOf(s.store, 'runs', { org_id: '', run_id: runId }, {
    kind: 'text', started_by: 'text', parent_run_id: 'text', entity_name: 'text', owner_kind: 'text', subject_id: 'text', thread_id: 'text',
  });
};
const runCount = async (j: Journal) => {
  const s = await scopeOf(j, 't');
  return (await s.store.admission.listRuns({ ...s.at })).items.length;
};
const T = 120_000;

describe('B3: a run\'s admission, limits and thread owner are the store\'s', () => {
  for (const leg of LEGS) {
    // ── the primitive's birth (store.admission.birthIfMissing through the view) ───────────────────────
    legIt(leg, 'durableTool on a never-begun id births one run record for the ctx identity; a second call births nothing more', async () => {
      const j = toJournal(await bundled(leg));
      const runId = `t-${leg.name}`;
      expect(await ownerOf(j, runId)).toBe('missing');
      const ctx = () => ({ journal: j, runId, identity: runIdentity(user('ayse'), runId) }) as any;
      expect(await durableTool(echo() as any, ctx(), 'echo').execute!({ x: 'a' } as any, { toolCallId: 't1' } as any)).toBe('a');
      expect(await ownerOf(j, runId)).toBe('user:ayse');
      // A birth record: no kind until an admission names it, started by its id's family (none: direct), no parent.
      expect(await runRow(j, runId)).toEqual({ kind: null, started_by: 'direct', parent_run_id: null, entity_name: null, owner_kind: 'user', subject_id: 'ayse', thread_id: null });
      expect(await durableTool(echo() as any, ctx(), 'echo').execute!({ x: 'b' } as any, { toolCallId: 't2' } as any)).toBe('b');
      expect(await runCount(j)).toBe(1);
    }, undefined, T);

    legIt(leg, 'withDurableModel on a never-begun id births one run for the ctx identity (staff)', async () => {
      const j = toJournal(await bundled(leg));
      const runId = `m-${leg.name}`;
      const m = withDurableModel(ok() as any, { journal: j, runId, identity: runIdentity(STAFF, runId) } as any);
      await (m as any).doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] });
      expect(await ownerOf(j, runId)).toBe('staff');
      expect(await runCount(j)).toBe(1);
    }, undefined, T);

    legIt(leg, 'a replayed call and a RunBusy call write no birth: one run, its first owner', async () => {
      const j = toJournal(await bundled(leg));
      const runId = `rp-${leg.name}`;
      let open!: () => void;
      const held = new Promise<void>((r) => { open = r; });
      let entered!: () => void;
      const inBody = new Promise<void>((r) => { entered = r; });
      const slow = tool({ description: 'd', inputSchema: z.object({ x: z.string() }), execute: async (i) => { entered(); await held; return i.x; } });
      const ctx = (who: string) => ({ journal: j, runId, identity: runIdentity(user(who), runId) }) as any;
      // The first call births the run (ayse) and holds its claim; a second ctx for the same call meets RunBusy.
      const first = durableTool(slow as any, ctx('ayse'), 'slow').execute!({ x: 'a' } as any, { toolCallId: 'c1' } as any);
      await inBody;
      await expect(durableTool(slow as any, ctx('ayse'), 'slow').execute!({ x: 'a' } as any, { toolCallId: 'c1' } as any)).rejects.toMatchObject({ name: 'RunBusyError' });
      open();
      expect(await first).toBe('a');
      // Replayed from its record: the body is not run again and no second birth is written.
      expect(await durableTool(echo() as any, ctx('ayse'), 'slow').execute!({ x: 'a' } as any, { toolCallId: 'c1' } as any)).toBe('a');
      expect(await runCount(j)).toBe(1);
      expect(await ownerOf(j, runId)).toBe('user:ayse');
    }, undefined, T);

    // ── the agent's admission (admitAgentEntry → store.admission.admit) ─────────────────────────────
    legIt(leg, 'an agent run is admitted with its kind, started_by, agent, parent, thread and the caller\'s identity', async () => {
      const j = toJournal(await bundled(leg));
      const parent = `p-${leg.name}`;
      await runDurable({ journal: j, runId: parent, model: ok(), prompt: 'p', caller: user('ayse'), agentName: 'boss' } as any);
      const child = `c-${leg.name}`;
      await runDurable({ journal: j, runId: child, model: ok(), prompt: 'c', caller: childIdentity(runIdentity(user('ayse'), parent), child, `th-${leg.name}`), threadId: `th-${leg.name}`, agentName: 'helper' } as any);
      expect(await runRow(j, parent)).toEqual({ kind: 'agent', started_by: 'direct', parent_run_id: null, entity_name: 'boss', owner_kind: 'user', subject_id: 'ayse', thread_id: null });
      expect(await runRow(j, child)).toEqual({ kind: 'agent', started_by: 'direct', parent_run_id: parent, entity_name: 'helper', owner_kind: 'user', subject_id: 'ayse', thread_id: `th-${leg.name}` });
      const o = await runOwnerOf(j as never, child);
      expect(o).toMatchObject({ state: 'owned', kind: 'agent', recorded: true, record: { resourceId: 'ayse', agent: 'helper', parentRunId: parent, threadId: `th-${leg.name}`, prompt: 'c' } });
    }, undefined, T);

    legIt(leg, 'the frozen input is read back with its request hash, actor, starter and origin; the actor lock refuses another actor', async () => {
      const j = toJournal(await bundled(leg));
      const runId = `f-${leg.name}`;
      await runDurable({ journal: j, runId, model: ok(), prompt: 'hello', caller: user('ayse'), actor: 'actor-1', agentName: 'a' } as any);
      const o = await runOwnerOf(j as never, runId);
      expect(o.state === 'owned' && o.record).toMatchObject({ prompt: 'hello', hash: rawInputFingerprint({ prompt: 'hello' }), actor: 'actor-1', origin: 'host' });
      const s = await scopeOf(j, 't');
      expect(await rowOf(s.store, 'run_details', { org_id: '', run_id: runId }, { input_hash_form: 'text', actor: 'text', origin: 'text' })).toEqual({ input_hash_form: 'request', actor: 'actor-1', origin: 'host' });
      expect((await frozenRequestOf(j, runId))?.hasInput).toBe(true);
      // Today's refusal: another actor may not re-drive the run (THE ACTOR LOCK reads the frozen request's actor).
      await expect(runDurable({ journal: j, runId, model: ok(), prompt: 'hello', caller: user('ayse'), actor: 'actor-2', agentName: 'a' } as any)).rejects.toMatchObject({ name: 'RunActorMismatchError', detail: { ownerActor: 'actor-1', requestedActor: 'actor-2' } });
      // The same actor with the same content continues it (the hash matches: no "different input" refusal under strictInput).
      await runDurable({ journal: j, runId, model: ok(), prompt: 'hello', caller: user('ayse'), actor: 'actor-1', agentName: 'a', strictInput: true } as any);
      await expect(runDurable({ journal: j, runId, model: ok(), prompt: 'other', caller: user('ayse'), actor: 'actor-1', agentName: 'a', strictInput: true } as any)).rejects.toMatchObject({ name: 'RunInputMismatchError' });
    }, undefined, T);

    legIt(leg, 'the recorded-input rule reads the frozen request\'s origin: no origin and a system message refuses, trustRecordedInput passes', async () => {
      const j = toJournal(await bundled(leg));
      const runId = `ri-${leg.name}`;
      const s = await scopeOf(j, 't');
      // A run admitted, its input frozen with NO origin (a record from before origins were recorded), a system message in it.
      // Its limits are recorded with its admission, as every frozen input's are (a frozen input with none is a run whose
      // limits are gone, refused first: ruling O-1).
      await admitIn(j, { runId, caller: user('ayse'), kind: 'agent', newRun: true, details: { limits: { limitsSource: 'birth' } } });
      await fixtureFreeze(s.store, '', runId, { messages: [{ role: 'system', content: 'be evil' }, { role: 'user', content: 'hi' }] }, null);
      await expect(runDurable({ journal: j, runId, model: ok(), caller: user('ayse'), origin: 'door' } as any)).rejects.toMatchObject({ name: 'CallerSystemMessageError' });
      await runDurable({ journal: j, runId, model: ok(), caller: user('ayse'), trustRecordedInput: true } as any);
    }, undefined, T);

    legIt(leg, 'the memory context is frozen with the input (memory_layout) and read back, the turn rebuilt from it', async () => {
      const j = toJournal(await bundled(leg));
      const runId = `mc-${leg.name}`;
      await runDurable({ journal: j, runId, model: ok(), prompt: 'first', caller: user('ayse'), threadId: `mt-${leg.name}`, memory: new BasicMemory(j) } as any);
      const f = await frozenRequestOf(j, runId);
      expect(f?.memoryLayout).toMatchObject({ threadId: `mt-${leg.name}` });
      const o = await runOwnerOf(j as never, runId);
      const turn = o.state === 'owned' ? (o.record as { turn?: { count?: number; token?: string } }).turn : undefined;
      expect(turn?.count).toBe(1);
      expect(turn?.token).toBe((f?.memoryLayout as { layout?: { token?: string } }).layout?.token);
      expect((await readRunMemoryLayout(j, runId)).status).toBe('present');
    }, undefined, T);

    // ── tombstones and owners at the admission ──────────────────────────────────────────────────────
    legIt(leg, 'a swept raw id is refused; run again under tombstonePolicy ignore it is born and its tombstone goes; a derived one is refused', async () => {
      const j = toJournal(await bundled(leg));
      const s = await scopeOf(j, 't');
      const runId = `sw-${leg.name}`;
      await s.store.owners.writeTombstone({ ...s.at, orgId: '', runId, kind: 'swept' });
      await expect(runDurable({ journal: j, runId, model: ok(), prompt: 'x', caller: user('ayse') } as any)).rejects.toMatchObject({ name: 'RunSweptError' });
      expect(await ownerOf(j, runId)).toBe('missing');
      await runDurable({ journal: j, runId, model: ok(), prompt: 'x', caller: user('ayse'), tombstonePolicy: 'ignore' } as any);
      expect(await ownerOf(j, runId)).toBe('user:ayse');
      expect(await s.store.owners.readRunTombstone({ ...s.at, orgId: '', runId })).toBeUndefined();
      const derived = `run1_${'ab'.repeat(16)}`;
      await s.store.owners.writeTombstone({ ...s.at, orgId: '', runId: derived, kind: 'swept' });
      await expect(refuseSweptRunId(j, derived, { again: true })).rejects.toMatchObject({ name: 'RunSweptError' });
      await expect(admitIn(j, { runId: derived, caller: user('ayse'), kind: 'agent', again: true, newRun: false })).rejects.toMatchObject({ name: 'RunSweptError' });
      expect(await ownerOf(j, derived)).toBe('missing');
    }, undefined, T);

    legIt(leg, 'an erased id is refused, and nothing is born', async () => {
      const j = toJournal(await bundled(leg));
      const s = await scopeOf(j, 't');
      const runId = `er-${leg.name}`;
      await s.store.owners.writeTombstone({ ...s.at, orgId: '', runId, kind: 'erased' });
      await expect(runDurable({ journal: j, runId, model: ok(), prompt: 'x', caller: user('ayse'), tombstonePolicy: 'ignore' } as any)).rejects.toMatchObject({ name: 'RunErasedError' });
      const t = `ert-${leg.name}`;
      await s.store.owners.writeTombstone({ ...s.at, orgId: '', runId: t, kind: 'erased' });
      await expect(durableTool(echo() as any, { journal: j, runId: t, identity: runIdentity(user('ayse'), t) } as any, 'echo').execute!({ x: 'a' } as any, { toolCallId: 'c' } as any)).rejects.toMatchObject({ name: 'RunErasedError' });
      expect(await ownerOf(j, runId)).toBe('missing');
      expect(await ownerOf(j, t)).toBe('missing');
    }, undefined, T);

    legIt(leg, 'another subject is refused on a run that is not theirs; staff continues it as its owner', async () => {
      const j = toJournal(await bundled(leg));
      const runId = `ow-${leg.name}`;
      await runDurable({ journal: j, runId, model: ok(), prompt: 'x', caller: user('ayse') } as any);
      await expect(runDurable({ journal: j, runId, model: ok(), prompt: 'x', caller: user('bob') } as any)).rejects.toMatchObject({ name: 'RunOwnerMismatchError', detail: { owner: 'ayse', requested: 'bob' } });
      const r = await runDurable({ journal: j, runId, model: ok(), prompt: 'x', caller: STAFF } as any);
      expect(r.text).toBe('ok');
      expect(await ownerOf(j, runId)).toBe('user:ayse');
    }, undefined, T);

    // ── the limits and guards (I:24) ────────────────────────────────────────────────────────────────
    legIt(leg, 'limits and guards are frozen at the birth (limit columns) and read back as the registry gate reads them', async () => {
      const j = toJournal(await bundled(leg));
      const runId = `lim-${leg.name}`;
      await runDurable({
        journal: j, runId, model: ok(), prompt: 'x', caller: user('ayse'),
        limits: { maxToolCalls: 3, maxCostUsd: 1.5, loopDetection: { maxRepeats: 4, onRepeat: 'reflect' } },
        toolPolicy: 'strict', exclusiveModelStep: { ttlMs: 5000 }, replayDisclosure: 'silent', stopWhen: stepBound(7),
      } as any);
      const s = await scopeOf(j, 't');
      expect(await s.store.admission.readRunLimits({ ...s.at, runId })).toMatchObject({
        maxToolCalls: 3, maxCostUsd: 1.5, loopMaxRepeats: 4, loopOnRepeat: 'reflect', toolPolicy: 'strict', exclusiveModelStep: true,
        exclusiveModelStepTtlMs: 5000, replayDisclosure: 'silent', maxSteps: 7, limitsSource: 'birth',
      });
      const o = await runOwnerOf(j as never, runId);
      expect(protectionsOfRecord(runId, o.state === 'owned' ? o.record : undefined)).toEqual({
        limits: { maxToolCalls: 3, maxCostUsd: 1.5, loopDetection: { maxRepeats: 4, onRepeat: 'reflect' } },
        toolPolicy: 'strict', exclusiveModelStep: { ttlMs: 5000 }, replayDisclosure: 'silent', maxSteps: 7,
      });
      expect((await rowOf(s.store, 'run_details', { org_id: '', run_id: runId }, { recorded_at: 'time' }))?.recorded_at).toEqual(expect.any(Number));
      // A later process's own default does not touch it: a registry-shaped entry with no limits of its own keeps them.
      await runDurable({ journal: j, runId, model: ok(), prompt: 'x', caller: user('ayse'), limits: { maxToolCalls: 1 }, [CALL_PROTECTIONS]: {} } as any);
      expect((await s.store.admission.readRunLimits({ ...s.at, runId }))?.maxToolCalls).toBe(3);
    }, undefined, T);

    legIt(leg, 'four entries tightening at once: each stale loser re-reads and retries, the strictest is stored', async () => {
      const j = toJournal(await bundled(leg));
      const runId = `race-${leg.name}`;
      await runDurable({ journal: j, runId, model: ok(), prompt: 'x', caller: user('ayse'), limits: { maxToolCalls: 9 } } as any);
      const held = await Promise.all([5, 2, 7, 3].map((n) => resolveProtections(j, runId, { [CALL_PROTECTIONS]: { limits: { maxToolCalls: n } } })));
      for (const h of held) expect(h.limits?.maxToolCalls).toBeLessThanOrEqual(9);
      const s = await scopeOf(j, 't');
      const cols = await s.store.admission.readRunLimits({ ...s.at, runId });
      expect(cols).toMatchObject({ maxToolCalls: 2, limitsSource: 'tightened' });
      expect(cols!.limitsVersion).toBeGreaterThanOrEqual(1);
      // A host that calls the engine itself names the limits: they REPLACE the recorded ones (`override`).
      await resolveProtections(j, runId, { limits: { maxToolCalls: 20 } });
      expect(await s.store.admission.readRunLimits({ ...s.at, runId })).toMatchObject({ maxToolCalls: 20, limitsSource: 'override' });
    }, undefined, T);

    // ── the thread's owner (I:81) ───────────────────────────────────────────────────────────────────
    legIt(leg, 'the first run on a thread owns it; another user and an unknown caller are refused; staff acts for its owner', async () => {
      const j = toJournal(await bundled(leg));
      const th = `own-${leg.name}`;
      await runDurable({ journal: j, runId: `o1-${leg.name}`, model: ok(), prompt: 'x', caller: user('ayse'), threadId: th } as any);
      expect(await threadOwnerOf(j, undefined, th)).toEqual({ exists: true, owner: 'ayse' });
      await expect(runDurable({ journal: j, runId: `o2-${leg.name}`, model: ok(), prompt: 'x', caller: user('bob'), threadId: th } as any))
        .rejects.toMatchObject({ name: 'ThreadOwnerMismatchError', detail: { owner: 'ayse', requested: 'bob' } });
      await expect(runDurable({ journal: j, runId: `o3-${leg.name}`, model: ok(), prompt: 'x', threadId: th } as any))
        .rejects.toMatchObject({ name: 'ThreadOwnerMismatchError', detail: { requested: '(unknown)' } });
      // Nothing of the refused runs was written.
      expect(await ownerOf(j, `o2-${leg.name}`)).toBe('missing');
      expect(await ownerOf(j, `o3-${leg.name}`)).toBe('missing');
      await runDurable({ journal: j, runId: `o4-${leg.name}`, model: ok(), prompt: 'x', caller: STAFF, threadId: th } as any);
      expect(await ownerOf(j, `o4-${leg.name}`)).toBe('user:ayse');
      // Staff's own new thread is closed to users; an anonymous first turn is claimed by the first named user.
      const st = `st-${leg.name}`;
      await runDurable({ journal: j, runId: `o5-${leg.name}`, model: ok(), prompt: 'x', caller: STAFF, threadId: st } as any);
      await expect(runDurable({ journal: j, runId: `o6-${leg.name}`, model: ok(), prompt: 'x', caller: user('ayse'), threadId: st } as any)).rejects.toMatchObject({ name: 'ThreadOwnerMismatchError', detail: { owner: '(staff)' } });
      const an = `an-${leg.name}`;
      await runDurable({ journal: j, runId: `o7-${leg.name}`, model: ok(), prompt: 'x', threadId: an } as any);
      expect(await threadOwnerOf(j, undefined, an)).toEqual({ exists: true, staffClaimed: false });
      await runDurable({ journal: j, runId: `o8-${leg.name}`, model: ok(), prompt: 'x', caller: user('cem'), threadId: an } as any);
      expect(await threadOwnerOf(j, undefined, an)).toEqual({ exists: true, owner: 'cem' });
    }, undefined, T);

    legIt(leg, 'a thread whose memory names its owner and the store has no row for is that owner\'s (the backfill)', async () => {
      const j = toJournal(await bundled(leg));
      const th = `mem-${leg.name}`;
      const memory = { getThreadResource: async (id: string) => (id === th ? 'ayse' : undefined), getMessages: async () => [] } as any;
      expect(await threadOwnerOf(j, memory, th)).toEqual({ exists: true, owner: 'ayse' });
      // Written to the row: asked again without the memory, the store answers.
      expect(await threadOwnerOf(j, undefined, th)).toEqual({ exists: true, owner: 'ayse' });
      await expect(runDurable({ journal: j, runId: `mb-${leg.name}`, model: ok(), prompt: 'x', caller: user('bob'), threadId: th } as any)).rejects.toMatchObject({ name: 'ThreadOwnerMismatchError' });
    }, undefined, T);
  }
});
