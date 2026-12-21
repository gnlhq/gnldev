// K-1 round AR, ruling AR1 (I1): `gnl pending` in a terminal offers "it did not run" for EVERY call `pendingWork` lists
// as in doubt — a side-effecting call whose body THREW (record `failed`, R12) included — with the AM2 confirmation
// sentence, exactly as `gnl pending --not-done <key> --yes` already does.
//
// Before AR1 the terminal offered "it did not run" only for a record that said `running` (a process that died inside
// its body): `pending.ts` — `...(c.status === 'running' ? [{ id: 'not-done', … }] : [])`. A person who had checked the
// outside system and knew the call did not happen could only say "it happened", cancel, or leave it.
//
// The world (real store — SQLite always, Postgres where GNL_PG_URL names a server):
//   a run whose side-effecting tool `pay` throws inside its body ("provider timeout (maybe charged)"): the engine
//   records the call `failed`, the run waits on an outcome question and `pendingWork` lists the call in doubt.
//   `gnl pending`'s flow (`settlePending`, interactive) is driven through a PSEUDO-TERMINAL: process.stdin/stdout are
//   swapped for fakes, as prompt-shell.test.ts does, and the REAL `selectPrompt` draws and reads keys. The driver reads
//   what is drawn (the title and the options of the last frame) and presses keys by label — so what the person is
//   OFFERED is read off the screen, not off a mocked prompt function.
//
// Asserted:
//   offered     the first question for the failed call includes an option saying it did not happen / did not run.
//   sentence    choosing it shows the AM2 sentence (@gnldev/durable's DID_NOT_RUN_CONFIRMATION) as the next question.
//   declined    "No — leave it unanswered" at that question writes nothing; a continuation still meets the outcome
//               question and the body is NOT run again.
//   confirmed   "Yes" records the answer; the run's continuation runs the body exactly once more (effects 1 -> 2) and
//               the run completes.
// The sentence itself is asserted verbatim; the option labels are matched by meaning (/did not (happen|run)/i,
// /^yes|confirm/i, /^no|leave/i), as gnl-pending-not-done-asks-to-confirm.test.ts does.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import * as durable from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { createDatabaseSync, dropDatabaseSync } from '../../../test/support/pg-admin.js';
import { readRecordAt } from '../../durable/dist/call-row.js';
import { createMockModel, toolCallResult, finalTextResult, countToolResults } from '../../durable/test/mock.js';

const SENTENCE = 'Are you sure? If this work did happen, it will be done a second time. If you do not know, do not answer — the work waits and is not lost.';
const ESC = '\x1b';
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

// ---- the pseudo-terminal ------------------------------------------------------------------------------------------
class FakeStdin extends EventEmitter {
  isRaw = false; isTTY = true;
  setRawMode(v: boolean): this { this.isRaw = v; return this; }
  resume(): this { return this; }
  pause(): this { return this; }
  setEncoding(): this { return this; }
}
class FakeStdout extends EventEmitter {
  chunks: string[] = []; columns = 100; rows = 40; isTTY = true;
  write(s: string): boolean { this.chunks.push(s); return true; }
  get text(): string { return this.chunks.join(''); }
}
const originals = { stdin: process.stdin, stdout: process.stdout };
interface Question { title: string; options: string[] }
/**
 * Installs the fake terminal and answers every question `decide` picks an option for (an option is chosen by the
 * label `decide` returns a matcher for). Returns what was asked, in order. `decide` returning undefined leaves the
 * question with its last option ("keep"/"leave") — the way a person walks away.
 */
