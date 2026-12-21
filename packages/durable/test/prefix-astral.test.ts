// Prefix scans must cover every legal key, including ones a byte-ordered store sorts above U+FFFF.
//
// The upper bound of a prefix range was `prefix + U+FFFF`, on the assumption that nothing can follow
// the prefix and sort higher. That holds in UTF-16 — JS compares code units, and an astral character
// is a surrogate pair beginning at U+D800, below U+FFFF — and it is false in UTF-8, which is what
// SQLite and Postgres compare: U+FFFF is EF BF BF, while any astral character starts at F0.
//
// So an emoji in a run id put the key outside its own prefix range. Measured before the fix, three
// keys under `org:acme:`:
//
//   a key listing by prefix → 2 of 3
//
// A listing by prefix answered "done" and left a key out. Same silent-success
// shape as the collation bug, through a different door — and invisible in memory, because
// JS compares in UTF-16 where the old bound happened to work.
// 0.18's key listing (`listKeys` / `deletePrefix`) is gone with the key-value port; the store still scans a key range
// (an extension record's `keyPrefix`, the facts' prefix) with `prefixEnd`, and these tests pin that bound and that scan.
//
//
// The bound is the prefix with its last code unit incremented, which is exact: a key sorting at or above it
// cannot start with the prefix.
import { describe, it, expect } from 'vitest';
import { prefixEnd } from '../src/store/schema/types.js';
import { eachLeg } from './store/owners/fixture.js';

/** A key that begins with an astral character right after the prefix. */
const EMOJI = 'org:acme:\u{1F600}emoji:model:0';

describe('prefixEnd', () => {
  it('increments the last code unit rather than appending a sentinel', () => {
    expect(prefixEnd('org:acme:')).toBe('org:acme;'); // ':' 0x3A → ';' 0x3B
    expect(prefixEnd('a')).toBe('b');
  });

  it('bounds above every astral suffix in UTF-8 byte order', () => {
    const bound = prefixEnd('org:acme:');
    const bytes = (s: string) => Buffer.from(s, 'utf8');
    // The property that matters, stated in the encoding the database actually compares.
    expect(Buffer.compare(bytes(EMOJI), bytes(bound)) < 0, 'the emoji key must sort below the bound').toBe(true);
    // ...which the old sentinel did not satisfy.
    expect(Buffer.compare(bytes(EMOJI), bytes('org:acme:\uFFFF')) < 0).toBe(false);
  });

  it('handles a prefix whose last character is itself astral', () => {
    expect(prefixEnd('x\u{1F600}')).toBe('x\u{1F601}');
  });

  it('an empty prefix has NO bound: it is refused, not turned into one that matches nothing', () => {
    // `key < ''` is never true: a bound for the empty prefix would list 0 of N keys and report success. The store's
    // reads omit the bound for "every key" (`listRecords` with no `keyPrefix`, below) and prefixEnd refuses the rest.
    expect(() => prefixEnd('')).toThrow(TypeError);
  });
});

eachLeg('range scans over astral keys', (leg, it) => {
  const seed = async () => {
    const s = await (await leg.fresh()).open();
    const put = (key: string, v: number) => s.owners.putRecord({ orgId: 'o', namespace: 'astral', key, value: { v } });
    await put('org:acme:normal:model:0', 1);
    await put(EMOJI, 2);
    await put('org:acme:zzz:model:0', 3);
    // A neighbour whose id merely starts with the same characters: it must NOT be listed, which is the failure an
    // over-wide bound would produce while fixing the under-wide one.
    await put('org:acmeX:neighbour:model:0', 4);
    return s;
  };
  const keys = async (s: Awaited<ReturnType<typeof seed>>, keyPrefix?: string) =>
    (await s.owners.listRecords({ orgId: 'o', namespace: 'astral', ...(keyPrefix === undefined ? {} : { keyPrefix }) })).map((r) => r.key).sort();

  it('a key range lists the astral key too, and stops at the prefix boundary', async () => {
    const s = await seed();
    expect(await keys(s, 'org:acme:')).toEqual(['org:acme:normal:model:0', 'org:acme:zzz:model:0', EMOJI].sort());
  });

  it('a prefix ending in an astral character lists what follows it, and not its neighbour', async () => {
    const s = await (await leg.fresh()).open();
    const put = (key: string) => s.owners.putRecord({ orgId: 'o', namespace: 'astral', key, value: { v: 1 } });
    await put('x\u{1F600}:a');
    await put('x\u{1F601}:b');
    expect(await keys(s, 'x\u{1F600}')).toEqual(['x\u{1F600}:a']);
  });

  it('no prefix means EVERY key', async () => {
    const s = await seed();
    expect((await keys(s)).length, 'an empty prefix matched nothing').toBe(4);
  });

  it('a prefix is still bounded: the fix did not make every scan unbounded', async () => {
    const s = await seed();
    expect((await keys(s, 'org:acmeX:')).length).toBe(1);
  });
});
