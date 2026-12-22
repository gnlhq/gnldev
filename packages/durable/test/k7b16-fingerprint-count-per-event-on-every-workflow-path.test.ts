// K-7b ruling B100 (12th pass): fingerprint computations PER EVENT on every workflow path, counted — not timed.
//
// Paths:  raw id (`runId`), `workKey` (+ workScope), `critical` preset (`runId`).
// Events: fresh start; same-input repeat; different-input repeat; resume with no input; resume with the same input;
//         resume with other input. Each event runs on its own run, prepared outside the count.
//
// What counts: every SHA-256 computation made on behalf of `argsHash`, `contentFingerprint` or `rawInputFingerprint`
// (the function that calls `createHash`, read from the stack) while the event runs. The workKey -> run id digest and the
// birth-record plumbing are not fingerprints and are not counted. No marker is used, so a resume that brings no input
// is counted too.
//
// Bound (B102, replacing B100's "exactly 2"): a FRESH `critical` / `workKey` start makes <= 1 for PLAIN input (the one
// argsHash pass also says whether the input is plain) and exactly 2 for NON-PLAIN input (a Date, a Map: a second digest
// of the input's JSON form for the birth record); every other cell is <= the base's count — where the base makes none
// (it compares nothing there) the bound is ONE (B85: the price the product owner accepted).
//
// BASE (MEASURED): this same harness (this file, copied unchanged) run against 2cf7b992 in a detached worktree with its
// own install and build; the numbers below are the `B100-COUNT` lines it printed. The assertion is skipped on the base.
import { describe, it, expect, afterAll, beforeAll, beforeEach, afterEach } from 'vitest';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { workflow, step, suspendWorkflow } from '@gnldev/workflow';
import { InMemoryStorage, toJournal } from '../src/index.js';
import { createGnl } from '../src/registry.js';

