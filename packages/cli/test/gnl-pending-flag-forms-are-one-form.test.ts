// K-1 round AR, ruling AR5 (I6): `gnl pending --not-done=<key> --yes` works exactly like `--not-done <key> --yes`
// (and `--done=<key>` exactly like `--done <key>`); a form `gnl pending` does not know is REFUSED with a sentence and
// writes nothing — never silently ignored.
//
// Before AR5, `--not-done=K --yes` was not read at all: the command fell through to the plain list, answered nothing,
// refused nothing and exited 2 ("something blocks") — a person could believe the answer was given.
//
// Real CLI binary (packages/cli/dist/cli.js — build first: `pnpm --filter @gnldev/cli build`), real SQLite store in a
// directory of the test's own. The call in doubt is a side-effecting call whose body threw (record `failed`), put into
// the store by this process; then the binary is run with each argv form, each in a store of its own (the same setup
// every time), and compared:
//   equal    each pair of forms gives the same exit code, the same output (the call key masked) and the same state
//            of the store (answered or not) — whatever the space form does, the `=` form does.
//   answer   `--not-done=K --yes` records the answer (the space form does: exit 0, "recorded as not done").
//   refused  without `--yes`, or with an unknown or malformed form, the command is refused: exit 1, a sentence on the
//            screen, no list printed, and the store holds no answer (the call is still in doubt, unanswered).
//
// `gnl pending` has no `--done <key>` flag today (it records "it happened" in a terminal only). The test does not
// decide that: `--done K` and `--done=K` must be the same thing — both refused with a sentence and nothing written, or
// (should a later round add the flag) both accepted the same way.
import { describe, it, expect, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import * as durable from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { readRecordAt } from '../../durable/dist/call-row.js';
import { createMockModel, toolCallResult, finalTextResult, countToolResults } from '../../durable/test/mock.js';

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, '..', 'dist', 'cli.js');
const SENTENCE = 'Are you sure? If this work did happen, it will be done a second time. If you do not know, do not answer — the work waits and is not lost.';
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

const dirs: string[] = [];
afterAll(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

interface World { dir: string; db: string; cfg: string; key: string }
/** A store with one call in doubt (its body threw), and a gnl.config.ts the binary reads. */
async function world(): Promise<World> {
  const dir = mkdtempSync(join(here, '.tmp-ar5-')); dirs.push(dir);
  const db = join(dir, 'runs.db');
  const storage: any = new SqliteStorage(db);
  try {
    const pay = (durable as any).gnlTool({ description: 'Charges an order.', inputSchema: z.object({ ref: z.string() }), execute: async () => { throw new Error('provider timeout (maybe charged)'); } } as any, { sideEffect: true } as any);
    const model = createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('pay', 'call-1', { ref: 'F-9' }) : finalTextResult('done')));
    try { await (durable as any).runDurable({ journal: storage.runs, model, tools: { pay }, runId: 'A', prompt: 'pay F-9' }); } catch { /* the question is the point */ }
    const item = (await (durable as any).pendingWork(storage.runs)).inDoubt.find((c: any) => c.runId === 'A');
    if (!item) throw new Error('setup: the call whose body threw is not listed in doubt');
    const cfg = join(dir, 'gnl.config.ts');
    writeFileSync(cfg, `import { SqliteStorage } from '@gnldev/durable/sqlite';\nexport default { storage: new SqliteStorage(${JSON.stringify(db)}), agents: {} };\n`);
    return { dir, db, cfg, key: item.key };
  } finally { await storage.close?.(); }
}

function gnl(args: string[]): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, [CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, USER: 'ar5-test', NO_COLOR: '1' } });
    let out = '';
    c.stdout.on('data', (d) => { out += String(d); });
    c.stderr.on('data', (d) => { out += String(d); });
    const kill = setTimeout(() => c.kill('SIGKILL'), 60_000);
    c.on('exit', (code) => { clearTimeout(kill); resolve({ code, out }); });
  });
}

/** What is in the store for the call now: answered ("did not run" / "done") or still an open question. */
async function state(w: World): Promise<{ answered: boolean; listed: boolean }> {
  const storage: any = new SqliteStorage(w.db);
  try {
    // The call's record as the store holds it (its `tool_calls` row read as the engine reads it).
    const rec: any = (await readRecordAt(storage.runs, w.key)).rec;
    const listed = (await (durable as any).pendingWork(storage.runs)).inDoubt.some((c: any) => c.key === w.key);
    return { answered: rec?.declaredNotDone !== undefined || rec?.declaredDone !== undefined || rec?.status === 'succeeded', listed };
  } finally { await storage.close?.(); }
}

