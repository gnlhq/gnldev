// AM2 (K-1, the product owner's answer; "Guarantees text and the answer-time warning") and AO3 for `gnl pending`.
//
// AM2: wherever a person can answer an outcome question (today `gnl pending`), choosing "it did not run" first shows
// ONE sentence and asks to confirm:
//   "Are you sure? If this work did happen, it will be done a second time. If you do not know, do not answer — the
//    work waits and is not lost."
// The text lives in ONE place (any later answer surface reuses it). A non-interactive answer must state the
// confirmation explicitly or is refused with that sentence.
//
// The world: real Postgres, a real process whose side-effecting call dies inside its body (claim TTL 2 s, no liveness)
// — a call in doubt that `gnl pending` lists. Then:
//   interactive, decline   `settlePending` (the flow of `gnl pending`) with a scripted terminal: "It did not happen",
//                          then, at the confirmation, NOT the affirmative choice → the sentence was shown; nothing is
//                          written (no "did not run" on the record).
//   interactive, confirm   the same, then the affirmative choice → the answer is recorded.
//   non-interactive        `gnl pending --not-done <call key>` (AP3) answers the call without a terminal; without
//                          `--yes` it is refused with the sentence and writes nothing; with `--yes` it is recorded.
//   one place              the sentence appears exactly once in the packages' sources (packages/*/src), and
//                          @gnldev/durable exports it (AP4: the CLI and any later answer surface import it from there).
//   AO3                    a store whose liveness is refused (a transaction-mode pooler: `TransactionPoolerError`) —
//                          `settlePending` lists and returns as before; it does not throw.
// The scripted terminal answers whatever prompt function the command uses: a prompt given items gets the item id the
// script picks (the affirmative one is recognised by /yes|confirm|sure|proceed|answer/ in its id or label); a prompt
// given no items gets true / false.
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as durable from '@gnldev/durable';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { readRecordAt } from '../../durable/dist/call-row.js';
import { PG, freshDb, cleanupAll, runProcess, textOf, type Db } from '../../durable/test/call-record-truth/harness.js';

const SENTENCE = 'Are you sure? If this work did happen, it will be done a second time. If you do not know, do not answer — the work waits and is not lost.';
const FRAGMENT = 'it will be done a second time';
const here = dirname(fileURLToPath(import.meta.url));
const HOLDER = join(here, '..', '..', 'durable', 'test', 'fixtures', 'a-holder-cut-off-from-the-store-worker.ts');

// The scripted terminal.
type Script = { notDoneThen: 'confirm' | 'decline' };
let script: Script = { notDoneThen: 'decline' };
let chosen = false; // "it did not run" is chosen once; a later question about the same call leaves it (no endless loop)
const shown: string[] = [];
const AFFIRM = /yes|confirm|sure|proceed|answer|did not/i;
function respond(items: unknown, opts: unknown): unknown {
  const text = JSON.stringify([items, opts]);
  shown.push(text);
  if (!Array.isArray(items)) return script.notDoneThen === 'confirm';
  const list = items as Array<{ id: string; label?: string }>;
  if (list.some((i) => i.id === 'not-done')) { if (chosen) return list.find((i) => i.id === 'keep')?.id ?? null; chosen = true; return 'not-done'; }
  const yes = list.find((i) => AFFIRM.test(`${i.id} ${i.label ?? ''}`) && !/^no\b|cancel|keep|leave|back/i.test(`${i.id} ${i.label ?? ''}`));
  const no = list.find((i) => i !== yes);
  return (script.notDoneThen === 'confirm' ? yes : no)?.id ?? null;
}
vi.mock('../src/prompt.js', async (orig) => {
  const real = await orig<Record<string, unknown>>();
  const out: Record<string, unknown> = { ...real };
  for (const [k, v] of Object.entries(real)) {
    if (typeof v !== 'function' || !/Prompt$/.test(k)) continue;
    out[k] = async (items: unknown, opts: unknown) => {
      const r = respond(items, opts);
      return k === 'checkboxPrompt' && typeof r === 'string' ? [r] : r;
    };
  }
  return out;
});
const loadConfig = vi.fn();
vi.mock('../src/config.js', () => ({ loadConfig: (...a: unknown[]) => loadConfig(...a) }));
vi.mock('../src/runtime.js', async (orig) => ({ ...(await orig<object>()), loadDurable: async () => durable }));
const pendingMod = await import('../src/commands/pending.js');

let logged: string[] = [];
beforeEach(() => {
  logged = []; shown.length = 0; chosen = false;
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logged.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { logged.push(a.join(' ')); });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); loadConfig.mockReset(); process.exitCode = undefined; });
afterAll(cleanupAll);

