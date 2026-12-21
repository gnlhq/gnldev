// K-7b round 6 — workflow runs, and the agent start's warning being best effort.
//
// B36: a FIRST start never warns — a workflow whose second step is another workflow (`asStep`) included: the
//      sub-workflow runs under the parent's run id with the previous step's output as its input, which is not a
//      second start. Doors: standalone `wf.run`, `gnl.runWorkflow`. (Base: silent. Tip 6f91f529: warns.)
// B37: the fingerprint is computed ONCE per start. Time of a fresh start and of a repeat with 1 MB and 11 MB input,
//      compared with the base (see BASE_MS and how the margin is chosen, below).
// B38: input that cannot be fingerprinted (a cycle, a function) starts exactly as on the base and is never warned
//      about. (Base: runs. Tip: TypeError at the start.)
// B39: the content is compared as the store keeps it (serialised): a Date and its ISO string are the same input.
// B40: a `console.warn` that throws never fails an agent start or a workflow start.
// B42 M6, REVISED by B77: a workflow resume that brings ANOTHER input carries content — it is compared and warned about
// once (behaviour unchanged); a resume with no input or the same input is not (k7b-workflow-same-id-different-input-warns).
// The real-mismatch cell (a workflow with `asStep`, run again with other input: warned once) keeps the rule honest.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { workflow, step, asStep, waitForResume } from '@gnldev/workflow';
import { InMemoryStorage, toJournal } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { createGnl } from '../src/registry.js';
import { runDurable } from '../src/run.js';
import { argsHash } from '../src/hash.js';
import { createMockModel, finalTextResult } from './mock.js';
import { captureWarnings, type Captured } from './k7b2/warnings.js';

let w: Captured;
const ends: Array<() => unknown> = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });

const STORES: Array<[string, () => any]> = [
  ['in-memory', () => toJournal(new InMemoryStorage().runs)],
  ['sqlite', () => { const s = new SqliteStorage(':memory:'); ends.push(() => s.close()); return toJournal(s.runs); }],
];
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const outcome = (p: Promise<unknown>) => p.then((out) => ({ ok: true as const, out }), (e: { name?: string; message?: string }) => ({ ok: false as const, err: `${e?.name}: ${e?.message?.slice(0, 120)}` }));

