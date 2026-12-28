// K-7b round 14 (fifth verification, `k7b-dogrulama-5.md`; rulings B86–B91).
// B86: "it returns its recorded output" only when a read made BEFORE the call showed the run completed. Two calls of one
//      runId overlapping with other input (one process; two processes on one SQLite file) and a definition changed after
//      completion get the B75 sentence. B93: so does a finished run on `gnl.runWorkflow` — the engine cannot know before the
//      call that it is finished, so it too hears the B75 sentence (true for a finished run), never "returns its recorded output".
// B87: a workflow resume that brings input is compared on the `workKey` (derived id) path and under `critical` too —
//      one warning; behaviour as on the base (the resume uses the new input; a call with other input and no resume is
//      still refused there).
// B88 / B91 V5: an object that is not the engine's workflow — with or without its own `runResumable` — gets B82's
//      sentence, asserted positively ("receives the new input and decides itself what to do with it").
// B89: a run already canceled is refused (`RunCanceledError`), whatever the input: the refusal says it was canceled and no
//      step runs, so nothing is warned about the input beside it. A cancel of a run that had FAILED changes nothing: the
//      next call is an ordinary new attempt with the ordinary B75 sentence about its other input.
// B91 V9: the "already compared" mark never reaches a child workflow started from a step with the step's context.
// Behaviour of every call is pinned to the base (2cf7b992), MEASURED in `.impl/t-k7b14-base.log` (impl-018/t-k7b).
import { describe, it, expect, afterEach, beforeEach, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workflow, step, waitForResume, suspendWorkflow, cancelWorkflowRun } from '@gnldev/workflow';
import { InMemoryStorage, toJournal } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { createGnl } from '../src/registry.js';
import { captureWarnings, type Captured } from './k7b2/warnings.js';
import { expectNotFinishedSentence } from './k7b12/sentence.js';
import { expectPlainSentence } from './k7b14/sentences.js';