async function inDoubt(db: Db): Promise<void> {
  const result = join(db.dir, 'a.json');
  const a = await runProcess(HOLDER, { db: db.url, runId: 'A', threadId: 'th-am2', resourceId: 'u-am2', ref: 'F-9', layer: 'none', decl: 'side', claimTtlMs: 2000, noLiveness: true, start: true, body: 'crash', result }, result);
  if (a.signal !== 'SIGKILL') throw new Error(`setup: A was meant to die in its body: ${a.stderr.slice(-300)}`);
  await new Promise((r) => setTimeout(r, 3500));
}
/** The call's record as the store holds it; `key` is read from the in-doubt list BEFORE the answer (an answered call leaves it). */
async function recordOf(db: Db, key: string): Promise<any> {
  const st: any = new PostgresStorage({ connectionString: db.url });
  try { return (await readRecordAt(st.runs, key)).rec; } finally { await st.close(); }
}
async function keyOf(db: Db): Promise<string> {
  const st: any = new PostgresStorage({ connectionString: db.url });
  try { return (await (durable as any).pendingWork(st.runs)).inDoubt.find((c: any) => c.runId === 'A')?.key; } finally { await st.close(); }
}
const said = () => [...shown, ...logged].join('\n');
const sources = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? sources(p) : /\.(ts|tsx)$/.test(f) ? [p] : []; });

describe('AM2 · the sentence lives in one exported place', () => {
  it('it appears exactly once in the packages\' sources, and is exported', async () => {
    const pkgs = join(here, '..', '..');
    const hits = readdirSync(pkgs).flatMap((p) => { try { return sources(join(pkgs, p, 'src')); } catch { return []; } })
      .filter((f) => readFileSync(f, 'utf8').includes(FRAGMENT));
    expect(hits, 'AM2: the sentence is written in one source file').toHaveLength(1);
    expect(hits[0], 'AP4: that file is @gnldev/durable\'s').toMatch(/packages\/durable\/src\//);
    const exported = Object.values(durable).filter((v) => v === SENTENCE);
    expect(exported.length, 'AP4: @gnldev/durable exports exactly the sentence').toBe(1);
  });
});

describe.skipIf(!PG)('AM2 · `gnl pending`: "it did not run" asks to confirm with the sentence', () => {
  for (const choice of ['decline', 'confirm'] as const) {
    it(`interactive, ${choice}: the sentence is shown; ${choice === 'decline' ? 'nothing is written' : 'the answer is recorded'}`, { timeout: 120_000 }, async () => {
      const db = freshDb(`am2-${choice}`);
      await inDoubt(db);
      const key = await keyOf(db);
      script = { notDoneThen: choice };
      const storage = new PostgresStorage({ connectionString: db.url });
      try { await pendingMod.settlePending({ storage, agents: {} } as never, durable as never, { interactive: true, wait: false, quiet: true }); } finally { await storage.close(); }
      const rec = await recordOf(db, key);
      console.info(`[t13-am2] ${choice} prompts=${shown.length} said=${said().slice(0, 600)} record.declaredNotDone=${textOf(rec?.declaredNotDone)}`);
      expect(said(), 'AM2: the sentence is shown before "it did not run" is taken').toContain(SENTENCE);
      if (choice === 'decline') expect(rec?.declaredNotDone, 'declined: nothing is written').toBeUndefined();
      else expect(rec?.declaredNotDone, 'confirmed: the answer is recorded').toBeDefined();
    });
  }
  for (const yes of [false, true]) {
    it(`non-interactive (AP3: gnl pending --not-done <key>${yes ? ' --yes' : ''}): ${yes ? 'recorded' : 'refused with the sentence, nothing written'}`, { timeout: 120_000 }, async () => {
      const db = freshDb(`am2-flag-${yes ? 'yes' : 'no'}`);
      await inDoubt(db);
      const key = await keyOf(db);
      loadConfig.mockResolvedValue({ storage: new PostgresStorage({ connectionString: db.url }), agents: {} });
      let threw = '';
      try { await (pendingMod.pendingCommand as any).run({ argv: ['--not-done', key, ...(yes ? ['--yes'] : [])] }); } catch (e: any) { threw = String(e?.message ?? e); }
      const rec = await recordOf(db, key);
      console.info(`[t13-am2] flag yes=${yes} threw=${threw.slice(0, 200)} said=${said().slice(0, 300)} declaredNotDone=${textOf(rec?.declaredNotDone)}`);
      if (yes) expect(rec?.declaredNotDone, `--yes: the answer is recorded (${threw})`).toBeDefined();
      else {
        expect(`${threw}\n${said()}`, 'AM2: refused WITH the sentence').toContain(SENTENCE);
        expect(rec?.declaredNotDone, 'refused: nothing is written').toBeUndefined();
      }
    });
  }
});

describe.skipIf(!PG)('AO3 · `gnl pending` on a store whose liveness is refused (a transaction-mode pooler) goes on as before', () => {
  it('settlePending lists the call and returns; it does not throw', { timeout: 120_000 }, async () => {
    const db = freshDb('ao3-pending');
    await inDoubt(db);
    const storage: any = new PostgresStorage({ connectionString: db.url });
    const refuse = () => Promise.reject(new (durable as any).TransactionPoolerError());
    storage.processLiveness = refuse;
    Object.defineProperty(storage.runs, 'processLiveness', { value: refuse, enumerable: false, configurable: true });
    let got: string;
    try {
      const p = await pendingMod.settlePending({ storage, agents: {} } as never, durable as never, { interactive: false, wait: false, quiet: true });
      got = `listed=${p.inDoubt.filter((c: any) => c.runId === 'A').length}`;
    } catch (e: any) { got = `threw ${e?.name}: ${String(e?.message).slice(0, 160)}`; } finally { await storage.close(); }
    console.info(`[t13-ao3-pending] ${got}`);
    expect(got, 'AO3: gnl pending goes on as before').toBe('listed=1');
  });
});
