// Each waker resumes only its own test's run: a waker scans every suspended run of the store.
// k3-b2: a suspend point is named by the run's suspend counter, not by a clock. Siblings of the
// same-ms finding (verify-same-ms.test.ts): three suspends in one ms, two wakers in one ms, an
// organization partition in one ms, and a record written before the counter existed.
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { InMemoryJournal, toJournal, withOrg } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { scopeOf } from '../../../durable/dist/store-scope.js';
import { legacy018 } from '../../../durable/test/legacy-018.js';
import { write018Postgres, upgradePostgres } from '../../../durable/test/legacy-018-pg.js';
import { write018 } from '../../../durable/test/store/upgrade/fixture.js';
import { TEST_KEY } from '../../../durable/test/store/harness.js';
import { BACKEND, BASE_URL, newStorage, scopeUrl } from '../../../durable/test/_v/backends.mjs';
import { workflow, step, sleep, waitFor, getWorkflowRunStatus, type JournalLike } from '@gnldev/workflow';
import { createWorkflowWaker } from '../../src/index.js';

const PG_URL = BASE_URL;
const closers: Array<() => Promise<void>> = [];
afterAll(async () => { for (const c of closers) await c(); });
const afterAnyEnd: Array<() => void> = [];
afterEach(() => { vi.restoreAllMocks(); for (const f of afterAnyEnd.splice(0)) f(); });