const HERE = dirname(fileURLToPath(import.meta.url));
let w: Captured;
const ends: Array<() => unknown> = [];
const dirs: string[] = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });
afterAll(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const STORES: Array<[string, () => any]> = [
  ['in-memory', () => toJournal(new InMemoryStorage().runs)],
  ['sqlite', () => { const s = new SqliteStorage(':memory:'); ends.push(() => s.close()); return toJournal(s.runs); }],
];
const DOORS = ['gnl.runWorkflow', 'wf.runResumable'] as const;
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const settle = (p: Promise<any>) => p.then((r: any) => (r && typeof r === 'object' ? { status: r.status ?? (r.suspended ? 'suspended' : r.canceled ? 'canceled' : r.paused ? 'paused' : 'completed'), output: r.output } : { status: 'completed', output: r }), (e: any) => ({ status: 'error', error: e?.name }));
const say = (tag: string, v: unknown) => process.stdout.write(`K7B14 ${tag} ${JSON.stringify(v)}\n`);

/** Base behaviour (MEASURED on 2cf7b992, `.impl/t-k7b14-base.log`), except C1 and PROC (0.20: the overlapping second call is refused as busy and runs no step); `undefined` = not pinned. C3's `r2` is newer: a canceled run called again is refused, and a cancel of a run that had ended changes nothing. */
// Identical on in-memory and SQLite (one entry per key; the measuring script asserted that).
const BASE: Record<string, unknown> = {
  "C1 gnl.runWorkflow": {"a": {"status": "completed", "output": {"mailed": 1}}, "b": {"status": "error", "error": "RunBusyError"}, "seen": [{"charge": 1}, {"mail": 1}]},
  "C1 wf.runResumable": {"a": {"status": "completed", "output": {"mailed": 1}}, "b": {"status": "error", "error": "RunBusyError"}, "seen": [{"charge": 1}, {"mail": 1}]},
  "C2 critical": {"r1": {"status": "suspended"}, "r2": {"status": "completed", "output": {"charged": 500}}, "r3": {"status": "error", "error": "RunInputMismatchError"}},
  "C2 workKey": {"r1": {"status": "suspended"}, "r2": {"status": "completed", "output": {"charged": 500}}, "r3": {"status": "error", "error": "RunInputMismatchError"}},
  "C3 gnl.runWorkflow canceled at a gate after a recorded step": {"r1": {"status": "suspended"}, "r2": {"status": "error", "error": "RunCanceledError"}, "seen": [{"s1": 1}]},
  "C3 gnl.runWorkflow canceled at a gate that is the first step": {"r1": {"status": "suspended"}, "r2": {"status": "error", "error": "RunCanceledError"}, "seen": []},
  "C3 gnl.runWorkflow failed in its second step, then canceled": {"r1": {"status": "error", "error": "Error"}, "r2": {"status": "error", "error": "Error"}, "seen": [{"s1": 1}, {"s2": 1}, {"s2": 1}]},
  "C3 wf.runResumable canceled at a gate after a recorded step": {"r1": {"status": "suspended"}, "r2": {"status": "error", "error": "RunCanceledError"}, "seen": [{"s1": 1}]},
  "C3 wf.runResumable canceled at a gate that is the first step": {"r1": {"status": "suspended"}, "r2": {"status": "error", "error": "RunCanceledError"}, "seen": []},
  "C3 wf.runResumable failed in its second step, then canceled": {"r1": {"status": "error", "error": "Error"}, "r2": {"status": "error", "error": "Error"}, "seen": [{"s1": 1}, {"s2": 1}, {"s2": 1}]},
  "C4 gnl.runWorkflow": {"r1": {"status": "completed", "output": {"charged": 1}}, "r2": {"status": "completed", "output": {"charged": 1}}, "seen": [{"charge": 1}, {"validate": 2}]},
  "C4 wf.runResumable": {"r1": {"status": "completed", "output": {"charged": 1}}, "r2": {"status": "completed", "output": {"charged": 1}}, "seen": [{"charge": 1}, {"validate": 2}]},
  "C5 a plain { build, run }": {"r1": {"status": "completed", "output": {"got": {"v": 1}}}, "r2": {"status": "completed", "output": {"got": {"v": 2}}}, "seen": [{"v": 1}, {"v": 2}]},
  "C5 its own runResumable, no engine step records": {"r1": {"status": "completed", "output": {"got": {"v": 1}}}, "r2": {"status": "completed", "output": {"got": {"v": 2}}}, "seen": [{"v": 1}, {"v": 2}]},
  "C5 the countingWorkflow shape (replays its one step from the journal)": {"r1": {"status": "completed", "output": {"done": true, "input": {"v": 1}}}, "r2": {"status": "completed", "output": {"done": true, "input": {"v": 1}}}, "seen": [{"v": 1}]},
  "PROC registry": {"r1": {"mailed": 1}, "r2": "ERR RunBusyError", "seen": [{"charge": 1}, {"mail": 1}]},
  "PROC standalone": {"r1": {"mailed": 1}, "r2": "ERR RunBusyError", "seen": [{"charge": 1}, {"mail": 1}]},
  "V9 gnl.runWorkflow": {"r": {"status": "completed", "output": {"status": "completed", "output": {"c": 1}}}, "seen": [{"child": 1}]},
  "V9 wf.runResumable": {"r": {"status": "completed", "output": {"status": "completed", "output": {"c": 1}}}, "seen": [{"child": 1}]},
};
const pin = (key: string, got: unknown) => { if (key in BASE) expect(got, `UNCHANGED behaviour: as on the base (${key})`).toEqual(BASE[key]); };

// ── B86 ────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe.each(STORES)('K-7b B86: the sentence is chosen from a read made BEFORE the call — %s', (store, make) => {
  for (const door of DOORS) {
    it(`${door}: two calls overlapping, other input — the second is refused as busy, never told "returns its recorded output"`, async () => {
      const j = make(); const id = `k7b14-c1-${unique()}`; const seen: unknown[] = [];
      const wf = workflow<any>()
        .then(step('charge', async (i: any) => { seen.push({ charge: i.v }); await sleep(i.delay); return { charged: i.v }; }))
        .then(step('mail', async (i: any) => { seen.push({ mail: i.charged }); return { mailed: i.charged }; }));
      const gnl = createGnl({ journal: j, workflows: { wf } as never });
      const call = (input: any) => (door === 'gnl.runWorkflow' ? gnl.runWorkflow('wf', input, { runId: id } as never) : wf.runResumable(input, { runId: id, journal: j }));
      const pA = settle(call({ v: 1, delay: 50 }));
      // B starts once A is inside its first step (its run is recorded on the store), however long A's cold start took.
      for (const t0 = Date.now(); seen.length === 0 && Date.now() - t0 < 10_000;) await sleep(1);
      expect(seen, 'precondition: A is inside its step when B starts').toEqual([{ charge: 1 }]);
      const pB = settle(call({ v: 2, delay: 300 }));
      const [a, b] = await Promise.all([pA, pB]);
      const said = w.about(id); w.restore();
      say('C1', { store, door, a, b, seen });
      pin(`C1 ${door}`, { a, b, seen });
      // 0.20: the overlapping call is refused as busy before its input is looked at; it runs nothing, so no sentence about the input
      expect(b).toEqual({ status: 'error', error: 'RunBusyError' });
      expect(said.some((x) => /\breturns its recorded output\b/i.test(x)), 'never told "returns its recorded output"').toBe(false);
    });

    it(`${door}: a finished run whose definition gained a first step, other input — not "returns its recorded output"`, async () => {
      const j = make(); const id = `k7b14-c4-${unique()}`; const seen: unknown[] = [];
      const v1 = workflow<any>().then(step('charge', async (i: any) => { seen.push({ charge: i.v }); return { charged: i.v }; }));
      const v2 = workflow<any>().then(step('validate', async (i: any) => { seen.push({ validate: i.v }); return i; })).then(step('charge', async (i: any) => { seen.push({ charge: i.v }); return { charged: i.v }; }));
      const g1 = createGnl({ journal: j, workflows: { wf: v1 } as never }); const g2 = createGnl({ journal: j, workflows: { wf: v2 } as never });
      const r1 = await settle(door === 'gnl.runWorkflow' ? g1.runWorkflow('wf', { v: 1 }, { runId: id } as never) : v1.runResumable({ v: 1 }, { runId: id, journal: j }));
      w.clear();
      const r2 = await settle(door === 'gnl.runWorkflow' ? g2.runWorkflow('wf', { v: 2 }, { runId: id } as never) : v2.runResumable({ v: 2 }, { runId: id, journal: j }));
      const said = w.about(id); w.restore();
      say('C4', { store, door, r1, r2, seen });
      pin(`C4 ${door}`, { r1, r2, seen });
      expect(said.length).toBe(1);
      expect(said[0], 'B86: the step `validate` ran with the new input; the run is not told "no step runs again"').not.toMatch(/\breturns its recorded output\b|\bno step runs again\b/i);
      expectNotFinishedSentence(said[0]!, id);
    });
  }

  it('gnl.runWorkflow: a finished run, other input — output unchanged, warned once with the B75 sentence (B93)', async () => {
    const j = make(); const id = `k7b14-done-${unique()}`;
    const gnl = createGnl({ journal: j, workflows: { wf: workflow<any>().then(step('a', async (i: any) => ({ got: i.v }))) } as never });
    await gnl.runWorkflow('wf', { v: 1 }, { runId: id } as never);
    const r2 = await settle(gnl.runWorkflow('wf', { v: 2 }, { runId: id } as never));
    expect(r2, 'UNCHANGED: the recorded output').toEqual({ status: 'completed', output: { got: 1 } });
    const said = w.about(id);
    expect(said.length, 'warned once').toBe(1);
    expectNotFinishedSentence(said[0]!, id);
    expect(said[0]).not.toMatch(/\breturns its recorded output\b/i);
  });
});

