// THE B-MAP GATE (A0 item (h); plan 2.3): the B-map is derived from the first cut of 2.12, b-map.rulings.json and the static
// scan by ONE script, and it is the same every time. The gate shows what is still open: either there is nothing open (every
// function the scan selects is in exactly one package, no function is in two lists, every listed name exists at 8e314608),
// or the open items are EXACTLY the pinned list (b-map.open-items.json), so a new unlisted function, a new duplicate or a
// resolved item changes this test until the pin is re-written with `node scripts/build-b-map.mjs --pin` and the judge sees it.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, '..', '..', '..', '..', 'scripts', 'build-b-map.mjs');
const { buildBMap, BASE } = (await import(pathToFileURL(script).href)) as {
  buildBMap: (o?: { planPath?: string }) => {
    result: { openItems: { kind: string; function: string; package: string; why: string }[]; functions: Record<string, { package: string }>; counts: { perPackage: Record<string, number> } };
    text: string;
    transcription: string[];
    rulingErrors: string[];
  };
  BASE: string;
};
const read = (f: string) => readFileSync(join(here, f), 'utf8');

describe('the B-map (A0 (h))', () => {
  const first = buildBMap();
  const second = buildBMap();

  it('derived twice from the same inputs is byte-equal, and is the checked-in b-map.json', () => {
    expect(second.text).toBe(first.text);
    expect(read('b-map.json')).toBe(first.text);
  });

  it('every ruling names its ruling and applies; the first cut agrees with the plan text where the plan is reachable', () => {
    expect(first.rulingErrors).toEqual([]);
    expect(first.transcription).toEqual([]);
  });

  it(`no listed function is missing at ${BASE}, and no function is in two lists`, () => {
    const kinds = (k: string) => first.result.openItems.filter((o) => o.kind === k);
    expect(kinds('missing')).toEqual([]);
    expect(kinds('duplicate')).toEqual([]);
  });

  it('every function maps to exactly one package (executePlan by branch and the generic key helpers per caller aside)', () => {
    for (const [fn, v] of Object.entries(first.result.functions)) expect(v.package, fn).toMatch(/^B\d+$/);
    expect(Object.keys(first.result.counts.perPackage)).toHaveLength(18);
  });

  it('the open items are none, or exactly the pinned list for the judge', () => {
    const pinned = JSON.parse(read('b-map.open-items.json')) as unknown[];
    if (first.result.openItems.length === 0) {
      expect(pinned).toEqual([]);
      return;
    }
    expect(first.result.openItems).toEqual(pinned);
  });
});
