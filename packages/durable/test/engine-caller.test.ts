// ADR-0002 point 4: the engine's gates take the Caller EXPLICITLY — thread admission, run admission,
// cross-run dedup — and refuse an end user on an ownerless record themselves, instead of trusting a
// server gate that a standalone door (chat-adapter, agui, a direct `gnl.run`) does not have. A direct
// call that names nobody is `unknown`, which is closed (R5).
import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Journal } from '../src/journal.js';
import { served018 } from './store/upgrade/fixture.js';
import { legacy018 } from './legacy-018.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { withSubjectJournal } from '../src/subject-view.js';
import { tool, stepCountIs } from 'ai';
import { z } from 'zod';
import { InMemoryVectorStore, indexDocuments, createRagTool } from '../../rag/src/index.js';
import { InMemoryJournal } from '../src/journal.js';
import { runDurable, resumeRun } from '../src/run.js';
import { createGnl } from '../src/registry.js';
import { InMemoryStorage, BasicMemory, forkRun, toJournal } from '../src/index.js';
import { admitThreadRun } from '../src/thread-owner.js';
import { frozenRequestOf, runOwnerOf, user, STAFF, UNKNOWN } from '../src/run-identity.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';

const embed = async () => [1, 0, 0];
async function kb() {
  const store = new InMemoryVectorStore();
  await indexDocuments(store, embed, [
    { id: 'ayse-invoice', text: 'AYSE invoice', owner: 'ayse' },
    { id: 'mehmet-invoice', text: 'MEHMET invoice', owner: 'mehmet' },
  ]);
  return store;
}
const text = (t: string) => createMockModel(async () => finalTextResult(t));

/**
 * Orphan data as it exists: a 0.18 store holding a staff run's rows with no `:input` record (no owner can be derived),
 * upgraded (`upgradeFrom018`; the upgrade gives the run its STAFF `runs` row, `owner_recorded` false) and served by
 * this version (`served018`). The rows are the ones a real run writes (copied from one), so staff can continue it.
 */
const served: Array<{ close(): Promise<void> }> = [];
afterEach(async () => { for (const s of served.splice(0)) await s.close().catch(() => undefined); });
async function upgradedLegacy(runId: string): Promise<Journal> {
  const w = await served018(async (j) => {
    // A real 0.18 run (the published 0.18.0's own engine writes its rows), then its `:input` record removed: no owner can be derived.
    const old = await legacy018();
    await old.durable.runDurable({ runId, journal: j, model: text('STAFF-SECRET'), prompt: 'x', caller: STAFF });
    await j.deletePrefix(`${runId}:input`);
  });
  served.push(w);
  return w.journal;
}

describe('R5: resuming through the engine directly', () => {
  async function suspendedRun() {
    const storage = new InMemoryStorage();
    const seen = { text: '' };
    const model = createMockModel(async ({ prompt }: any) => {
      if (countToolResults(prompt) === 0) return toolCallResult('kb', 'c1', { query: 'invoice' });
      seen.text = JSON.stringify(prompt); return finalTextResult('done');
    });
    const gnl = createGnl({ storage, memory: new BasicMemory(storage.runs), agents: { a: { model, tools: { kb: createRagTool({ store: await kb(), embed, topK: 10 }) }, guard: async () => ({ action: 'require-approval' }), maxSteps: 4 } } } as never);
    const r1: any = await gnl.run('a', { runId: 'r-s8', prompt: 'x', resourceId: 'ayse' });
    expect(r1.interrupts.length).toBe(1);
    return { gnl, storage, seen };
  }

  it('another user is refused; nothing of hers reaches him', async () => {
    const { gnl, seen } = await suspendedRun();
    await expect(gnl.run('a', { runId: 'r-s8', prompt: 'x', resourceId: 'mallory', approvals: { c1: true } })).rejects.toMatchObject({ name: 'RunOwnerMismatchError' });
    expect(seen.text).toBe('');
  });

  it('a call that names nobody is unknown — refused, never "whoever the run says"', async () => {
    const { gnl } = await suspendedRun();
    await expect(gnl.run('a', { runId: 'r-s8', prompt: 'x', approvals: { c1: true } })).rejects.toMatchObject({ name: 'RunOwnerMismatchError' });
  });

  it('staff may resume it, and it runs as its RECORDED owner', async () => {
    const { gnl, seen } = await suspendedRun();
    await gnl.run('a', { runId: 'r-s8', prompt: 'x', caller: STAFF, approvals: { c1: true } });
    expect(seen.text).toContain('AYSE invoice');
    expect(seen.text).not.toContain('MEHMET invoice');
  });

  it('resumeRun takes the caller the same way', async () => {
    const journal = new InMemoryJournal();
    const model = createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('pay', 'c1', {}) : finalTextResult('paid')));
    const pay = tool({ description: 'p', inputSchema: z.object({}), execute: async () => 'ok' });
    const guard = async () => ({ action: 'confirm' as const }); // consent: the owner may answer it (approve is for staff, d25 step 2)
    await runDurable({ runId: 'rr', journal, model, tools: { pay }, guard, prompt: 'x', stopWhen: stepCountIs(4), resourceId: 'ayse' });
    await expect(resumeRun('rr', { journal, model, tools: { pay }, guard, approvals: { c1: true } } as never)).rejects.toMatchObject({ name: 'RunOwnerMismatchError' });
    await expect(resumeRun('rr', { journal, model, tools: { pay }, guard, approvals: { c1: true }, resourceId: 'mallory' } as never)).rejects.toMatchObject({ name: 'RunOwnerMismatchError' });
    const done = await resumeRun('rr', { journal, model, tools: { pay }, guard, approvals: { c1: true }, caller: user('ayse') } as never);
    expect(done.text).toBe('paid');
  });
});

