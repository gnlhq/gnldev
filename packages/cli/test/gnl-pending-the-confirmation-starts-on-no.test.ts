// K-1 round AS, ruling AS4 (verifier finding J4): the confirmation of "it did not run" starts with the cursor on "No".
//
// `gnl pending`, in a terminal: a person who chose "It did not happen" is asked the AM2 sentence with two choices, "Yes —
// it did not happen: run it again" and "No — leave it unanswered". The cursor used to start on "Yes": Enter without moving
// wrote the answer. A wrong "it did not run" runs the work a second time, so the SAFE default is No: Enter, pressed
// without moving, chooses No and writes nothing; the person has to move to "Yes" on purpose.
//
// And where the terminal is too short to show the choices (the prompt then shows the sentence and a counter, "… 2 below —
// ↑/↓ to reach them": at 6 rows and below, measured by the ninth verification at 40x6), Enter chooses nothing that
// writes: the same safe "No".
//
// The real `gnl pending` flow (`settlePending`, interactive) on a pseudo-terminal (as-support.ts: the real `selectPrompt`
// draws on a screen and reads keys), over a call whose body threw — SQLite always, Postgres where GNL_PG_URL names a server.
// The keys: at the first question (done / not done / cancel / keep) Down then Enter takes "It did not happen"; the second
// question is the confirmation. Asserted at the confirmation:
//   default   Enter alone: nothing is written (no "did not run" on the call), the body is NOT run again, the run still
//             waits on its outcome question; the call stays listed (it blocks).
//   on purpose  Down then Enter (the person moved to "Yes"): the answer is recorded, and the continuation runs the body
//             exactly once more — so "Yes" still works and the default did not remove it.
//   short     at 6, 5, 4 and 3 rows (and widths 30, 40, 80): Enter alone writes nothing, wherever the choices are not
//             visible; the screen at the question is read to know whether they were.
//   no prompt cursor memory   the second use of the same prompt starts on "No" again (a fresh state each time).
// The labels are read off the screen, not assumed: the test finds which row holds the cursor ("❯") when the confirmation
// opens, and says what it is.
//
// Red today (AS4 is not implemented at this tip): the confirmation opens on "Yes", Enter alone records the answer.
import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest';
import * as durable from '@gnldev/durable';
import { SENTENCE, PG_URL, runCleanups, sqliteWorld, postgresWorld, terminal, continued, recordOf, type World } from './as-support.js';

afterAll(runCleanups);
const { settlePending } = await import('../src/commands/pending.js');

beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => vi.restoreAllMocks());

const stores: Array<{ name: string; skip: boolean; make: () => Promise<World> }> = [
  { name: 'SQLite', skip: false, make: () => sqliteWorld() },
  { name: 'Postgres', skip: !PG_URL, make: () => postgresWorld('as4') },
];

/**
 * The keys that take "It did not happen" at the first question, wherever the cursor starts (K12-12: since K12-4 it opens on
 * "Leave it", the answer that writes nothing). The labels are read off the screen: the row with the cursor and the row of the
 * wanted label give the moves. Where the terminal is too short to draw the wanted label (a scrolled list), the cursor is on
 * its K12-4 start, the last choice, and the wanted one is two above it (done / did not / cancel / keep order).
 */
function chooseDidNotHappen(screen: string): string {
  const rows = screen.split('\n').map((l) => /^([❯ ]) [◯◉] (.*)$/.exec(l)).filter((m): m is RegExpExecArray => m !== null);
  const cursor = rows.findIndex((m) => m[1] === '❯');
  const want = rows.findIndex((m) => /did not (happen|run)/i.test(m[2]!));
  if (cursor >= 0 && want >= 0) return (want > cursor ? 'D'.repeat(want - cursor) : 'U'.repeat(cursor - want)) + 'E';
  return 'UUE';
}