const require = createRequire(import.meta.url);
const crypto = require('node:crypto') as typeof import('node:crypto');
const real = crypto.createHash;
const FINGERPRINTERS = /^(?:\w+\.)*(argsHash|contentFingerprint|rawInputFingerprint)$/;
const state = { on: false, by: {} as Record<string, number> };
function asker(): string {
  for (const l of (new Error().stack ?? '').split('\n').slice(2)) {
    const m = /at (?:async )?([\w$.<>]+) \(/.exec(l);
    if (m && !/^(wrapped|createHash|Hash)/.test(m[1]!) && !/\.(createHash|wrapped)$/.test(m[1]!)) return m[1]!;
  }
  return '?';
}
let off = () => {};
beforeAll(() => {
  (crypto as { createHash: unknown }).createHash = function wrapped(this: unknown, ...a: Parameters<typeof real>) {
    if (state.on) { const f = FINGERPRINTERS.exec(asker()); if (f) state.by[f[1]!] = (state.by[f[1]!] ?? 0) + 1; }
    return real.apply(this, a);
  };
  syncBuiltinESMExports();
  off = () => { (crypto as { createHash: unknown }).createHash = real; syncBuiltinESMExports(); };
});
afterAll(() => off());
const warn = console.warn; const logs: string[] = [];
beforeEach(() => { console.warn = (...a: unknown[]) => { logs.push(a.join(' ')); }; });
afterEach(() => { console.warn = warn; });

async function counted(fn: () => Promise<unknown>): Promise<{ n: number; by: Record<string, number> }> {
  state.by = {}; state.on = true;
  try { await fn().catch(() => undefined); } finally { state.on = false; }
  return { n: Object.values(state.by).reduce((a, b) => a + b, 0), by: { ...state.by } };
}
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const PATHS = ['raw id', 'workKey', 'critical'] as const;
type Path = (typeof PATHS)[number];
const EVENTS = ['fresh', 'same', 'other', 'resume-none', 'resume-same', 'resume-other'] as const;
type Ev = (typeof EVENTS)[number];

// BASE (2cf7b992), measured with this harness; see the header.
const BASE: Record<Path, Record<Ev, number>> = {
  'raw id':   { fresh: 0, same: 0, other: 0, 'resume-none': 0, 'resume-same': 0, 'resume-other': 0 },
  workKey:    { fresh: 1, same: 1, other: 1, 'resume-none': 1, 'resume-same': 1, 'resume-other': 1 },
  critical:   { fresh: 1, same: 1, other: 1, 'resume-none': 1, 'resume-same': 1, 'resume-other': 1 },
};
const ON_BASE = process.env.B100_ON_BASE === '1';

const done = () => workflow<any>().then(step('s', async (x: any) => ({ ok: true, n: x?.n })));
const ask = () => workflow<any>().then(step('ask', async (i: any, ctx: any) => {
  const ok = ctx?.resumeData ? await ctx.resumeData('ok') : undefined;
  if (ok === undefined) suspendWorkflow('ok', { n: i?.n });
  return { charged: i?.n };
}));
const input = (n: number) => ({ n, pad: 'x'.repeat(100) });

function opts(path: Path, tag: string): Record<string, unknown> {
  if (path === 'workKey') return { workKey: `k7b16-${tag}`, workScope: 'org', context: { __gnl_orgId: `org-${tag}` } };
  return { runId: `k7b16-${path === 'critical' ? 'c' : 'r'}-${tag}` };
}
function gnlFor(path: Path) {
  const j = toJournal(new InMemoryStorage().runs);
  return createGnl({ journal: j, workflows: { done: done(), ask: ask() } as never, ...(path === 'critical' ? { preset: 'critical' } : {}) } as never);
}

const nonPlain = (n: number) => ({ n, at: new Date(0) });
const nonPlainMap = (n: number) => ({ n, m: new Map([['k', n]]) });
async function measure(path: Path, ev: Ev, mk: (n: number) => unknown = input) {
  const input = mk;
  const gnl = gnlFor(path); const o = opts(path, unique());
  const run = (name: string, i: unknown, extra: Record<string, unknown> = {}) => gnl.runWorkflow(name, i as never, { ...o, ...extra } as never);
  if (ev === 'fresh') return counted(() => run('done', input(1)));
  if (ev === 'same' || ev === 'other') {
    await run('done', input(1));
    return counted(() => run('done', input(ev === 'same' ? 1 : 2)));
  }
  await run('ask', input(1)); // suspends
  const i = ev === 'resume-none' ? undefined : input(ev === 'resume-same' ? 1 : 2);
  return counted(() => run('ask', i, { resume: { ok: true } }));
}

describe('K-7b B100: fingerprint computations per event, on every workflow path', () => {
  for (const path of PATHS) for (const ev of EVENTS) {
    it(`${path} / ${ev}`, async () => {
      const got = await measure(path, ev);
      process.stdout.write(`B100-COUNT ${JSON.stringify({ path, ev, n: got.n, by: got.by })}\n`);
      if (ON_BASE) return;
      const base = BASE[path][ev];
      if (ev === 'fresh' && path !== 'raw id') {
        expect(got.n, `B102: a fresh ${path} start with plain input makes at most 1; by ${JSON.stringify(got.by)}`).toBeLessThanOrEqual(1);
      } else {
        // B85: where the base makes none the bound is one.
        expect(got.n, `B100: ${path}/${ev} makes no more than the base (${base}${base === 0 ? '; bound 1' : ''}); by ${JSON.stringify(got.by)}`).toBeLessThanOrEqual(Math.max(base, 1));
      }
    });
  }
});

describe('K-7b B102: a fresh critical / workKey start with NON-PLAIN input makes exactly 2', () => {
  for (const path of ['workKey', 'critical'] as const) {
    for (const [what, mk] of [['Date', nonPlain], ['Map', nonPlainMap]] as const) {
      it(`${path} / fresh / ${what}`, async () => {
        const got = await measure(path, 'fresh', mk);
        process.stdout.write(`B102-COUNT ${JSON.stringify({ path, what, n: got.n, by: got.by })}\n`);
        if (ON_BASE) return;
        expect(got.n, `B102: non-plain input (${what}) on a fresh ${path} start: argsHash + the JSON-form digest = 2; by ${JSON.stringify(got.by)}`).toBe(2);
      });
    }
  }
});

// K-7b B110 (round 15): a RESUME that brings input to a run STARTED with non-plain input takes the base's `argsHash` as the
// base does (so an undigestible input is refused the same way) and, because the record keeps the JSON-form `inputHash`, the
// JSON fingerprint too: exactly ONE over the base's count, on that event only. Every other resume cell above stays <= base.
describe('K-7b B110: a resume with input on a run started with a Date makes the base\'s one digest plus one', () => {
  for (const path of ['workKey', 'critical'] as const) {
    for (const ev of ['resume-same', 'resume-other'] as const) {
      it(`${path} / ${ev} / started with a Date`, async () => {
        const got = await measure(path, ev, nonPlain);
        process.stdout.write(`B110-COUNT ${JSON.stringify({ path, ev, n: got.n, by: got.by })}\n`);
        if (ON_BASE) return;
        expect(got.n, `B110: base ${BASE[path][ev]} + 1; by ${JSON.stringify(got.by)}`).toBe(BASE[path][ev] + 1);
      });
    }
    it(`${path} / resume-none / started with a Date: no input, no digest beyond the base's`, async () => {
      const got = await measure(path, 'resume-none', nonPlain);
      process.stdout.write(`B110-COUNT ${JSON.stringify({ path, ev: 'resume-none', n: got.n, by: got.by })}\n`);
      if (ON_BASE) return;
      expect(got.n, `by ${JSON.stringify(got.by)}`).toBeLessThanOrEqual(BASE[path]['resume-none']);
    });
  }
});