const STORES: Array<[string, () => Promise<JournalLike>]> = [['in-memory', async () => new InMemoryJournal() as never]];
if (PG_URL) {
  // Its own store: a waker scans EVERY suspended run of the store, and with the clock frozen it would
  // resume (and mark woken) the runs other test files left in a shared database — and they ours.
  STORES.push([BACKEND, async () => {
    const s = await newStorage(await scopeUrl('k3b2_iso', { isolate: true }));
    await s.init();
    closers.push(() => s.close());
    return toJournal(s) as never;
  }]);
}
const uid = () => `k3b2-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
const T0 = 1_800_000_000_000;

describe.each(STORES)('k3-b2 suspend point — %s', (name, make) => {
  it('three suspends in the same ms (waitFor → waitFor → sleep): each one is woken on its own', async () => {
    const journal = await make();
    const runId = uid();
    const ready = { a: false, b: false };
    const calls = { a: 0, b: 0, done: 0 };
    const wf = workflow<Record<string, never>>()
      .then(waitFor('a', async () => (ready.a ? { a: ++calls.a } : null)))
      .then(waitFor('b', async () => (ready.b ? { b: ++calls.b } : null)))
      .then(sleep('s', T0 + 1))
      .then(step('done', async () => { calls.done++; return { ok: true }; }));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(T0);
    expect((await wf.runResumable({}, { runId, journal })).status).toBe('suspended');
    const waker = createWorkflowWaker({ journal, wakeEvented: true, onError: () => {}, resume: async (id) => (id === runId ? wf.runResumable({}, { runId: id, journal }) : undefined) });
    const at: Array<string | undefined> = [];
    ready.a = true;
    await waker.tick(T0);
    at.push((await getWorkflowRunStatus(journal, runId))?.stepId);
    ready.b = true;
    await waker.tick(T0);
    at.push((await getWorkflowRunStatus(journal, runId))?.stepId);
    clock.mockReturnValue(T0 + 2);
    await waker.tick(T0 + 2);
    const st = await getWorkflowRunStatus(journal, runId);
    console.log('[k3-b2 three-same-ms]', name, JSON.stringify({ at, calls, status: st?.status, suspendSeq: st?.suspendSeq }));
    expect(at).toEqual(['b', 's']);
    expect(st?.status).toBe('completed');
    expect(calls).toEqual({ a: 1, b: 1, done: 1 });
  });

  it('two wakers on one run in the same ms: the suspend point is woken once', async () => {
    const journal = await make();
    const runId = uid();
    vi.spyOn(Date, 'now').mockReturnValue(T0);
    const wf = workflow<Record<string, never>>().then(waitFor('evt', async () => null));
    expect((await wf.runResumable({}, { runId, journal })).status).toBe('suspended');
    let resumes = 0;
    const resume = async (id: string) => { if (id !== runId) return; resumes++; return wf.runResumable({}, { runId: id, journal }); };
    // W2 scans and decides the suspend point is not woken yet — then W1 wakes it (the run re-suspends
    // in the same ms) before W2 takes the wake lock. W2 acts on a snapshot that is no longer true.
    // The wake hold is the store's own take (`admission.takeHold`, kind `waker`): W2's first one is held open.
    // Both wakers share the opened store, so the spy sits on the object each of them calls.
    const adm = (await scopeOf(journal, 'k3-b2')).store.admission;
    const realTake = adm.takeHold.bind(adm);
    let w1Done!: () => void;
    const w1Finished = new Promise<void>((r) => { w1Done = r; });
    let atHold!: () => void;
    const w2AtHold = new Promise<void>((r) => { atHold = r; });
    let held = false;
    adm.takeHold = async (i: { kind?: string }) => {
      if (!held && i.kind === 'waker') { held = true; atHold(); await w1Finished; }
      return realTake(i);
    };
    afterAnyEnd.push(() => { adm.takeHold = realTake; });
    const w1 = createWorkflowWaker({ journal, wakeEvented: true, onError: () => {}, resume });
    const w2 = createWorkflowWaker({ journal, wakeEvented: true, onError: () => {}, resume });
    const p2 = w2.tick(T0);
    await w2AtHold; // W2 has scanned and is at its wake hold
    const r1 = await w1.tick(T0);
    w1Done();
    const r2 = await p2;
    const st = await getWorkflowRunStatus(journal, runId);
    console.log('[k3-b2 two-wakers-same-ms]', name, JSON.stringify({ r1, r2, resumes, suspendSeq: st?.suspendSeq }));
    expect(resumes).toBe(1);
    expect(st?.status).toBe('suspended');
  });

  it('organization partition, same ms: an org run that re-suspends in the same ms is still woken later', async () => {
    const root = await make();
    const org = withOrg(root as never, 'acme') as unknown as JournalLike;
    const runId = uid();
    let ready = false;
    let after = 0;
    const wf = workflow<Record<string, never>>()
      .then(waitFor('evt', async () => (ready ? { got: true } : null)))
      .then(step('after', async () => { after++; return { done: true }; }));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(T0);
    expect((await wf.runResumable({}, { runId, journal: org })).status).toBe('suspended');
    const waker = createWorkflowWaker({
      journal: root, orgs: ['acme'], wakeEvented: true, onError: () => {},
      resume: async (id, _s, where) => (id === runId && where ? wf.runResumable({}, { runId: id, journal: withOrg(root as never, where.orgId) as never }) : undefined),
    });
    await waker.tick(T0); // not ready: re-suspends in the same ms
    clock.mockRestore();
    ready = true;
    for (let i = 0; i < 3; i++) await waker.tick(Date.now() + 60_000);
    const st = await getWorkflowRunStatus(org, runId);
    console.log('[k3-b2 org-same-ms]', name, JSON.stringify({ after, status: st?.status }));
    expect(st?.status).toBe('completed');
    expect(after).toBe(1);
  });

  it('a run suspended before the counter existed (no suspendSeq, an old updatedAt-keyed mark) is woken', async () => {
    // The record as an earlier version wrote it cannot be written by today's store: it is written by the real 0.18
    // packages on a SQLite file, refused until `upgrade()`, then upgraded; the waker then runs on the upgraded store.
    const runId = uid();
    let after = 0;
    const wf = workflow<Record<string, never>>()
      .then(sleep('wake', T0 + 1))
      .then(step('after', async () => { after++; return { done: true }; }));
    const old18 = await legacy018();
    const w18 = await old18.load('workflow');
    let legacySeq: unknown = 'unset';
    const writeLegacy = async (j: any) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(T0);
      try {
        const wf18 = w18.workflow().then(w18.sleep('wake', T0 + 1)).then(w18.step('after', async () => ({ done: true })));
        expect((await wf18.runResumable({}, { runId, journal: j })).status).toBe('suspended');
        const { suspendSeq: _drop, ...rec } = (await w18.getWorkflowRunStatus(j, runId))!;
        await j.put(`wfrun:${runId}`, rec);
        await j.put(`wfwake:${runId}:${rec.updatedAt}`, { at: T0 });
        legacySeq = ((await j.get(`wfrun:${runId}`)) as Record<string, unknown>).suspendSeq;
      } finally { clock.mockRestore(); }
    };
    const was = process.env.GNL_HMAC_KEY;
    process.env.GNL_HMAC_KEY = TEST_KEY;
    closers.push(async () => { if (was === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = was; });
    let journal: JournalLike;
    if (name === 'in-memory') {
      const storage = new SqliteStorage(await write018(writeLegacy));
      closers.push(() => storage.close());
      await expect(storage.memory.getThread('refused-before-the-upgrade')).rejects.toThrow(/upgrade/i);
      await storage.upgrade();
      journal = toJournal(storage.runs as never) as never;
    } else {
      // The real backend: the 0.18 world written by the published 0.18 Postgres storage into a database of its own, then upgraded.
      const url = await scopeUrl('k3b2_legacy', { isolate: true });
      await write018Postgres(url, { write: async (storage, o) => { await writeLegacy(o.toJournal(storage.runs)); } });
      await upgradePostgres(url);
      const s = await newStorage(url);
      await s.init();
      closers.push(() => s.close());
      journal = toJournal(s) as never;
    }
    expect(legacySeq).toBeUndefined(); // the 0.18 record has no counter, and its mark was written
    expect((await getWorkflowRunStatus(journal, runId))?.suspendSeq).toBe(0);
    vi.spyOn(Date, 'now').mockReturnValue(T0 + 2);
    const waker = createWorkflowWaker({ journal, onError: () => {}, resume: async (id) => (id === runId ? wf.runResumable({}, { runId: id, journal }) : undefined) });
    const r = await waker.tick(T0 + 2);
    const st = await getWorkflowRunStatus(journal, runId);
    console.log('[k3-b2 legacy-record]', name, JSON.stringify({ r, after, status: st?.status }));
    expect(st?.status).toBe('completed');
    expect(after).toBe(1);
  });
});