describe.each(STORES)('K-7b B36: a first workflow start never warns — %s', (_s, make) => {
  const build = () => {
    const child = workflow<any>().then(step('c', async (x: any) => ({ child: x })));
    return workflow<any>().then(step('first', async (x: any) => ({ doubled: x.n * 2 }))).then(asStep('sub', child));
  };
  it('standalone wf.run: a workflow whose SECOND step is a sub-workflow (asStep), first start — no warning', async () => {
    const j = make(); const id = `k7b6-as-${unique()}`;
    expect(await build().run({ n: 1 }, { runId: id, journal: j })).toEqual({ child: { doubled: 2 } });
    expect(w.k7b(), 'B36: a sub-workflow is a step of its parent, not a second start').toEqual([]);
  });
  it('gnl.runWorkflow: the same workflow, first start — no warning; the same input again — no warning', async () => {
    const j = make(); const id = `k7b6-asg-${unique()}`;
    const gnl = createGnl({ journal: j, workflows: { wf: build() } as never });
    expect((await gnl.runWorkflow('wf', { n: 1 }, { runId: id } as never)).output).toEqual({ child: { doubled: 2 } });
    expect((await gnl.runWorkflow('wf', { n: 1 }, { runId: id } as never)).output).toEqual({ child: { doubled: 2 } });
    expect(w.k7b()).toEqual([]);
  });
  it("gnl.runWorkflow under preset 'critical': the first start of the same workflow is not refused", async () => {
    const j = make(); const id = `k7b6-ascrit-${unique()}`;
    const gnl = createGnl({ journal: j, preset: 'critical', workflows: { wf: build() } as never } as never);
    const r = await outcome(gnl.runWorkflow('wf', { n: 1 }, { runId: id } as never));
    expect(r, 'B36: a first start is never refused').toMatchObject({ ok: true });
    expect(w.k7b()).toEqual([]);
  });
  it('SIBLING (still warned): the same asStep workflow started again with OTHER input — the recorded output, one warning', async () => {
    const j = make(); const id = `k7b6-asdiff-${unique()}`;
    const gnl = createGnl({ journal: j, workflows: { wf: build() } as never });
    await gnl.runWorkflow('wf', { n: 1 }, { runId: id } as never);
    w.clear();
    expect((await gnl.runWorkflow('wf', { n: 5 }, { runId: id } as never)).output).toEqual({ child: { doubled: 2 } });
    expect(w.about(id).length, 'a real second start with other input is still warned about').toBe(1);
  });

  // ── B38 ──
  for (const [label, input] of [
    ['a cyclic object', (() => { const o: any = { a: 1 }; o.self = o; return o; })()],
    ['a top-level function', () => 42],
    ['an object with a function field', { a: 1, f: () => 1 }],
  ] as const) {
    it(`B38: ${label} as input — gnl.runWorkflow and wf.run start as on the base, no warning (also when started again)`, async () => {
      const j = make();
      const wf = workflow<any>().then(step('s', async () => ({ ok: true })));
      const gnl = createGnl({ journal: j, workflows: { wf } as never });
      const id1 = `k7b6-nf-${unique()}`; const id2 = `k7b6-nfs-${unique()}`;
      expect(await outcome(gnl.runWorkflow('wf', input, { runId: id1 } as never)), 'B38: the base starts it').toMatchObject({ ok: true });
      expect(await outcome(gnl.runWorkflow('wf', input, { runId: id1 } as never))).toMatchObject({ ok: true });
      expect(await outcome(wf.run(input, { runId: id2, journal: j }))).toMatchObject({ ok: true, out: { ok: true } });
      expect(w.k7b(), 'B38: content that cannot be fingerprinted is never warned about').toEqual([]);
    });
  }

  // ── B39 ──
  it('B39: a Date, then its ISO string (a JSON door), then the Date again — the same input, no warning', async () => {
    const j = make(); const id = `k7b6-date-${unique()}`;
    const wf = workflow<any>().then(step('s', async (x: any) => ({ at: String(x.at) })));
    const gnl = createGnl({ journal: j, workflows: { wf } as never });
    const at = new Date('2026-11-15T10:00:00.000Z');
    await gnl.runWorkflow('wf', { at }, { runId: id } as never);
    await gnl.runWorkflow('wf', { at: at.toISOString() }, { runId: id } as never);
    await gnl.runWorkflow('wf', { at }, { runId: id } as never);
    expect(w.k7b(), 'B39: compared as the store keeps it').toEqual([]);
  });

  // ── B42 M6 ──
  it('M6 / B77: resuming a waiting workflow with a resume payload AND another input — one warning, behaviour unchanged', async () => {
    const j = make(); const id = `k7b6-resume-${unique()}`;
    const wf = workflow<any>().then(waitForResume('approve')).then(step('s', async (x: any) => ({ got: x })));
    const gnl = createGnl({ journal: j, workflows: { wf } as never });
    expect((await gnl.runWorkflow('wf', { n: 1 }, { runId: id } as never)).suspended).toBe(true);
    const r = await gnl.runWorkflow('wf', { n: 999 }, { runId: id, resume: { approve: 'yes' } } as never);
    expect(r.suspended).toBe(false);
    expect(w.about(id).length, 'B77: a workflow resume that brings other input carries content — warned once').toBe(1);
  });
});

// ── B40: a throwing console.warn is not an error ─────────────────────────────────────────────────────────────────
describe('K-7b B40: a console.warn that throws never fails a start', () => {
  const throwing = () => { const orig = console.warn; console.warn = () => { throw new Error('logger down'); }; return () => { console.warn = orig; }; };
  it('agent start: the second call with other input returns the recorded answer although the warning throws', async () => {
    const j = toJournal(new InMemoryStorage().runs); const id = `k7b6-tw-a-${unique()}`;
    const model = () => createMockModel(async () => finalTextResult('A1'));
    await runDurable({ journal: j, model: model(), runId: id, prompt: 'A' } as never);
    const back = throwing();
    try {
      const r = await outcome(runDurable({ journal: j, model: model(), runId: id, prompt: 'B' } as never).then((x) => x.text));
      expect(r, 'B40: best effort — the work goes on exactly as without the warning').toEqual({ ok: true, out: 'A1' });
    } finally { back(); }
  });
  it('workflow start (gnl.runWorkflow and wf.run): other input, the warning throws — the recorded output', async () => {
    const j = toJournal(new InMemoryStorage().runs);
    const wf = workflow<any>().then(step('s', async (x: any) => ({ n: x.n })));
    const gnl = createGnl({ journal: j, workflows: { wf } as never });
    const id1 = `k7b6-tw-w-${unique()}`; const id2 = `k7b6-tw-s-${unique()}`;
    await gnl.runWorkflow('wf', { n: 1 }, { runId: id1 } as never);
    await wf.run({ n: 1 }, { runId: id2, journal: j });
    const back = throwing();
    try {
      expect(await outcome(gnl.runWorkflow('wf', { n: 2 }, { runId: id1 } as never).then((r) => r.output))).toEqual({ ok: true, out: { n: 1 } });
      expect(await outcome(wf.run({ n: 2 }, { runId: id2, journal: j }))).toEqual({ ok: true, out: { n: 1 } });
    } finally { back(); }
  });
});

