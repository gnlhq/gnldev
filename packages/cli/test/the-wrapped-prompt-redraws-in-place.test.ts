// K-1 round AS, ruling AS3 (verifier finding J3, mutations A2/A3/A4): the height arithmetic of the wrapped prompt.
//
// AR9 made the prompt WRAP its title (the AM2 sentence is ~140 characters) instead of cutting it with an ellipsis. Every
// wrapped row is a row the repaint must count: the prompt moves the cursor up by the number of rows it wrote, and writes
// the new frame over the old one. If the count is short by one, the title marches down the screen with every key; if the
// block is as tall as the terminal, the last newline scrolls it and the next repaint starts one row too low.
//
// Here the REAL `selectPrompt` draws the real confirmation question (the sentence as the title, two choices) on a
// pseudo-terminal that is a screen (as-support.ts `Screen`: it wraps at its width, scrolls at its height, and obeys
// cursor-up and erase-line), at 20, 40 and 80 columns and a range of heights. Keys are pressed — down, up, down, up — and
// at every repaint:
//   one copy      the title is on the screen exactly once (not one more per key press);
//   no strays     the screen holds exactly the rows of the last frame and nothing else — no row of an earlier frame;
//   no scroll     the terminal never scrolled (a block never fills the last row: it would scroll on many emulators);
//   fits          no more rows than the terminal has;
//   whole title   at every height that can hold it, the whole sentence is on the screen and no row of it is cut ("…").
// Then the terminal is WIDENED while the prompt is open (20 -> 80 columns and back): the block repaints in place.
//
// The expectations that the arithmetic must hold at: every cell below. A cell is skipped only where the terminal is too
// short to hold even the wrapped title (the prompt then shows what it can; "no scroll", "one copy" and "fits" still hold
// and are asserted, "whole title" is not).
import { describe, it, expect } from 'vitest';
import { selectPrompt, renderLines, initState } from '../src/prompt.js';
import { SENTENCE, terminal, stripAnsi } from './as-support.js';

const items = [
  { id: 'confirm', label: 'Yes — it did not happen: run it again' },
  { id: 'keep', label: 'No — leave it unanswered', hint: 'the work waits and is not lost; the shutdown or upgrade waits' },
];
const widths = [20, 40, 80];
const heights = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 16, 18, 20, 24, 40];

/** The title's own rows as the prompt draws them at this width: how many rows the sentence needs. */
function titleRowsAt(cols: number): number {
  const lines = renderLines(initState(items, [], { single: true }), SENTENCE, Math.min(400, Math.max(20, cols - 1)));
  return lines.map(stripAnsi).findIndex((l) => /↑\/↓ move/.test(l));
}

for (const cols of widths) {
  describe(`AS3 · the wrapped confirmation redraws in place at ${cols} columns`, () => {
    for (const rows of heights) {
      // Where the wrapped title plus its help line do not fit the terminal, nothing can be drawn in place: see the FINDING cells.
      const tooShort = rows < titleRowsAt(cols) + 2;
      if (tooShort) continue;
      it(`${rows} rows: after down/up/down/up there is one copy, no stray row, no scroll`, { timeout: 30_000 }, async () => {
        const t = terminal({ columns: cols, rows, keys: (n) => (n === 0 ? 'DUDUQ' : 'Q') });
        const fullFrame = () => {
          // What the last frame is, from the pure renderer, at the width the prompt is told (drawWidth: cols - 1, 20..400).
          return renderLines({ ...initState(items, [], { single: true }), cursor: 0 }, SENTENCE, Math.min(400, Math.max(20, cols - 1)), rows).map(stripAnsi).map((l) => l.replace(/\s+$/, ''));
        };
        try { await selectPrompt(items, { title: SENTENCE }); } finally { t.stop(); }
        const shown = t.screen.nonBlank();
        const expected = fullFrame().filter((l) => l !== '');
        const where = `screen (${cols}x${rows}):\n${t.screen.lines().join('\n')}`;
        expect(t.screen.scrolled, `AS3: the terminal never scrolled\n${where}`).toBe(0);
        expect(shown.length, `AS3: no more rows than the terminal has\n${where}`).toBeLessThanOrEqual(rows);
        expect(shown.filter((l) => l.startsWith('Are you sure?')).length, `AS3: the title once, not once per key\n${where}`).toBe(1);
        expect(shown, `AS3: the screen is exactly the last frame — no stray row of an earlier one\n${where}`).toEqual(expected);
        if (titleRowsAt(cols) + 4 <= rows) {
          const flat = shown.join(' ').replace(/\s+/g, ' ');
          expect(flat, `AS3: the whole sentence is on the screen\n${where}`).toContain(SENTENCE);
          const helpAt = shown.findIndex((l) => /↑\/↓ move/.test(l));
          expect(shown.slice(0, helpAt).some((l) => l.includes('…')), `AS3: no title row is cut with an ellipsis\n${where}`).toBe(false);
        }
      });
    }

    for (const rows of heights.filter((r) => r < titleRowsAt(cols) + 2)) {
      it(`AS6: ${rows} rows, shorter than the wrapped title: the terminal does not scroll`, { timeout: 30_000 }, async () => {
        // The block written is `rows` rows tall (renderLines cuts to `rows`, not `rows - 1`): the last newline scrolls the
        // screen and the title's first row ("Are you sure?") leaves it, on the first draw. visibleWindow leaves one row
        // unwritten "on purpose"; the final truncation does not. Whether a terminal this short is worth a different answer
        // is the architect's; the observation is that the person never sees the question's first words.
        const t = terminal({ columns: cols, rows, keys: (n) => (n === 0 ? 'DUDUQ' : 'Q') });
        try { await selectPrompt(items, { title: SENTENCE }); } finally { t.stop(); }
        const where = `screen (${cols}x${rows}):\n${t.screen.lines().join('\n')}`;
        expect(t.screen.scrolled, `the terminal never scrolled\n${where}`).toBe(0);
        expect(t.screen.nonBlank().join(' '), `the question's first words are on the screen\n${where}`).toContain('Are you sure?');
      });
    }

    it('widened while the prompt is open: it repaints in place, one copy of the title, no stray row', { timeout: 30_000 }, async () => {
      const rows = 40; const wide = 100;
      let t!: ReturnType<typeof terminal>;
      t = terminal({
        columns: cols, rows,
        keys: (n) => {
          if (n !== 0) return 'Q';
          // A terminal gets wider: its size changes, then the event (the prompt listens for it). The rows already drawn stay.
          t.stdout.columns = wide; t.screen.cols = wide; t.stdout.emit('resize');
          return 'DQ';
        },
      });
      try { await selectPrompt(items, { title: SENTENCE }); } finally { t.stop(); }
      const shown = t.screen.nonBlank();
      const where = `screen (${cols} -> ${wide}x${rows}):\n${t.screen.lines().join('\n')}`;
      const expected = renderLines({ ...initState(items, [], { single: true }), cursor: 1 }, SENTENCE, wide - 1, rows).map(stripAnsi).map((l) => l.replace(/\s+$/, '')).filter((l) => l !== '');
      expect(shown.filter((l) => l.includes('Are you sure?')).length, `AS3: one copy of the title after the resize\n${where}`).toBe(1);
      expect(shown, `AS3: exactly the last frame — the narrow frame's extra rows are blanked\n${where}`).toEqual(expected);
    });
  });
}