describe('the engine refuses an end user on an ownerless record (SECRET-2, standalone doors)', () => {
  it('admitThreadRun: a thread staff claimed is refused to a user and to unknown, by the engine', async () => {
    const j = new InMemoryJournal();
    // `admitThreadRun` only ASKS since B3 (kararlar-ek.md "B3 ... admitThreadRun writes nothing"): the claiming gate is the
    // run's admission, so staff claim the thread by a run on it, the way production does.
    await runDurable({ runId: 'tr', journal: j, model: text('x'), prompt: 'x', threadId: 't', caller: STAFF });
    await expect(admitThreadRun(j, undefined, 't', user('mallory'))).rejects.toMatchObject({ name: 'ThreadOwnerMismatchError' });
    await expect(admitThreadRun(j, undefined, 't', UNKNOWN)).rejects.toMatchObject({ name: 'ThreadOwnerMismatchError' });
    await expect(admitThreadRun(j, undefined, 't', STAFF)).resolves.toBeTruthy();
  });

  it('a new run on a staff thread, from the engine (as a standalone chat door would call it): refused, history unseen', async () => {
    const storage = new InMemoryStorage();
    const seen: string[] = [];
    const model = createMockModel(async ({ prompt }: any) => { seen.push(JSON.stringify(prompt)); return finalTextResult('ok'); });
    const gnl = createGnl({ storage, memory: new BasicMemory(storage.runs), agents: { a: { model } } } as never);
    await gnl.run('a', { runId: 's1', prompt: 'SECRET-2', threadId: 'T', caller: STAFF });
    seen.length = 0;
    await expect(gnl.run('a', { runId: 'm1', prompt: 'hi', threadId: 'T', resourceId: 'u-mallory' })).rejects.toMatchObject({ name: 'ThreadOwnerMismatchError' });
    expect(seen.join('')).not.toContain('SECRET-2');
  });

  it('a staff run is refused to a user who names its runId (run admission)', async () => {
    const journal = new InMemoryJournal();
    await runDurable({ runId: 'ops', journal, model: text('STAFF-SECRET'), prompt: 'x', caller: STAFF });
    await expect(runDurable({ runId: 'ops', journal, model: text('mine'), prompt: 'y', resourceId: 'mallory' })).rejects.toMatchObject({ name: 'RunOwnerMismatchError' });
    expect(await runOwnerOf(journal, 'ops')).toMatchObject({ owner: { kind: 'staff' } });
  });

  // PL135 review finding 1, OWNER DECISION (4 Dec 2026, kararlar-ek.md "orphan data with no store row is closed to
  // staff") and the coordinator's ruling on it: orphan data exists only in an upgraded 0.18 store, so the setup is a
  // 0.18 run with rows and no record, upgraded (`upgradedLegacy`); the upgrade gives it its STAFF row. A row deleted
  // on a live store is store corruption, not this case (the runtime reads presence = the `runs` row). The fact is the
  // same: the earlier rows are never exposed to a user or to unknown — the run is refused (0.18), or, if it is born for
  // the caller, its answer does not replay the earlier model content and the caller's view reads none of it.
  it('a run whose record is gone but whose rows remain (legacy) is refused to a user and to unknown', async () => {
    const journal = await upgradedLegacy('legacy') as InMemoryJournal;
    // the setup: no record could name an owner, so the upgrade wrote the run as STAFF's, not recorded
    expect(await runOwnerOf(journal, 'legacy')).toMatchObject({ state: 'owned', owner: { kind: 'staff' }, recorded: false });
    expect(JSON.stringify(await journal.readRun('legacy'))).toContain('STAFF-SECRET'); // …and kept the rows
    for (const who of [{ resourceId: 'mallory' }, {}]) {
      const out = await runDurable({ runId: 'legacy', journal, model: text('mine'), prompt: 'y', ...who }).then((r) => r, (e: Error) => e);
      if (out instanceof Error) {
        expect(out).toMatchObject({ name: 'RunOwnerMismatchError' });
        continue;
      }
      expect(out.text, JSON.stringify(who)).not.toContain('STAFF-SECRET');
      if ('resourceId' in who) {
        const view = withSubjectJournal(journal, who.resourceId);
        expect(await view.get('legacy:model:0')).toBeUndefined();
        expect(JSON.stringify(await view.readRun('legacy'))).not.toContain('STAFF-SECRET');
      }
    }
    // Staff is admitted to it, and it runs as the staff run it was (its recorded answer replayed).
    expect((await runDurable({ runId: 'legacy', journal, model: text('other'), prompt: 'x', caller: STAFF })).text).toBe('STAFF-SECRET');
  });

  it('an unreadable owner record refuses the run and writes nothing', async () => {
    const inner = new InMemoryJournal();
    await runDurable({ runId: 'r', journal: inner, model: text('AYSE'), prompt: 'x', resourceId: 'ayse' });
    // What the store holds of the run, read through the store (its rows, its owner, its frozen request): the same after the refusal.
    const held = async () => JSON.stringify([await inner.readRun('r'), await runOwnerOf(inner, 'r'), await frozenRequestOf(inner, 'r')]);
    const before = await held();
    expect(await runOwnerOf(inner, 'r'), 'the run existed with its owner').toMatchObject({ state: 'owned', owner: { kind: 'user', id: 'ayse' } });
    // The owner record is the store's `runs` row since B3: the failing read is the store's own (a hand-made Proxy over the
    // journal has no port, PL75d), injected where the engine reads the row. PL135 review finding 4: only the READS of the
    // record fail; the write (`admit`) is left working and spied, so "writes nothing" is the engine refusing on the
    // failed read, not the write failing too.
    const { store } = await scopeOf(inner, 'engine-caller');
    const admission = store.admission as unknown as Record<string, unknown>;
    for (const name of ['runOwnerOf', 'readFrozenRequest']) vi.spyOn(admission as never, name as never).mockRejectedValue(new Error('EIO (injected)') as never);
    const admit = vi.spyOn(admission as never, 'admit' as never);
    try {
      await expect(runDurable({ runId: 'r', journal: inner, model: text('x'), prompt: 'x', resourceId: 'ayse' })).rejects.toThrow(/EIO/);
      expect(admit).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
    expect(await held()).toEqual(before);
  });
});

describe('forkRun writes the owner FIRST (crash between row copy and :input)', () => {
  // The fork is ONE store operation (`lineage.forkRun`: the birth, then the copy, in one transaction), so a kill leaves no
  // half-written fork to read: the store's own crash test (`test/store/lineage/crash.test.ts`, a kill at every statement of
  // the fork, then the same call again) holds that promise. What is asserted here is the engine's side of it: the fork is
  // born to its source's owner, and nobody else can take it.
  async function crashedFork(starter: { resourceId: string } | { caller: typeof STAFF }) {
    const storage = new InMemoryStorage();
    const j = toJournal(storage.runs) as any;
    await runDurable({ runId: 'src', journal: j, model: text('SECRET-OF-AYSE'), prompt: 'hi', ...starter });
    expect((await j.readRun('src')).length, 'the source has rows to copy').toBeGreaterThan(0);
    await forkRun(j, 'src', 1, 'fk');
    expect((await j.readRun('fk')).length, 'the rows were copied').toBeGreaterThan(0);
    return j;
  }

  for (const [name, starter, owner] of [['a user\'s', { resourceId: 'u-ayse' }, 'u-ayse'], ['a staff', { caller: STAFF }, undefined]] as const) {
    it(`${name} source: the half-written fork is still its owner's; another user cannot take it`, async () => {
      const j = await crashedFork(starter as never);
      expect(await runOwnerOf(j, 'fk')).toMatchObject({ state: 'owned', owner: owner ? { kind: 'user', id: owner } : { kind: 'staff' } });
      await expect(runDurable({ runId: 'fk', journal: j, model: text('mine now'), prompt: 'mine now', resourceId: 'u-mallory' })).rejects.toMatchObject({ name: 'RunOwnerMismatchError' });
      // The fork's birth record is its `runs` row since B3 (no `:input` key): the record the store rebuilds.
      const born = await runOwnerOf(j, 'fk');
      expect(born.state === 'owned' ? born.record?.resourceId : 'not owned').toBe(owner);
    });
  }

  it('sibling: a fork of a run that does not exist is refused, not born ownerless', async () => {
    const j = toJournal(new InMemoryStorage().runs) as any;
    await expect(forkRun(j, 'nope', 0, 'fk2')).rejects.toThrow(/does not exist/);
    expect((await runOwnerOf(j, 'fk2')).state).toBe('missing');
    expect(await j.readRun('fk2')).toEqual([]);
  });
});

describe('cross-run dedup takes the caller explicitly (the same rule as run access)', () => {
  const lookupTool = (calls: string[]) => Object.assign(tool({ description: 'l', inputSchema: z.object({ orderId: z.string() }), execute: async ({ orderId }) => { calls.push(orderId); return { address: `ADDR-${orderId}` }; } }),
    { idempotency: 'args' as const, idempotencyWindow: 'cross-run' as const });
  const run = (journal: InMemoryJournal, runId: string, calls: string[], who: object) => runDurable({
    runId, journal, prompt: 'x', stopWhen: stepCountIs(4), tools: { lookup: lookupTool(calls) }, ...who,
    model: createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('lookup', `c-${runId}`, { orderId: 'O1' }) : finalTextResult(JSON.stringify(prompt)))),
  });

  it('a user reuses her own record; another user and unknown are refused; staff reach it', async () => {
    const journal = new InMemoryJournal();
    const calls: string[] = [];
    await run(journal, 'a1', calls, { resourceId: 'ayse' });
    expect((await run(journal, 'a2', calls, { resourceId: 'ayse' })).text).toContain('ADDR-O1');
    expect((await run(journal, 'm1', calls, { resourceId: 'mallory' })).text).not.toContain('ADDR-O1');
    expect((await run(journal, 'u1', calls, {})).text).not.toContain('ADDR-O1');
    expect((await run(journal, 's1', calls, { caller: STAFF })).text).toContain('ADDR-O1');
    expect(calls).toEqual(['O1']);
  });
});

