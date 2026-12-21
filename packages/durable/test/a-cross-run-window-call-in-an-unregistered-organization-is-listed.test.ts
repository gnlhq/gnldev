// AG4 (K-1 round 10; verifier finding G3; R20, AC7): a call the engine refuses as outcome-unknown is listed by
// `pendingWork` also when it lives under an organization prefix that is NOT registered — a cross-run window claim
// (`idempotencyWindow: 'cross-run'`, key `org:<org>:xrun:args-…`, under no run) included.
//
// The world (real Postgres, real processes): run A, through `withOrg(journal, 'acme')`, calls a side-effecting `pay`
// with the cross-run window; its process dies inside the body. The reader registers the store's liveness and looks
// twice, 6.5 s apart (past the grace a dead holder is given), as `gnl pending` would. Then A's continuation and B (the
// same work from another run) are refused with the outcome-unknown error ("The run waits for an answer … gnl pending
// gives both"): at that point the call must be listed.
// Controls: the same in the root scope and in a REGISTERED 'acme' (listed today; scope 'acme' there).
// `main` (7cfef901) is measured with the same worker (`root`) and only printed: AG4 asks the implementer to measure
// it; this file says what it does, it asserts nothing about it.
// PROPOSED SURFACE: none (which `scope` the listed item carries for an unregistered organization is not ruled).
import { describe, it, expect, afterAll } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { PG, freshDb, cleanupAll, runProcess, withStorage, listing, textOf, pool, type Db } from './call-record-truth/harness.js';
import { registerOrganizationOnStore, toJournal } from '../src/index.js';

afterAll(cleanupAll);
const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'a-holder-cut-off-from-the-store-worker.ts');
const MAIN = join(here, '..', '..', '..', '..', 't8-main');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Scope = 'root' | 'registered' | 'unregistered';

let n = 0;
const proc = (db: Db, o: Record<string, unknown>) => {
  const result = join(db.dir, `p-${n++}.json`);
  return runProcess(WORKER, { db: db.url, threadId: 'th-t10', resourceId: 'u-t10', ref: 'F-9', layer: 'window', decl: 'side', ...o, result }, result, 80_000);
};
const short = (r: any) => (r?.ok === false ? `${r.name}: ${String(r.message).slice(0, 140)}` : `ok ${String(r?.text)} ${textOf(r?.interrupts ?? []).slice(0, 140)}`);

interface Seen { setup: string[]; listed: any[]; running: any[]; resumeA: string; b: string }
async function world(scope: Scope, root?: string): Promise<Seen> {
  const db = freshDb(`t10-win-${scope}${root ? '-main' : ''}`);
  const setup: string[] = [];
  if (scope === 'registered') await withStorage(db, async (st) => { await registerOrganizationOnStore(toJournal(st.runs), 'acme'); });
  const org = scope === 'root' ? {} : { org: 'acme' };
  const a = await proc(db, { ...org, ...(root ? { root } : {}), runId: 'win-a', start: true, body: 'crash' });
  if (a.signal !== 'SIGKILL') setup.push(`A did not die in its body: ${a.stderr.slice(-300)}`);
  await listing(db);
  await sleep(6500);
  const l = await listing(db);
  const listed = l.inDoubt.filter((c: any) => String(c.key).includes('xrun:args-pay'));
  const ra = await proc(db, { ...org, ...(root ? { root } : {}), runId: 'win-a', start: false, body: 'ok' });
  const b = await proc(db, { ...org, ...(root ? { root } : {}), runId: 'win-b', start: true, body: 'ok' });
  return { setup, listed: listed.map((c: any) => ({ key: c.key, scope: c.scope, runId: c.runId })), running: l.running, resumeA: short(ra.result), b: short(b.result) };
}

describe.skipIf(!PG)('AG4 · a cross-run window call in an unregistered organization is listed when the engine refuses it', () => {
  const seen = new Map<string, Seen>();
  it('setup: root, registered and unregistered organization (and main, unregistered, measured)', { timeout: 300_000 }, async () => {
    const jobs: Array<[string, Scope, string | undefined]> = [['root', 'root', undefined], ['registered', 'registered', undefined], ['unregistered', 'unregistered', undefined]];
    if (existsSync(join(MAIN, 'packages', 'durable', 'src', 'index.ts'))) jobs.push(['main-unregistered', 'unregistered', MAIN]);
    const res = await pool(jobs, 2, ([, s, r]) => world(s, r));
    jobs.forEach(([k], i) => seen.set(k, res[i]!));
    for (const [k, s] of seen) console.log(`[t10-win] ${k} setup=${textOf(s.setup)} listed=${textOf(s.listed)} running=${textOf(s.running).slice(0, 160)}\n  resumeA=${s.resumeA}\n  B=${s.b}`);
  });
  for (const k of ['root', 'registered', 'unregistered'] as const) {
    it(`${k}: the engine refuses as outcome-unknown, and pendingWork lists the window claim`, () => {
      const s = seen.get(k)!;
      expect(s.setup, 'setup').toEqual([]);
      expect(`${s.resumeA} | ${s.b}`, 'setup: the engine refuses the call as outcome-unknown').toMatch(/OutcomeUnknown/);
      expect(s.listed, `AG4/R20: refused as outcome-unknown, so pendingWork lists it (running: ${textOf(s.running)})`).toHaveLength(1);
    });
  }
});
