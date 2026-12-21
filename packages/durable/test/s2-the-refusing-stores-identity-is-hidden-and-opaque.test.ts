// S-2 gate scope, ruling T5: the error a store's refusal ends in never leaks the store.
// CHANGELOG: "A store of an earlier format is not served at all, by the store's format check ... `ownStoreRefusal` ... removed;
// `UpgradeRequiredError` is no longer thrown by the engine": the hidden `upgradeRefusedBy` identity is gone with the
// worker's question "is it my own store?". The promise that stays: on a real refusal (`claimRunOwner` on a store whose
// format is not this version's: `StoreFormatError`) nothing on the error, enumerable or hidden, reaches the store's journal
// object, the object its `journalSource` resolves to, a connection or a pool, and no serialization (`JSON.stringify`,
// spread, `errorData`) shows the store's location, so a printed or logged error can never reach a live store.
//
// PROPOSED SURFACE: none new.
import { describe, it, expect, afterEach, afterAll } from 'vitest';
import { claimRunOwner, toJournal, user } from '../src/index.js';
import { errorData } from '../src/event-codec.js';
import { lowerStoreFormat } from './k7a/lower-format.js';
import { newDueStore, kindsAvailable, closeAdmin, type DueStore, type Kind } from './k7a/due-store.js';

const stores: DueStore[] = [];
afterEach(async () => { for (const s of stores.splice(0)) await s.drop(); });
afterAll(async () => { await closeAdmin(); });
const T = { timeout: 60_000 };
const SOURCE = Symbol.for('@gnldev/durable.journalSource');

describe.each(kindsAvailable())('S-2 T5: the refusing store\'s identity is hidden and opaque — %s', (kind: Kind) => {
  it('on a real gate refusal: not enumerable, not serialized, and not the journal object nor anything with a connection on it', T, async () => {
    const s = await newDueStore(kind); stores.push(s);
    await claimRunOwner(toJournal(s.open().runs) as never, 'store-created', user('ayse'));
    await s.release();
    // The store's recorded format is no longer this version's (what an earlier release left); a NEW store object refuses.
    await lowerStoreFormat(s);
    const storage = s.open();
    let err: any;
    try { await claimRunOwner(toJournal(storage.runs) as never, 'r1', user('ayse')); } catch (e) { err = e; }
    expect(err?.name, 'setup: the birth was refused').toBe('StoreFormatError');
    const j = toJournal(storage.runs) as any;
    const sources = [storage.runs, j, (storage.runs as any)[SOURCE], j[SOURCE]].filter((x) => x !== undefined);
    // Everything the error holds, enumerable or not, own or inherited, one level deep through `cause`.
    const held: unknown[] = [];
    for (let e = err, i = 0; e && typeof e === 'object' && i < 3; e = e.cause, i++) {
      for (let o = e; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) for (const k of Reflect.ownKeys(o)) { const d = Object.getOwnPropertyDescriptor(o, k)!; if ('value' in d) held.push(d.value); }
    }
    expect(held.some((v) => sources.includes(v as never)), 'the error carries the store\'s own journal object (a live store reachable from a logged error)').toBe(false);
    const names = new Set<string>();
    for (const v of held) if (v && typeof v === 'object') for (let o: any = v; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) for (const k of Object.getOwnPropertyNames(o)) names.add(k);
    expect([...names].filter((k) => /pool|client|conn|^db$|database/i.test(k)), 'a value on the error reaches a connection or pool').toEqual([]);
    expect(Object.getOwnPropertySymbols({ ...err }), 'the spread copies a hidden property').toEqual([]);
    const printed = JSON.stringify(err) + JSON.stringify(errorData(err)) + JSON.stringify({ ...err });
    expect(printed, 'a serialization shows the store\'s location').not.toContain(s.url);
    expect(printed, 'a serialization shows a trace of the store').not.toMatch(/upgradeRefusedBy|DatabaseSync|"pool"|"client"|"runs"/);
  });
});
