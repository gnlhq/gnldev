// K-1 closing record AT1 + K12-4 (AT4): the FIRST question of `gnl pending` (it happened / it did not happen / cancel /
// leave it) starts on the answer that writes nothing — "Leave it" — and Enter pressed without moving writes nothing,
// whether or not the choices are visible. No answer is written blind. (AS4 pinned this for the confirmation question;
// the first question has the same danger: a wrong "it happened" means the work is never done again, and no confirmation
// follows it.)
//
// The real `gnl pending` flow (`settlePending`, interactive) on the pseudo-terminal of as-support.ts, over a call whose body
// threw — SQLite always, Postgres where GNL_PG_URL names a server. Asserted:
//   - Enter alone, at every size (a tall terminal where all four choices are on the screen included, and sizes where
//     none is): no "it happened" and no "it did not happen" is recorded, the body is not run again, the run still waits;
//   - the cursor starts on "Leave it" where the choices are on the screen;
//   - guard (K12-5): the sizes measured as hiding the choices still hide them, so the hidden-size cells are never vacuous;
//     "hidden" means none of the four labels is on the screen — if the frame changes, this criterion is updated so it still
//     means "no choice visible";
//   - a person who moves to "It happened" on purpose still gets it (the default did not remove the choice).
import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest';
import * as durable from '@gnldev/durable';
import { PG_URL, runCleanups, sqliteWorld, postgresWorld, terminal, continued, recordOf, type World } from './as-support.js';

afterAll(runCleanups);
const { settlePending } = await import('../src/commands/pending.js');

beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => vi.restoreAllMocks());

const stores: Array<{ name: string; skip: boolean; make: () => Promise<World> }> = [
  { name: 'SQLite', skip: false, make: () => sqliteWorld() },
  { name: 'Postgres', skip: !PG_URL, make: () => postgresWorld('at1') },
];

async function firstQuestion(w: World, o: { columns: number; rows: number; keys: (screen: string) => string }) {
  const t = terminal({ columns: o.columns, rows: o.rows, keys: (n, screen) => (n === 0 ? o.keys(screen) : 'Q') });
  try { await settlePending({ storage: w.storage, agents: {} } as never, durable as never, { interactive: true, wait: false, quiet: true }); } finally { t.stop(); }
  return { opened: t.opened, screen: t.screen.text() };
}
const firstQuestionEnter = (w: World, o: { columns: number; rows: number }) => firstQuestion(w, { ...o, keys: () => 'E' });
/** The choices are on the screen if any of the four labels is. */
const choicesShown = (screen: string) => /It happened|It did not happen|Leave it/.test(screen);
const cursorRow = (screen: string) => screen.split('\n').filter((l) => l.startsWith('❯')).at(-1) ?? '(the choices are not on the screen)';
/** The keys that take the cursor from where it stands to "It happened" (the first choice), read off the screen. */
function keysToDone(screen: string): string {
  const rows = screen.split('\n').filter((l) => /(It happened|It did not happen|Cancel the run|Leave it)/.test(l));
  const at = rows.findIndex((l) => l.startsWith('❯'));
  return `${'U'.repeat(Math.max(at, 0))}E`;
}

for (const store of stores) {
  describe.skipIf(store.skip)(`AT1/AT4 · the first question starts on "Leave it"; Enter without moving writes nothing (${store.name})`, () => {
    // Sizes at which the ninth/tenth verification measured the choices hidden (20x3, 80x4), others around them, and tall ones.
    const sizes: Array<[number, number, 'hidden' | 'any']> = [[20, 3, 'hidden'], [80, 4, 'hidden'], [30, 3, 'any'], [40, 4, 'any'], [40, 5, 'any'], [20, 5, 'any'], [80, 24, 'any'], [100, 40, 'any']];
    for (const [columns, rows, expectShown] of sizes) {
      it(`${columns}x${rows}: Enter alone writes nothing (choices visible or not)`, { timeout: 120_000 }, async () => {
        const w = await store.make();
        try {
          const r = await firstQuestionEnter(w, { columns, rows });
          const first = r.opened[0] ?? '';
          const shown = choicesShown(first);
          console.info(`[at1-${store.name}] ${columns}x${rows}: choices shown=${shown}; cursor: ${cursorRow(first)}`);
          expect(r.opened.length, 'the first question was asked').toBeGreaterThanOrEqual(1);
          if (expectShown === 'hidden') expect(shown, `guard: at ${columns}x${rows} the choices are measured hidden\n${first}`).toBe(false);
          const rec: any = await recordOf(w);
          expect(JSON.stringify(rec ?? {}), `AT1/AT4: Enter alone recorded "it happened" at ${columns}x${rows} (choices shown: ${shown})\n${first}`).not.toContain('declaredDone');
          expect(rec?.declaredNotDone, `AT1/AT4: Enter alone recorded "it did not happen" at ${columns}x${rows} (choices shown: ${shown})\n${first}`).toBeUndefined();
          expect(w.bodies(), 'the body was not run again').toBe(1);
          expect(await continued(w), 'the run still waits on its outcome question').not.toBe('completed');
        } finally { await w.close(); }
      });
    }

    it('100x40: the cursor starts on "Leave it"', { timeout: 120_000 }, async () => {
      const w = await store.make();
      try {
        const r = await firstQuestionEnter(w, { columns: 100, rows: 40 });
        expect(cursorRow(r.opened[0] ?? ''), `AT4: the first question starts on the answer that writes nothing\n${r.opened[0]}`).toMatch(/Leave it/);
      } finally { await w.close(); }
    });

    it('100x40: moving to "It happened" on purpose still records it (the default did not remove the choice)', { timeout: 120_000 }, async () => {
      const w = await store.make();
      try {
        await firstQuestion(w, { columns: 100, rows: 40, keys: keysToDone });
        expect(JSON.stringify((await recordOf(w)) ?? {}), 'the person who moved to "It happened" gets it').toContain('declaredDone');
      } finally { await w.close(); }
    });
  });
}
