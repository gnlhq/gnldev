// K-7b round 6 — workflow runs, and the agent start's warning being best effort.
//
// B36: a FIRST start never warns — a workflow whose second step is another workflow (`asStep`) included: the
//      sub-workflow runs under the parent's run id with the previous step's output as its input, which is not a
//      second start. Doors: standalone `wf.run`, `gnl.runWorkflow`. (Base: silent. Tip 6f91f529: warns.)
// B37: the fingerprint is computed ONCE per start, a fresh start and a repeat alike, with 1 MB and 11 MB input: the calls
//      that walk the input to fingerprint it are counted (see below).
// B38: input that cannot be fingerprinted (a cycle, a function) starts exactly as on the base and is never warned
//      about. (Base: runs. Tip: TypeError at the start.)
// B39: the content is compared as the store keeps it (serialised): a Date and its ISO string are the same input.
// B40: a `console.warn` that throws never fails an agent start or a workflow start.
// B42 M6, REVISED by B77: a workflow resume that brings ANOTHER input carries content — it is compared and warned about
// once (behaviour unchanged); a resume with no input or the same input is not (k7b-workflow-same-id-different-input-warns).
// The real-mismatch cell (a workflow with `asStep`, run again with other input: warned once) keeps the rule honest.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import { workflow, step, asStep, waitForResume } from '@gnldev/workflow';
import { InMemoryStorage, toJournal } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { createGnl } from '../src/registry.js';
import { runDurable } from '../src/run.js';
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
// Counted, not timed. A timed bound ("base + 1.5 × one fingerprint") cannot tell one fingerprint from two on a shared CI
// runner: there, among hundreds of test files running at once, one 11 MB fingerprint alone took 532 ms while a whole
// start took 235 ms. What is counted does not depend on the machine's load: every fingerprint of the input (`argsHash`,
// `contentFingerprint`) ends in ONE sha256 `update` with the input's whole serialised form, so the sha256 updates that
// take at least half that length are the fingerprints of the input. Counted on the Hash prototype, so it sees a digest
// from any module, whichever copy of it was loaded first.
const bigInput = (mb: number) => ({ rows: Array.from({ length: Math.round(mb * 1024 * 1024 / 64) }, (_, i) => ({ i, text: `row-${i}-${'x'.repeat(40)}` })) });
const countBigDigests = async (minLength: number, act: () => Promise<unknown>): Promise<number> => {
  const proto = Object.getPrototypeOf(createHash('sha256')) as { update: (d: unknown, ...r: unknown[]) => unknown };
  const update = proto.update;
  let n = 0;
  proto.update = function (this: unknown, d: unknown, ...r: unknown[]) {
    const len = typeof d === 'string' ? d.length : (d as { byteLength?: number } | null)?.byteLength ?? 0;
    if (len >= minLength) n++;
    return update.call(this, d, ...r);
  };
  try { await act(); } finally { proto.update = update; }
  return n;
};
describe('K-7b B37: the fingerprint is computed once per start', () => {
  for (const [label, mb] of [['1MB', 1], ['11MB', 11]] as const) {
    it(`${label} input: a fresh start and a repeat each fingerprint the input exactly once`, async () => {
      const input = bigInput(mb);
      const half = Math.floor(JSON.stringify(input).length / 2);
      const wf = workflow<any>().then(step('s', async () => ({ ok: true })));
      const gnl = createGnl({ journal: toJournal(new InMemoryStorage().runs), workflows: { wf } as never });
      const id = `k7b6-count-${label}-${unique()}`;
      const start = () => gnl.runWorkflow('wf', input, { runId: id } as never).then((r) => expect(r.output).toEqual({ ok: true }));
      expect(await countBigDigests(half, start), `B37 ${label}: a fresh start`).toBe(1);
      expect(await countBigDigests(half, start), `B37 ${label}: a repeat with the same input`).toBe(1);
      expect(w.k7b(), 'the same input twice is not warned about').toEqual([]);
    }, 300_000);
  }
});