function terminal(decide: (q: Question, n: number) => RegExp | undefined, columns = 300) {
  const input = new FakeStdin(); const output = new FakeStdout(); output.columns = columns;
  Object.defineProperty(process, 'stdin', { value: input, configurable: true });
  Object.defineProperty(process, 'stdout', { value: output, configurable: true });
  const asked: Question[] = [];
  const timer = setInterval(() => {
    const text = output.text;
    const opened = text.split(`${ESC}[?25l`).length - 1; const closed = text.split(`${ESC}[?25h`).length - 1;
    if (opened <= closed || asked.length >= opened) return; // no prompt is open, or this one is already answered
    // The last frame: from the last help line back one line (the title) and on to the options.
    const lines = stripAnsi(text).split('\n');
    const help = lines.map((l, i) => (/↑\/↓ move/.test(l) ? i : -1)).filter((i) => i >= 0).at(-1)!;
    const title = (lines[help - 1] ?? '').trim();
    const options: string[] = []; let cursor = 0;
    for (let i = help + 2; i < lines.length; i++) { const m = /^([❯ ]) [◯◉] (.*)$/.exec(lines[i]!); if (!m) break; if (m[1] === '❯') cursor = options.length; options.push(m[2]!.replace(/\s+\([^)]*\)\s*$/, '').trim()); }
    const q = { title, options };
    asked.push(q);
    const want = decide(q, asked.length - 1);
    let idx = want ? options.findIndex((o) => want.test(o)) : options.length - 1;
    if (idx < 0) idx = options.length - 1;
    // The cursor starts wherever the prompt puts it (AS4: on "No" at the confirmation): move relative to the drawn cursor.
    for (let k = cursor; k < idx; k++) input.emit('data', `${ESC}[B`);
    for (let k = cursor; k > idx; k--) input.emit('data', `${ESC}[A`);
    input.emit('data', '\r');
  }, 5);
  return { asked, screen: () => stripAnsi(output.text), stop() { clearInterval(timer); Object.defineProperty(process, 'stdin', { value: originals.stdin, configurable: true }); Object.defineProperty(process, 'stdout', { value: originals.stdout, configurable: true }); } };
}

// ---- the world ----------------------------------------------------------------------------------------------------
interface World { storage: any; bodies: () => number; pay: any; model: any; key: string; close(): Promise<void> }
const cleanups: Array<() => void> = [];
afterAll(() => { for (const c of cleanups.splice(0)) { try { c(); } catch { /* best effort */ } } });

/** A run whose side-effecting call threw inside its body (the first time); the same tool succeeds when it runs again. */
async function aCallWhoseBodyThrew(storage: any): Promise<World> {
  let bodies = 0;
  const pay = (durable as any).gnlTool({
    description: 'Charges an order.', inputSchema: z.object({ ref: z.string() }),
    execute: async () => { bodies++; if (bodies === 1) throw new Error('provider timeout (maybe charged)'); return { paid: true }; },
  } as any, { sideEffect: true } as any);
  const model = createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('pay', 'call-1', { ref: 'F-9' }) : finalTextResult('done')));
  try { await (durable as any).runDurable({ journal: storage.runs, model, tools: { pay }, runId: 'A', prompt: 'pay F-9' }); } catch { /* the question is the point */ }
  const pw = await (durable as any).pendingWork(storage.runs);
  const item = pw.inDoubt.find((c: any) => c.runId === 'A');
  if (!item) throw new Error(`setup: the call whose body threw is not listed in doubt: ${JSON.stringify(pw)}`);
  if (item.status !== 'failed') throw new Error(`setup: the record of a call whose body threw should say 'failed', it says '${item.status}'`);
  return { storage, bodies: () => bodies, pay, model, key: item.key, close: async () => { await storage.close?.(); } };
}
async function continued(w: World): Promise<string> {
  try { const r: any = await (durable as any).resumeRun('A', { journal: w.storage.runs, model: w.model, tools: { pay: w.pay } }); return r.text === 'done' ? 'completed' : `not completed: ${JSON.stringify({ status: r.status, text: r.text, interrupts: r.interrupts?.map((i: any) => i.needs) })}`; } catch (e: any) { return `threw ${e?.name}`; }
}
// The call's record as the store holds it (its `tool_calls` row read as the engine reads it); `w.key` is `<run>:tool:<id>`.
const recordOf = async (w: World) => (await readRecordAt(w.storage.runs, w.key)).rec;