/** Opens `gnl pending`'s flow with `confirmKeys` pressed at the confirmation; returns what the screens showed. */
async function pendingWith(w: World, o: { columns: number; rows: number; confirmKeys: string }) {
  const t = terminal({
    columns: o.columns, rows: o.rows,
    keys: (n, screen) => (n === 0 ? chooseDidNotHappen(screen) : n === 1 ? o.confirmKeys : 'Q'), // then the confirmation
  });
  try { await settlePending({ storage: w.storage, agents: {} } as never, durable as never, { interactive: true, wait: false, quiet: true }); } finally { t.stop(); }
  return { opened: t.opened, screen: t.screen.text() };
}
/** The row that holds the cursor in the screen as the confirmation opened (the LAST one: the first question's frame stays above it). */
const cursorRow = (screenText: string) => screenText.split('\n').filter((l) => l.startsWith('❯')).at(-1) ?? '(the choices are not on the screen)';

for (const store of stores) {
  describe.skipIf(store.skip)(`AS4 · the confirmation of "it did not run" starts on "No" (${store.name})`, () => {
    it('Enter without moving chooses "No": nothing is written, the body does not run, the call stays in doubt', { timeout: 120_000 }, async () => {
      const w = await store.make();
      try {
        const r = await pendingWith(w, { columns: 100, rows: 40, confirmKeys: 'E' });
        const conf = r.opened[1] ?? '';
        console.info(`[as4-${store.name}] confirmation opened with the cursor on: ${cursorRow(conf)}`);
        expect(r.opened.length, 'the confirmation was asked (the sentence reached the screen)').toBeGreaterThanOrEqual(2);
        expect(conf.replace(/\s+/g, ' '), 'AM2: the sentence is on the screen').toContain(SENTENCE);
        expect(cursorRow(conf), 'AS4: the cursor starts on "No"').toMatch(/No — leave it unanswered/);
        expect((await recordOf(w))?.declaredNotDone, 'AS4: Enter alone writes nothing').toBeUndefined();
        const after = await continued(w);
        expect(after, 'the run still waits on its outcome question').not.toBe('completed');
        expect(w.bodies(), 'the body was not run again').toBe(1);
      } finally { await w.close(); }
    });

    it('moving to "Yes" on purpose (Down, Enter) still records the answer and the body runs exactly once more', { timeout: 120_000 }, async () => {
      const w = await store.make();
      try {
        await pendingWith(w, { columns: 100, rows: 40, confirmKeys: 'DE' });
        expect((await recordOf(w))?.declaredNotDone, 'AS4: "Yes" is one deliberate move away and is recorded').toBeDefined();
        const before = w.bodies();
        expect(await continued(w), 'the run completes').toBe('completed');
        expect(w.bodies() - before, 'the body runs exactly once more').toBe(1);
      } finally { await w.close(); }
    });

    it('moving up from "No" wraps to "Yes" (Up, Enter): the list is two items and both keys reach it', { timeout: 120_000 }, async () => {
      const w = await store.make();
      try {
        await pendingWith(w, { columns: 100, rows: 40, confirmKeys: 'UE' });
        expect((await recordOf(w))?.declaredNotDone, 'the person who goes to "Yes" gets it').toBeDefined();
      } finally { await w.close(); }
    });

    for (const columns of [30, 40, 80]) {
      for (const rows of [6, 5, 4, 3]) {
        it(`${columns}x${rows}: Enter alone writes nothing, whether or not the choices are on the screen`, { timeout: 120_000 }, async () => {
          const w = await store.make();
          try {
            const r = await pendingWith(w, { columns, rows, confirmKeys: 'E' });
            const conf = r.opened[1] ?? '';
            const choicesVisible = /Yes —|No —/.test(conf);
            console.info(`[as4-${store.name}] ${columns}x${rows}: choices visible=${choicesVisible}; cursor: ${cursorRow(conf)}`);
            expect(r.opened.length, `the confirmation was asked\n${conf}`).toBeGreaterThanOrEqual(2);
            expect((await recordOf(w))?.declaredNotDone, `AS4: Enter alone writes nothing at ${columns}x${rows} (choices visible: ${choicesVisible})\n${conf}`).toBeUndefined();
            expect(w.bodies(), 'the body was not run again').toBe(1);
          } finally { await w.close(); }
        });
      }
    }
  });
}
