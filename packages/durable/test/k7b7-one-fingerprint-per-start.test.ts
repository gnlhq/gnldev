// K-7b ruling B83 (restates B52/B54 against the base): a start makes NO MORE fingerprint computations than the base
// (2cf7b992) makes on the same path — counted, not timed.
//
// How it counts (k7b13/hash-count.ts). Every SHA-256 computation whose input carries THIS start's marker (a string unique
// to the content sent with that start) counts once, whoever asks for it: the base and the tip fingerprint through
// different helpers (`argsHash`, `rawInputFingerprint`, `contentFingerprint`), all ending in `createHash('sha256')`, so
// one counter reads both the same. It also counts the model step's own replay-key hash of the prompt — on both sides.
//
// The base's counts (MEASURED, `.impl/t-k7b13-probe-base.log` in impl-018/t-k7b; tip a3c1741d in `.impl/t-k7b13-probe-tip.log`):
//   runDurable      fresh 2, same 2, other 1   (tip 2 / 2 / 1)
//   gnl.run         fresh 3, same 1, other 1   (tip 2 / 1 / 1)
//   gnl.runWorkflow fresh 0, same 0, other 0   (tip 1 / 1 / 1) — the base never fingerprints a raw-id workflow start
//   standalone wf.run 0 / 0 / 0                (tip 1 / 1 / 1) — nor a standalone one
// Where the base makes none (it compares nothing there), the bound is ONE: the comparison B37/B10 asks for needs one
// fingerprint, and B52 allowed exactly one (question 37 in k7b-testler.md "11. tur").
// Queue jobs: `packages/queue/test/k7b7-one-fingerprint-per-enqueue`.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { InMemoryStorage, toJournal } from '../src/index.js';
import { runDurable } from '../src/run.js';
import { createGnl } from '../src/registry.js';
import { workflow, step } from '@gnldev/workflow';
import { createMockModel, finalTextResult } from './mock.js';
import { captureWarnings } from './k7b2/warnings.js';
import { installHashCounter, hashesOf } from './k7b13/hash-count.js';

let off: () => void;
beforeAll(() => { off = installHashCounter(); });
afterAll(() => off());
let w: ReturnType<typeof captureWarnings>;
beforeEach(() => { w = captureWarnings(); });
afterEach(() => { w.restore(); });
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const model = () => createMockModel(async () => finalTextResult('ANSWER'));
type Three = { fresh: number; same: number; other: number };
export const BASE: Record<string, Three> = {
  runDurable: { fresh: 2, same: 2, other: 1 },
  'gnl.run': { fresh: 3, same: 1, other: 1 },
  'gnl.runWorkflow': { fresh: 0, same: 0, other: 0 },
  'wf.run': { fresh: 0, same: 0, other: 0 },
};
const bound = (n: number) => Math.max(n, 1);
async function three(start: (m: string) => Promise<unknown>): Promise<{ n: Three; by: unknown }> {
  const A = `K7B7-MARK-A-${unique()}`; const B = `K7B7-MARK-B-${unique()}`;
  const f = await hashesOf(A, () => start(A)); const s = await hashesOf(A, () => start(A)); const o = await hashesOf(B, () => start(B));
  return { n: { fresh: f.n, same: s.n, other: o.n }, by: { fresh: f.by, same: s.by, other: o.by } };
}
function expectAtMostBase(path: string, got: { n: Three; by: unknown }): void {
  process.stdout.write(`K7B7-COUNT ${JSON.stringify({ path, ...got })}\n`);
  for (const k of ['fresh', 'same', 'other'] as const)
    expect(got.n[k], `B83: ${path} ${k} — no more fingerprint computations than the base (${BASE[path]![k]}${BASE[path]![k] === 0 ? '; bound 1' : ''}); by ${JSON.stringify((got.by as Record<string, unknown>)[k])}`).toBeLessThanOrEqual(bound(BASE[path]![k]));
}

describe('K-7b B83: no more fingerprints per start than the base — agent runs', () => {
  for (const door of ['runDurable', 'gnl.run'] as const) {
    it(`${door}: fresh, again with the same input, again with other input`, async () => {
      const j = toJournal(new InMemoryStorage().runs); const id = `k7b7-a-${door}-${unique()}`;
      const gnl = createGnl({ journal: j, agents: { a: { model: model() as never, maxSteps: 4 } } });
      expectAtMostBase(door, await three((m) => (door === 'runDurable' ? runDurable({ journal: j, model: model(), runId: id, prompt: m } as never) : gnl.run('a', { runId: id, prompt: m } as never))));
    });
  }
});

describe('K-7b B83: no more fingerprints per start than the base — workflow runs', () => {
  const wf = () => workflow<any>().then(step('s', async (x: any) => ({ ok: true, n: x.n })));
  it('gnl.runWorkflow: fresh, same input, other input', async () => {
    const j = toJournal(new InMemoryStorage().runs); const id = `k7b7-w-${unique()}`;
    const gnl = createGnl({ journal: j, workflows: { wf: wf() } as never });
    expectAtMostBase('gnl.runWorkflow', await three((m) => gnl.runWorkflow('wf', { n: 1, mark: m }, { runId: id } as never)));
  });
  it('standalone wf.run: fresh, same input, other input', async () => {
    const j = toJournal(new InMemoryStorage().runs); const id = `k7b7-ws-${unique()}`; const flow = wf();
    expectAtMostBase('wf.run', await three((m) => flow.run({ n: 1, mark: m }, { runId: id, journal: j as never })));
  });
});