// ── B37: one fingerprint per start ───────────────────────────────────────────────────────────────────────────────
// How the bound is chosen (MEASURED, `.impl/t-k7b6-base-wf-cpu-1..3.log` in impl-018/t-k7b): on the base a start
// with a big input costs BASE_MS (median of 5; the spread over 3 runs is SPREAD_MS). The tip may add ONE
// fingerprint of the input, measured here on the same machine at the same moment (`argsHash`, median of 3: H).
// Bound: tip median ≤ BASE_MS + 1.5 × H + 3 × SPREAD_MS (minimum 20 ms). 1.5 × H separates "one fingerprint" from
// "two or more"; 3 × spread absorbs the base's own variance. Printed as K7B6-CPU for the verifier.
// Base, 3 runs × 5 starts (load ~2): 1 MB fresh medians 1/1/1 ms, repeat 0/0/0; 11 MB fresh 1/0/1 ms, repeat 0/0/0.
// One fingerprint on the same machine: 1 MB 26–39 ms, 11 MB 203–209 ms. Spread of the base medians: ≤ 1 ms.
const BASE_MS: Record<string, { fresh: number; repeat: number }> = { '1MB': { fresh: 1, repeat: 0 }, '11MB': { fresh: 1, repeat: 0 } };
const SPREAD_MS: Record<string, number> = { '1MB': 1, '11MB': 1 };
const bigInput = (mb: number) => ({ rows: Array.from({ length: Math.round(mb * 1024 * 1024 / 64) }, (_, i) => ({ i, text: `row-${i}-${'x'.repeat(40)}` })) });
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
describe('K-7b B37: the fingerprint is computed once per start', () => {
  for (const [label, mb] of [['1MB', 1], ['11MB', 11]] as const) {
    it(`${label} input: a fresh start and a repeat cost at most the base plus ONE fingerprint`, async () => {
      const input = bigInput(mb);
      const hs: number[] = [];
      for (let i = 0; i < 3; i++) { const t = performance.now(); argsHash(input); hs.push(performance.now() - t); }
      const H = median(hs);
      const wf = workflow<any>().then(step('s', async () => ({ ok: true })));
      const fresh: number[] = []; const repeat: number[] = [];
      for (let i = 0; i < 5; i++) {
        const j = toJournal(new InMemoryStorage().runs);
        const gnl = createGnl({ journal: j, workflows: { wf } as never });
        const id = `k7b6-cpu-${label}-${i}`;
        let t = performance.now(); await gnl.runWorkflow('wf', input, { runId: id } as never); fresh.push(performance.now() - t);
        t = performance.now(); await gnl.runWorkflow('wf', input, { runId: id } as never); repeat.push(performance.now() - t);
      }
      const got = { fresh: median(fresh), repeat: median(repeat) };
      w.restore();
      process.stdout.write(`K7B6-CPU ${JSON.stringify({ label, H: Math.round(H), fresh: fresh.map(Math.round), repeat: repeat.map(Math.round) })}\n`);
      const base = BASE_MS[label]!;
      const bound = (b: number) => b + 1.5 * H + Math.max(20, 3 * SPREAD_MS[label]!);
      expect(got.fresh, `B37 ${label} fresh: median ${Math.round(got.fresh)} ms; base ${base.fresh} ms, one fingerprint ${Math.round(H)} ms`).toBeLessThanOrEqual(bound(base.fresh));
      expect(got.repeat, `B37 ${label} repeat: median ${Math.round(got.repeat)} ms; base ${base.repeat} ms, one fingerprint ${Math.round(H)} ms`).toBeLessThanOrEqual(bound(base.repeat));
    }, 300_000);
  }
});