/** One argv form on a fresh world: what the binary did and what the store holds after. `K` stands for the call's key. */
async function tryForm(argv: string[]) {
  const w = await world();
  const r = await gnl(['pending', '--config', w.cfg, ...argv.map((a) => a.replace(/\bK\b/g, w.key))]);
  const out = stripAnsi(r.out).split(w.key).join('<KEY>').split(w.dir).join('<DIR>').trim();
  return { code: r.code, out, ...(await state(w)) };
}

/** A refusal: exit 1, a sentence, no list, and nothing written (the call is still an open question). */
function expectRefused(got: Awaited<ReturnType<typeof tryForm>>, what: string) {
  expect(got.code, `${what}: refused with exit 1 (got ${got.code}; output: ${got.out.slice(0, 300)})`).toBe(1);
  expect(got.out, `${what}: says why, in a sentence`).toMatch(/--[a-z-]+/);
  expect(got.out, `${what}: prints no list (a list would read as "nothing was asked")`).not.toMatch(/in doubt — blocks|nothing blocks/);
  expect(got.answered, `${what}: nothing was written`).toBe(false);
  expect(got.listed, `${what}: the call is still in doubt`).toBe(true);
}

describe('AR5 · `gnl pending`: the `=` form is the space form; an unknown form is refused (real binary, SQLite)', () => {
  it('the baseline: `--not-done K --yes` records the answer', { timeout: 120_000 }, async () => {
    const got = await tryForm(['--not-done', 'K', '--yes']);
    expect(got.code, got.out).toBe(0);
    expect(got.out).toMatch(/recorded as not done/);
    expect(got.answered, 'the answer is on the call').toBe(true);
  });

  it('`--not-done=K --yes` is the same: same exit code, same words, the answer recorded', { timeout: 120_000 }, async () => {
    const space = await tryForm(['--not-done', 'K', '--yes']);
    const eq = await tryForm(['--not-done=K', '--yes']);
    const eqFirst = await tryForm(['--yes', '--not-done=K']);
    console.info(`[ar5] space=${JSON.stringify({ c: space.code, a: space.answered })} eq=${JSON.stringify({ c: eq.code, a: eq.answered, out: eq.out.slice(0, 120) })} eqFirst=${JSON.stringify({ c: eqFirst.code, a: eqFirst.answered })}`);
    expect(eq, 'AR5: `--not-done=K --yes` = `--not-done K --yes`').toEqual(space);
    expect(eqFirst, 'AR5: the flags in the other order').toEqual(space);
  });

  it('without --yes, the `=` form is refused with the AM2 sentence, as the space form is, and writes nothing', { timeout: 120_000 }, async () => {
    const space = await tryForm(['--not-done', 'K']);
    const eq = await tryForm(['--not-done=K']);
    expectRefused(space, 'space form without --yes');
    expect(space.out, 'AM2: the sentence').toContain(SENTENCE);
    expectRefused(eq, '`--not-done=K` without --yes');
    expect(eq, 'the same refusal').toEqual(space);
  });

  it('`--yes=false` is refused alike in both forms', { timeout: 120_000 }, async () => {
    const space = await tryForm(['--not-done', 'K', '--yes=false']);
    const eq = await tryForm(['--not-done=K', '--yes=false']);
    expectRefused(space, 'space form with --yes=false');
    expect(eq, 'the same refusal').toEqual(space);
  });

  it('`--done=K` is whatever `--done K` is: the same outcome, and never a silent list', { timeout: 120_000 }, async () => {
    const space = await tryForm(['--done', 'K']);
    const eq = await tryForm(['--done=K']);
    console.info(`[ar5] --done space=${JSON.stringify({ c: space.code, a: space.answered, out: space.out.slice(0, 160) })} eq=${JSON.stringify({ c: eq.code, a: eq.answered, out: eq.out.slice(0, 160) })}`);
    expect(eq, 'AR5: `--done=K` = `--done K`').toEqual(space);
    // Either the flag is a real answer (accepted: exit 0 and the call answered) or it is refused with a sentence and
    // nothing written — but a plain list that answered nothing and said nothing (exit 2) is neither.
    if (space.code === 0) expect(space.answered, '`--done` accepted: the answer is on the call').toBe(true);
    else expectRefused(space, '`--done K`');
  });

  for (const [name, argv] of [
    ['`--not-done=` (nothing after the =)', ['--not-done=', '--yes']],
    ['`--not-done` named without a key, then a flag', ['--not-done', '--yes']],
    ['a misspelled flag `--notdone K --yes`', ['--notdone', 'K', '--yes']],
    ['`--not-done:K --yes`', ['--not-done:K', '--yes']],
    ['`--no-done=K --yes`', ['--no-done=K', '--yes']],
  ] as Array<[string, string[]]>) {
    it(`an unknown or malformed form is refused with a sentence and writes nothing: ${name}`, { timeout: 120_000 }, async () => {
      expectRefused(await tryForm(argv), name);
    });
  }
});
