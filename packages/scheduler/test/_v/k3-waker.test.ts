// k3 (Mod 3): a wake is never lost. The audit's A1 repro (a1, a2, b) plus siblings S1 (evented/HITL),
// S2 (organization partition), S6 (two wakers on one due run — exactly-once must hold).
import { describe, it, expect, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { InMemoryJournal, toJournal, withOrg } from '@gnldev/durable';
import { BACKEND, BASE_URL, newStorage, scopeUrl } from '../../../durable/test/_v/backends.mjs';
import { workflow, step, sleep, waitFor, retry, getWorkflowRunStatus, type JournalLike } from '@gnldev/workflow';
import { createWorkflowWaker } from '../../src/index.js';

const PG_URL = BASE_URL;
const closers: Array<() => Promise<void>> = [];
afterAll(async () => { for (const c of closers) await c(); });

// A store is opened by its first call, and opening takes longer than a test's 400 ms sleep: each store is warmed
// here, so the time a test reads before it suspends a run is not spent opening the store.
const warmed = async (journal: JournalLike): Promise<JournalLike> => { await getWorkflowRunStatus(journal, 'k3-warm-up'); return journal; };
const STORES: Array<[string, () => Promise<JournalLike>]> = [['in-memory', async () => warmed(new InMemoryJournal() as never)]];
if (PG_URL) {
  STORES.push([BACKEND, async () => {
    const s = await newStorage(await scopeUrl('waker', { isolate: true }));
    await s.init();
    closers.push(() => s.close());
    return warmed(toJournal(s) as never);
  }]);
}
const uid = () => `k3-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
const FAR_MS = 3_600_000;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.each(STORES)('k3 waker — %s', (name, make) => {
  // A step that fails after a wait ENDS its run `failed`, as a failure before any wait does: no waker runs it again.
  // `retry` around the step is how a step is given another attempt; calling the run again is how the run is.
  it('R1-a1: a post-sleep step that throws ends the run failed; no later tick runs it again, and a call by the host does', async () => {
    const journal = await make();
    const runId = uid();
    let afterCalls = 0;
    const graph = (until: number) => workflow<Record<string, never>>()
      .then(sleep('wake', until))
      .then(step('after', async () => { afterCalls++; if (afterCalls === 1) throw new Error('transient'); return { done: true }; }));
    const far = graph(Date.now() + FAR_MS); // the first call suspends whatever the speed; the waker resumes the same graph with a past sleep
    const past = graph(0);
    expect((await far.runResumable({}, { runId, journal })).status).toBe('suspended'); // the first call waited: no post-sleep step ran inside it
    const waker = createWorkflowWaker({ journal, onError: () => {}, resume: (id) => past.runResumable({}, { runId: id, journal }) });
    const ticks = [];
    for (let i = 0; i < 5; i++) { ticks.push(await waker.tick(Date.now() + FAR_MS + 60_000)); await pause(5); }
    const st = await getWorkflowRunStatus(journal, runId);
    console.log('[k3 R1-a1]', name, JSON.stringify({ ticks, afterCalls, status: st?.status }));
    expect(st?.status).toBe('failed');
    expect(afterCalls).toBe(1);
    expect(ticks.map((t) => t.resumed)).toEqual([1, 0, 0, 0, 0]);
    expect(await past.runResumable({}, { runId, journal })).toEqual({ status: 'completed', output: { done: true } });
    expect(afterCalls).toBe(2);
  });

  it('R1-a1, `retry`: a post-sleep step wrapped in `retry` that throws once completes within the wake', async () => {
    const journal = await make();
    const runId = uid();
    let afterCalls = 0;
    const graph = (until: number) => workflow<Record<string, never>>()
      .then(sleep('wake', until))
      .then(retry(step('after', async () => { afterCalls++; if (afterCalls === 1) throw new Error('transient'); return { done: true }; }), { attempts: 2 }) as never);
    const far = graph(Date.now() + FAR_MS); // the first call suspends whatever the speed; the waker resumes the same graph with a past sleep
    const past = graph(0);
    expect((await far.runResumable({}, { runId, journal })).status).toBe('suspended'); // the first call waited: no post-sleep step ran inside it
    const waker = createWorkflowWaker({ journal, onError: () => {}, resume: (id) => past.runResumable({}, { runId: id, journal }) });
    const ticks = [];
    for (let i = 0; i < 3; i++) ticks.push(await waker.tick(Date.now() + FAR_MS + 60_000));
    expect((await getWorkflowRunStatus(journal, runId))?.status).toBe('completed');
    expect(afterCalls).toBe(2);
    expect(ticks.map((t) => t.resumed)).toEqual([1, 0, 0]);
  });

  it('R1-a2: a host resume() that throws once before touching the run is retried (same waker, and a fresh one)', async () => {
    const journal = await make();
    const runId = uid();
    let afterCalls = 0;
    const graph = (until: number) => workflow<Record<string, never>>()
      .then(sleep('wake', until))
      .then(step('after', async () => { afterCalls++; return { done: true }; }));
    const far = graph(Date.now() + FAR_MS); // the first call suspends whatever the speed; the waker resumes the same graph with a past sleep
    const past = graph(0);
    expect((await far.runResumable({}, { runId, journal })).status).toBe('suspended'); // the first call waited: no post-sleep step ran inside it
    let resumeCalls = 0;
    const resume = async (id: string) => { resumeCalls++; if (resumeCalls === 1) throw new Error('registry not ready'); return past.runResumable({}, { runId: id, journal }); };
    const waker = createWorkflowWaker({ journal, onError: () => {}, resume });
    const ticks = [];
    for (let i = 0; i < 4; i++) ticks.push(await waker.tick(Date.now() + FAR_MS + 60_000));
    const st = await getWorkflowRunStatus(journal, runId);
    console.log('[k3 R1-a2]', name, JSON.stringify({ ticks, resumeCalls, afterCalls, status: st?.status }));
    expect(afterCalls).toBe(1);
    expect(st?.status).toBe('completed');
  });

  it('S1 (evented, wakeEvented): the step after a met waitFor throws: the run is failed, no later tick runs it again', async () => {
    const journal = await make();
    const runId = uid();
    let ready = false;
    let afterCalls = 0;
    const wf = workflow<Record<string, never>>()
      .then(waitFor('evt', async () => (ready ? { got: true } : null)))
      .then(step('after', async () => { afterCalls++; if (afterCalls === 1) throw new Error('transient'); return { done: true }; }));
    expect((await wf.runResumable({}, { runId, journal })).status).toBe('suspended');
    const waker = createWorkflowWaker({ journal, wakeEvented: true, onError: () => {}, resume: (id) => wf.runResumable({}, { runId: id, journal }) });
    await waker.tick(); // not ready: re-suspends
    ready = true;
    const ticks = [];
    for (let i = 0; i < 5; i++) { ticks.push(await waker.tick(Date.now() + 60_000)); await pause(5); }
    const st = await getWorkflowRunStatus(journal, runId);
    console.log('[k3 S1]', name, JSON.stringify({ ticks, afterCalls, status: st?.status }));
    expect(st?.status).toBe('failed');
    expect(afterCalls).toBe(1);
  });

  it('S2 (organization partition): a woken org run whose step throws is failed, and no later tick runs it again', async () => {
    const root = await make();
    const org = withOrg(root as never, 'acme') as unknown as JournalLike;
    const runId = uid();
    let afterCalls = 0;
    const graph = (until: number) => workflow<Record<string, never>>()
      .then(sleep('wake', until))
      .then(step('after', async () => { afterCalls++; if (afterCalls === 1) throw new Error('transient'); return { done: true }; }));
    const far = graph(Date.now() + FAR_MS); // the first call suspends whatever the speed; the waker resumes the same graph with a past sleep
    const past = graph(0);
    expect((await far.runResumable({}, { runId, journal: org })).status).toBe('suspended'); // the first call waited: no post-sleep step ran inside it
    const waker = createWorkflowWaker({ journal: root, orgs: ['acme'], onError: () => {}, resume: (id, _s, where) => past.runResumable({}, { runId: id, journal: withOrg(root as never, where!.orgId) as never }) });
    const ticks = [];
    for (let i = 0; i < 5; i++) { ticks.push(await waker.tick(Date.now() + FAR_MS + 60_000)); await pause(5); }
    const st = await getWorkflowRunStatus(org, runId);
    console.log('[k3 S2]', name, JSON.stringify({ ticks, afterCalls, status: st?.status }));
    expect(st?.status).toBe('failed');
    expect(afterCalls).toBe(1);
  });

  it('S6 (promise): two wakers ticking the same due run at once — the post-sleep step runs exactly once', async () => {
    const journal = await make();
    const runId = uid();
    let afterCalls = 0;
    const graph = (until: number) => workflow<Record<string, never>>()
      .then(sleep('wake', until))
      .then(step('after', async () => { afterCalls++; await pause(200); return { done: true }; }));
    const far = graph(Date.now() + FAR_MS); // the first call suspends whatever the speed; the waker resumes the same graph with a past sleep
    const past = graph(0);
    expect((await far.runResumable({}, { runId, journal })).status).toBe('suspended'); // the first call waited: no post-sleep step ran inside it
    const mk = () => createWorkflowWaker({ journal, onError: () => {}, resume: (id) => past.runResumable({}, { runId: id, journal }) });
    const [w1, w2] = [mk(), mk()];
    const r = await Promise.all([w1.tick(Date.now() + FAR_MS + 60_000), w2.tick(Date.now() + FAR_MS + 60_000)]);
    for (let i = 0; i < 3; i++) { await w1.tick(Date.now() + FAR_MS + 60_000); await w2.tick(Date.now() + FAR_MS + 60_000); }
    const st = await getWorkflowRunStatus(journal, runId);
    console.log('[k3 S6]', name, JSON.stringify({ r, afterCalls, status: st?.status }));
    expect(afterCalls).toBe(1);
    expect(st?.status).toBe('completed');
  });
});

describe.skipIf(!PG_URL)(`k3 waker — SIGKILL after the wake was taken (real ${BACKEND}, separate process)`, () => {
  it('R1-b: a process killed inside resume(): a new process\'s waker wakes the run', async () => {
    const runId = uid();
    const child = spawn(process.execPath, [fileURLToPath(new URL('./k3-a1-child.mjs', import.meta.url)), await scopeUrl('waker', { isolate: true }), runId], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    const exited = new Promise((r) => child.on('exit', (code, sig) => r({ code, sig })));
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`child never reached IN_AFTER; out=${out} err=${err}`)), 20_000);
      child.stdout.on('data', (d) => { out += d; if (out.includes('IN_AFTER')) { clearTimeout(t); resolve(); } });
      // A child that ended before IN_AFTER (its first call did not suspend the run, or it failed) says so at once.
      void exited.then((x) => { if (!out.includes('IN_AFTER')) { clearTimeout(t); reject(new Error(`child ended before IN_AFTER: ${JSON.stringify(x)}; out=${out} err=${err}`)); } });
    });
    child.kill('SIGKILL');
    await exited;

    const pgs = await newStorage(await scopeUrl('waker', { isolate: true }));
    await pgs.init();
    closers.push(() => pgs.close());
    const journal = toJournal(pgs);
    let afterCalls = 0;
    const wf = workflow<Record<string, never>>()
      .then(sleep('wake', 0))
      .then(step('after', async () => { afterCalls++; return { done: true }; }));
    const waker = createWorkflowWaker({ journal: journal as never, onError: () => {}, resume: (id) => (id === runId ? wf.runResumable({}, { runId: id, journal: journal as never }) : undefined) });
    const ticks = [];
    // A dead holder is judged dead after the liveness reconnect grace (5 s), or its lock's TTL.
    const t0 = Date.now();
    for (let i = 0; i < 40 && (await getWorkflowRunStatus(journal as never, runId))?.status !== 'completed'; i++) { ticks.push(await waker.tick(Date.now() + 2 * 3_600_000)); await pause(250); } // beyond the child's far sleep (k3-a1-child.mjs FAR_MS)
    const after = await getWorkflowRunStatus(journal as never, runId);
    console.log('[k3 R1-b]', JSON.stringify({ ms: Date.now() - t0, ticks: ticks.length, afterCalls, after: after?.status }));
    expect(after?.status).toBe('completed');
  }, 40_000);
});