function proc(env: Record<string, string>): Promise<{ output?: unknown; warnings?: string[]; raw: string }> {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, ['--import', 'tsx', join(HERE, 'k7b14', 'wf-overlap-proc.ts')], { env: { ...process.env, ...env }, cwd: join(HERE, '..') });
    let out = ''; c.stdout.on('data', (d) => { out += String(d); }); c.stderr.on('data', (d) => { out += String(d); });
    c.on('error', reject);
    c.on('exit', () => { const last = out.trim().split('\n').filter((l) => l.startsWith('{')).pop(); resolve({ ...(last ? JSON.parse(last) : {}), raw: out.slice(-400) }); });
  });
}
describe('K-7b B86: two PROCESSES on one SQLite file overlap on one runId with other input', () => {
  for (const door of ['registry', 'standalone'] as const) {
    it(`${door}: the second process is refused as busy, never told "returns its recorded output"`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'k7b14-proc-')); dirs.push(dir);
      const id = `k7b14-p-${door}`; const SEEN = join(dir, 'seen.jsonl');
      const env = { FILE: join(dir, 'w.db'), SEEN, RUN_ID: id, DOOR: door };
      const p1 = proc({ ...env, V: '1', DELAY: '1500' });
      await sleep(800);
      const p2 = proc({ ...env, V: '2', DELAY: '3000' });
      const [r1, r2] = await Promise.all([p1, p2]);
      const seen = existsSync(SEEN) ? readFileSync(SEEN, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
      say('PROC', { door, r1: r1.output, r2: r2.output, seen, w1: r1.warnings?.length, w2: r2.warnings });
      pin(`PROC ${door}`, { r1: r1.output, r2: r2.output, seen });
      expect(r1.warnings, `the first process is not warned (${r1.raw})`).toEqual([]);
      expect(r2.output, `the second process is refused as busy (${r2.raw})`).toBe('ERR RunBusyError');
      expect((r2.warnings ?? []).some((x) => /\breturns its recorded output\b/i.test(x)), 'never told "returns its recorded output"').toBe(false);
    }, 60_000);
  }
});