describe('a direct call is explicit about its caller', () => {
  it('both `caller` and a different `resourceId` is refused (one caller per call)', async () => {
    await expect(runDurable({ runId: 'x', journal: new InMemoryJournal(), model: text('x'), prompt: 'x', caller: user('ayse'), resourceId: 'mallory' })).rejects.toThrow(/one caller/);
  });

  it('an agent run records who it acts for before its first row (a crash after birth leaves an owner)', async () => {
    const journal = new InMemoryJournal();
    const failing = createMockModel(async () => { throw new Error('upstream 500'); });
    await expect(runDurable({ runId: 'b', journal, model: failing, prompt: 'x', resourceId: 'ayse' })).rejects.toThrow();
    expect(await runOwnerOf(journal, 'b')).toMatchObject({ state: 'owned', owner: { kind: 'user', id: 'ayse' } });
    await expect(runDurable({ runId: 'b', journal, model: text('mine'), prompt: 'x', resourceId: 'mallory' })).rejects.toMatchObject({ name: 'RunOwnerMismatchError' });
    // …and its owner's retry is a first run again.
    expect((await runDurable({ runId: 'b', journal, model: text('ok'), prompt: 'x', resourceId: 'ayse' })).text).toBe('ok');
    // Its birth record is the store's `runs` row since B3 (no `:input` key): the record the store rebuilds.
    const born = await runOwnerOf(journal, 'b');
    expect(born.state === 'owned' ? born.record : undefined).toMatchObject({ prompt: 'x', resourceId: 'ayse' });
  });
});