const stores: Array<{ name: string; skip?: boolean; make: () => Promise<any> }> = [
  { name: 'SQLite', make: async () => { const dir = mkdtempSync(join(tmpdir(), 'gnl-ar1-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true })); return new SqliteStorage(join(dir, 'runs.db')); } },
  { name: 'Postgres', skip: !process.env.GNL_PG_URL, make: async () => {
    const name = `ar1_pending_${process.pid}_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6)}`;
    const url = createDatabaseSync(name); cleanups.push(() => dropDatabaseSync(name));
    return new PostgresStorage({ connectionString: url });
  } },
];

let term: ReturnType<typeof terminal> | undefined;
const logged: string[] = [];
beforeEach(() => { logged.length = 0; vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logged.push(a.join(' ')); }); vi.spyOn(console, 'error').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { term?.stop(); term = undefined; vi.restoreAllMocks(); });

const { settlePending } = await import('../src/commands/pending.js');

for (const store of stores) {
  describe.skipIf(store.skip)(`AR1 · \`gnl pending\` in a terminal, a call whose body threw (${store.name})`, () => {
    it('offers "it did not run", shows the AM2 sentence, and after the person confirms the body runs exactly once more', { timeout: 120_000 }, async () => {
      const w = await aCallWhoseBodyThrew(await store.make());
      try {
        expect(w.bodies(), 'setup: the body ran once and threw').toBe(1);
        term = terminal((q) => (/did not (happen|run)/i.test(q.options.join('|')) && !/sure/i.test(q.title) ? /did not (happen|run)/i : /^yes|confirm/i));
        await settlePending({ storage: w.storage, agents: {} } as never, durable as never, { interactive: true, wait: false, quiet: true });
        const first = term.asked[0];
        term.stop();
        expect(first, 'the person was asked about the failed call').toBeDefined();
        expect(first!.title, 'the question names the call in doubt').toMatch(/pay/);
        expect(first!.options.join(' | '), `AR1: "it did not run" is offered for a failed call (offered: ${first!.options.join(' | ')})`).toMatch(/did not (happen|run)/i);
        const confirmation = term.asked.find((q) => q.title.includes(SENTENCE));
        expect(confirmation, `AM2: the sentence is the next question (asked: ${JSON.stringify(term.asked.map((q) => q.title))})`).toBeDefined();
        expect((await recordOf(w))?.declaredNotDone, 'the confirmed answer is recorded').toBeDefined();
        const bodiesBefore = w.bodies();
        const after = await continued(w);
        console.info(`[ar1-${store.name}] offered=${JSON.stringify(first!.options)} continuation=${after} bodies ${bodiesBefore} -> ${w.bodies()}`);
        expect(w.bodies() - bodiesBefore, 'after the answer the body runs exactly once more').toBe(1);
        expect(after, 'the run completes').toBe('completed');
      } finally { await w.close(); }
    });

    it('declined at the sentence: nothing is written and the body is not run again', { timeout: 120_000 }, async () => {
      const w = await aCallWhoseBodyThrew(await store.make());
      try {
        term = terminal((q) => (q.title.includes(SENTENCE) ? /^no|leave/i : /did not (happen|run)/i));
        await settlePending({ storage: w.storage, agents: {} } as never, durable as never, { interactive: true, wait: false, quiet: true });
        const asked = term.asked; term.stop();
        expect(asked.some((q) => q.title.includes(SENTENCE)), `AM2: the sentence was shown (asked: ${JSON.stringify(asked.map((q) => q.title))})`).toBe(true);
        expect((await recordOf(w))?.declaredNotDone, 'declined: nothing is written').toBeUndefined();
        const after = await continued(w);
        expect(after, 'the run still waits on its outcome question (it does not complete)').not.toBe('completed');
        expect(w.bodies(), 'declined: the body never ran again').toBe(1);
      } finally { await w.close(); }
    });

    it('AR9: at 80 columns the person still reads the AM2 sentence in full', { timeout: 120_000 }, async () => {
      // The question is a prompt TITLE, and the prompt cuts a title to the terminal's width (`clamp`, "…"): the sentence is
      // ~140 characters, so on an ordinary 80-column terminal it arrives cut after "If you do not k…". AM2 asks that the
      // person SEE it. Red today for a call whose process died mid-body as well — the confirmation is the same question.
      // Satisfied however it is done: the prompt wraps the title, or the sentence is printed above the question.
      const w = await aCallWhoseBodyThrew(await store.make());
      try {
        term = terminal((q) => (q.title.includes('Are you sure') ? /^no|leave/i : /did not (happen|run)/i), 80);
        await settlePending({ storage: w.storage, agents: {} } as never, durable as never, { interactive: true, wait: false, quiet: true });
        const seen = `${term.screen()}\n${logged.join('\n')}`.replace(/\s+/g, ' ');
        term.stop();
        expect(seen, 'AM2: the whole sentence reaches the screen at 80 columns').toContain(SENTENCE);
      } finally { await w.close(); }
    });
  });
}
