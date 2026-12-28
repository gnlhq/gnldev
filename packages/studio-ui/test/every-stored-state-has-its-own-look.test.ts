// `src/states.ts`: the name, tone, colour, dot and glyph of every state the store's schema allows (read from the schema,
// not typed here). Two states of different kinds never look or read the same, completed alone is green, and a state
// this Studio does not know is neutral.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { KIND_LOOK, RUN_STATES, kindOf, labelKeyOf, lookOf, successRate, type StateKind } from '../src/states';
import en from '../src/i18n/locales/en/common.json';
import tr from '../src/i18n/locales/tr/common.json';
import { STORED_STATES } from '../../durable/test/stored-states';

const ALL = [...new Set(Object.values(STORED_STATES).flat())];
const KINDS = Object.keys(KIND_LOOK) as StateKind[];
const css = readFileSync(fileURLToPath(new URL('../src/index.css', import.meta.url)), 'utf8');
const words: Array<[string, Record<string, string>]> = [['en', en as Record<string, string>], ['tr', tr as Record<string, string>]];

describe('every state the store can hold has a name and a look', () => {
  it.each(ALL)('%s', (state) => {
    const kind = kindOf(state);
    expect(kind, 'its kind').toBeDefined();
    expect(lookOf(state)).toBe(KIND_LOOK[kind!]);
    for (const [lang, w] of words) expect(w[labelKeyOf(state)!], `its name in ${lang}`).toBeTruthy();
  });

  it('every kind has a tone, a dot, a glyph and colours the theme defines in both its forms', () => {
    for (const kind of KINDS) {
      const { tone, dot, glyph, fill, stroke } = KIND_LOOK[kind];
      for (const part of [tone, dot, glyph, fill]) expect(part, kind).toBeTruthy();
      for (const [, token] of `${fill} ${stroke ?? ''}`.matchAll(/var\((--[\w-]+)\)/g)) {
        expect(css.split(`${token}:`).length - 1, `${kind}: ${token} in the dark and the light theme`).toBeGreaterThanOrEqual(2);
      }
    }
  });

  it('no two kinds, and no kind and an unknown state, share a chart colour, a dot or a glyph', () => {
    const looks = [...KINDS.map((k) => KIND_LOOK[k]), lookOf('hibernating')];
    for (const part of [looks.map((l) => `${l.fill}|${l.stroke ?? ''}`), looks.map((l) => l.dot), looks.map((l) => l.glyph)]) {
      expect(new Set(part).size, part.join('  ')).toBe(looks.length);
    }
  });

  it('a badge\'s tone is shared by the two kinds that have not ended and wait, and by no others', () => {
    const byTone = new Map<string, StateKind[]>();
    for (const k of KINDS) byTone.set(KIND_LOOK[k].tone, [...(byTone.get(KIND_LOOK[k].tone) ?? []), k]);
    expect([...byTone.values()].filter((ks) => ks.length > 1).map((ks) => ks.sort())).toEqual([['pending', 'waiting']]);
  });

  it('one word never names states of two kinds', () => {
    for (const [lang, w] of words) {
      const kinds = new Map<string, Set<string>>();
      for (const s of ALL) { const word = w[labelKeyOf(s)!]!; kinds.set(word, (kinds.get(word) ?? new Set()).add(kindOf(s)!)); }
      expect([...kinds].filter(([, k]) => k.size > 1).map(([word]) => word), lang).toEqual([]);
    }
  });

  it('completed is the only green one, in a badge, a chart and a dot', () => {
    const green = (s: string) => /success/.test(JSON.stringify(lookOf(s)));
    expect(ALL.filter(green).sort()).toEqual(ALL.filter((s) => kindOf(s) === 'completed').sort());
    expect(ALL.filter(green).length).toBeGreaterThan(0);
  });

  it('the runs\' own list is the schema\'s', () => expect([...RUN_STATES].sort()).toEqual([...STORED_STATES.run].sort()));
});

describe('a state only a newer server knows', () => {
  it.each(['hibernating', 'archived', 'constructor', '__proto__', ''])('%j is neutral, unnamed, and neither done nor failed', (s) => {
    expect(kindOf(s)).toBeUndefined();
    expect(labelKeyOf(s)).toBeUndefined();
    expect(lookOf(s).tone).toBe('muted');
    expect(JSON.stringify(lookOf(s))).not.toMatch(/success|destructive|warning|info/);
  });
});

describe('the success rate', () => {
  it('is completed over completed and failed; every other state is left out of it', () => {
    const others = Object.fromEntries(STORED_STATES.run.filter((s) => s !== 'completed' && s !== 'failed').map((s) => [s, 100]));
    expect(Object.keys(others).length).toBeGreaterThan(0);
    expect(successRate({ completed: 3, failed: 1 })).toBe(0.75);
    expect(successRate({ ...others, hibernating: 7, completed: 3, failed: 1 })).toBe(0.75);
    expect(successRate({ failed: 2 })).toBe(0);
    expect(successRate({ completed: 2 })).toBe(1);
  });

  it('is not known while no run has completed or failed', () => {
    for (const none of [undefined, {}, { completed: 0, failed: 0 }, { running: 4, canceled: 2 }]) expect(successRate(none)).toBeUndefined();
  });
});