// ── B87 ────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe.each(STORES)('K-7b B87: a resume that brings input is compared on the workKey path and under critical — %s', (store, make) => {
  for (const kind of ['workKey', 'critical'] as const) {
    it(`${kind}: suspended, resumed with { amount: 500 } — one warning; the resume uses the new input as on the base; other input without a resume is still refused`, async () => {
      const j = make();
      const wf = workflow<any>().then(step('ask', async (i: any, ctx: any) => { const ok = ctx?.resumeData ? await ctx.resumeData('ok') : undefined; if (ok === undefined) suspendWorkflow('ok', { amount: i.amount }); return { charged: i.amount }; }));
      const gnl = createGnl({ journal: j, workflows: { wf } as never, ...(kind === 'critical' ? { preset: 'critical' } : {}) } as never);
      const tag = unique();
      const o = kind === 'workKey' ? { workKey: `pay-${tag}`, workScope: 'org', context: { __gnl_orgId: `org-${tag}` } } : { runId: `k7b14-crit-${tag}` };
      const r1 = await settle(gnl.runWorkflow('wf', { amount: 5 }, o as never));
      const r2 = await settle(gnl.runWorkflow('wf', { amount: 500 }, { ...o, resume: { ok: true } } as never));
      const afterResume = w.k7b().length;
      const r3 = await settle(gnl.runWorkflow('wf', { amount: 7 }, o as never));
      const total = w.k7b().length; w.restore();
      say('C2', { store, kind, r1, r2, r3, afterResume, total });
      pin(`C2 ${kind}`, { r1, r2, r3 });
      expect(afterResume, 'B87: the resume brought other input — warned once').toBe(1);
      expect(total, 'B71: the refused call (other input, no resume) adds no warning').toBe(1);
    });
  }
});

// ── B88 / B91 V5 ───────────────────────────────────────────────────────────────────────────────────────────────────
describe.each(STORES)("K-7b B88 / V5: a workflow that is not the engine's gets B82's sentence — %s", (store, make) => {
  const SHAPES: Array<[string, (seen: unknown[]) => any]> = [
    ['its own runResumable, no engine step records', (seen) => ({ build: () => [{ id: 'x' }], run: async (i: any) => { seen.push(i); return { got: i }; }, runResumable: async (i: any) => { seen.push(i); return { status: 'completed', output: { got: i } }; } })],
    ['a plain { build, run }', (seen) => ({ build: () => [{ id: 'echo' }], run: async (i: any) => { seen.push(i); return { got: i }; } })],
    // A workflow that keeps its own record of its one step (here a map of its own; the Journal has no key-value port any more) and replays it.
    ['the countingWorkflow shape (replays its one step from the journal)', (seen) => { const own = new Map<string, unknown>(); return { build: () => [{ id: 'only' }], run: async (input: unknown, ctx: any) => { const key = `${ctx.runId}:wf:only`; if (own.has(key)) return own.get(key); seen.push(input); const o = { done: true, input }; own.set(key, o); return o; } }; }],
  ];
  for (const [label, build] of SHAPES) {
    it(`${label}: other input — "receives the new input and decides itself"`, async () => {
      const j = make(); const id = `k7b14-plain-${unique()}`; const seen: unknown[] = [];
      const gnl = createGnl({ journal: j, workflows: { wf: build(seen) } as never });
      const r1 = await settle(gnl.runWorkflow('wf', { v: 1 }, { runId: id } as never));
      const r2 = await settle(gnl.runWorkflow('wf', { v: 2 }, { runId: id } as never));
      const said = w.about(id); w.restore();
      say('C5', { store, label, r1, r2, seen });
      pin(`C5 ${label}`, { r1, r2, seen });
      expect(said.length).toBe(1);
      expectPlainSentence(said[0]!, id);
    });
  }
});

// ── B89 ────────────────────────────────────────────────────────────────────────────────────────────────────────────
describe.each(STORES)('K-7b B89: a run a cancel was asked for, called again with other input — %s', (store, make) => {
  const FAILED: [string, (seen: unknown[]) => any, any] =
    ['failed in its second step, then canceled', (seen) => workflow<any>().then(step('s1', async (i: any) => { seen.push({ s1: i.v }); return i; })).then(step('s2', async (i: any) => { seen.push({ s2: i.v }); if (i.fail) throw new Error('boom'); return i; })), { v: 1, fail: true }];
  const AT_A_GATE: Array<[string, (seen: unknown[]) => any, any]> = [
    ['canceled at a gate after a recorded step', (seen) => workflow<any>().then(step('s1', async (i: any) => { seen.push({ s1: i.v }); return i; })).then(waitForResume('gate')), { v: 1 }],
    ['canceled at a gate that is the first step', (seen) => workflow<any>().then(waitForResume('gate')).then(step('s2', async (i: any) => { seen.push({ s2: i?.v }); return i; })), { v: 1 }],
  ];
  /** Runs it once, cancels it, calls it again with other input. */
  const again = async (door: (typeof DOORS)[number], [label, build, first]: typeof FAILED) => {
    const j = make(); const id = `k7b14-cancel-${unique()}`; const seen: unknown[] = [];
    const wf = build(seen); const gnl = createGnl({ journal: j, workflows: { wf } as never });
    const call = (input: any) => (door === 'gnl.runWorkflow' ? gnl.runWorkflow('wf', input, { runId: id } as never) : wf.runResumable(input, { runId: id, journal: j }));
    const r1 = await settle(call(first));
    await cancelWorkflowRun(j, id, 'operator');
    const before = seen.length;
    const r2 = await settle(call({ v: 2 }));
    const said = w.about(id); w.restore();
    say('C3', { store, door, label, r1, r2, seen });
    pin(`C3 ${door} ${label}`, { r1, r2, seen });
    return { r2, said, id, ran: seen.slice(before) };
  };
  for (const door of DOORS) {
    it(`${door}: ${FAILED[0]} — the cancel changed nothing: a new attempt goes on from the failed step, warned once with the ordinary sentence`, async () => {
      const { r2, said, id, ran } = await again(door, FAILED);
      expect(r2.status, 'the new attempt failed as the first did, on the recorded output of s1').toBe('error');
      expect(r2.error, 'not a canceled run').not.toBe('RunCanceledError');
      expect(ran, 'only the step that had not completed ran, on the recorded output of the one before it').toEqual([{ s2: 1 }]);
      expect(said.length).toBe(1);
      expectNotFinishedSentence(said[0]!, id);
      expect(said[0], 'nothing says the run was canceled').not.toMatch(/\bwas canceled\b/i);
    });
    for (const shape of AT_A_GATE) {
      it(`${door}: ${shape[0]} — refused as canceled, no step runs, no word about the input`, async () => {
        const { r2, said, ran } = await again(door, shape);
        expect(r2, 'refused: the run was canceled').toEqual({ status: 'error', error: 'RunCanceledError' });
        expect(ran, 'no step ran for the new input').toEqual([]);
        expect(said, 'the refusal is the answer: no warning about the input beside it').toEqual([]);
      });
    }
  }
});

// ── B91 V9 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
describe.each(STORES)('K-7b B91 V9: the "already compared" mark never reaches a child started from a step — %s', (store, make) => {
  for (const door of DOORS) {
    it(`${door}: a step starts a child run (its own id, the step's context spread) with input other than the child's recorded one — the CHILD is warned once; the parent is not`, async () => {
      const j = make(); const tag = unique(); const pid = `k7b14-par-${tag}`; const cid = `k7b14-child-${tag}`; const seen: unknown[] = [];
      const child = workflow<any>().then(step('cstep', async (i: any) => { seen.push({ child: i.c }); return { c: i.c }; }));
      await child.runResumable({ c: 1 }, { runId: cid, journal: j });
      w.clear();
      const parent = workflow<any>().then(step('spawn', async (i: any, ctx: any) => child.runResumable({ c: i.v }, { ...ctx, runId: cid })));
      const gnl = createGnl({ journal: j, workflows: { parent } as never });
      const r = await settle(door === 'gnl.runWorkflow' ? gnl.runWorkflow('parent', { v: 2 }, { runId: pid } as never) : parent.runResumable({ v: 2 }, { runId: pid, journal: j }));
      const toChild = w.about(cid); const toParent = w.about(pid); w.restore();
      say('V9', { store, door, r, seen, toChild: toChild.length, toParent: toParent.length });
      pin(`V9 ${door}`, { r, seen });
      expect(toParent, 'a first start of the parent is never warned').toEqual([]);
      expect(toChild.length, 'B59/B91: the child compares its own input (the parent\'s mark is not in the step context)').toBe(1);
    });
  }
});
