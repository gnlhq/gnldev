// THE STRUCTURAL LINK (A1; design §9f item 1, THE RESOLVER, THE GUARDED READ): each made object resolves
// through `given[SYM]?.(given)` to its own port, on every store; a wrapper, a copy or a hand-made journal is
// refused; the property is not enumerable and in no type; the guarded read turns anything thrown into the one
// named refusal with the thrown value as its cause; a structural reader that imports nothing from `durable`
// gets the same answer.
import { describe, expect, it } from 'vitest';
import { LEGS, legIt } from './harness.js';
import { wrap } from '../naive-stores.js';
import { StorePortMissingError } from '../../src/store/errors.js';
import { NO_PORT_ERROR_NAME, portOfGiven, STORE_LINK, STORE_LINK_NAME, STRUCTURAL_READ_SOURCE, structuralPortOf } from '../../src/store/link.js';
import { STORE_LINK_SYMBOL_NAME } from '../../src/store/contract-names.js';
import { NONE } from '../../src/store/restriction.js';
import type { Store } from '../../src/store/port.js';
import {
  handleOf, journalBridge, operatorJournalOf, orgStorageView, orgView, personView, readerJournal, rootView, silentView, STORE_HANDLES,
} from '../../src/store/views.js';

// The consumer's call exactly as the design writes it, in a reader that imports nothing from the package
// (as `workflow` and `auth-ee` will): the registered name, the call with the object given, one guard.
function readerWithoutDurable(given: unknown): object {
  const sym = Symbol.for('@gnldev/durable.storeLink');
  let answer: unknown;
  try { answer = (given as any)[sym]?.(given); } catch (thrown) { throw Object.assign(new Error('no port', { cause: thrown }), { name: 'StorePortMissingError' }); }
  if (typeof answer !== 'object' || answer === null) throw Object.assign(new Error('no port'), { name: 'StorePortMissingError' });
  return answer;
}

function refused(given: unknown): StorePortMissingError {
  let e: unknown;
  try { portOfGiven(given, 'the test'); } catch (x) { e = x; }
  expect(e).toBeInstanceOf(StorePortMissingError);
  // The structural reader refuses it too, with the same name.
  expect(() => readerWithoutDurable(given)).toThrow(expect.objectContaining({ name: NO_PORT_ERROR_NAME }));
  expect(() => structuralPortOf(given, 'the test')).toThrow(expect.objectContaining({ name: NO_PORT_ERROR_NAME }));
  return e as StorePortMissingError;
}

describe('the link\'s symbol', () => {
  it('is the registered symbol of the listed name', () => {
    expect(STORE_LINK_NAME).toBe(STORE_LINK_SYMBOL_NAME);
    expect(STORE_LINK).toBe(Symbol.for(STORE_LINK_SYMBOL_NAME));
    expect(Symbol.keyFor(STORE_LINK)).toBe('@gnldev/durable.storeLink');
  });
});

for (const leg of LEGS) {
  describe(`the structural link on ${leg.name}`, () => {
    const withStore = async (fn: (s: Store) => Promise<void>) => { const s = await (await leg.fresh()).open(); try { await fn(s); } finally { await s.close(); } };

    legIt(leg, 'the store, every handle, toJournal and every view resolve, each to its own port', async () => withStore(async (s) => {
      const storePort = portOfGiven(s, 't');
      expect(storePort.store).toBe(s);
      expect(storePort.restriction).toEqual(NONE);
      const runs = handleOf(s, 'runs');
      for (const h of STORE_HANDLES) {
        // A handle counts as the store: its port IS the store's.
        expect(portOfGiven(handleOf(s, h), 't')).toBe(storePort);
        expect(handleOf(s, h)).toBe(handleOf(s, h));
      }
      expect(portOfGiven(journalBridge(s), 't')).toBe(storePort);
      expect(portOfGiven(journalBridge(runs), 't')).toBe(storePort);
      const ov = orgView(runs, 'o');
      const os = orgStorageView(s, 'o');
      const rv = rootView(runs);
      const pv = personView(runs, 's');
      const views = [ov, os, handleOf(os, 'runs'), handleOf(os, 'work'), rv, pv, personView(rv, 's', { root: true }), personView(ov, 's'), readerJournal(runs), operatorJournalOf(runs), silentView(runs)];
      for (const v of views) {
        const p = portOfGiven(v, 't');
        expect(p.store).toBe(s);
        expect(readerWithoutDurable(v)).toBe(p);
        expect(structuralPortOf(v, 't')).toBe(p);
      }
      // A view never resolves to its source's port.
      for (const v of [ov, os, rv, pv]) expect(portOfGiven(v, 't')).not.toBe(storePort);
      // toJournal of a view resolves to that view's port, not to its source's.
      expect(portOfGiven(journalBridge(ov), 't')).toBe(portOfGiven(ov, 't'));
      expect(portOfGiven(journalBridge(pv), 't')).toBe(portOfGiven(pv, 't'));
    }));

    legIt(leg, 'refused: a forwarding Proxy written get: (t, p, r) => Reflect.get(t, p, r)', async () => withStore(async (s) => {
      for (const made of [s, handleOf(s, 'runs'), orgView(handleOf(s, 'runs'), 'o')]) {
        refused(new Proxy(made, { get: (t, p, r) => Reflect.get(t, p, r) }));
      }
    }));

    legIt(leg, 'refused: a forwarding Proxy written get: (t, p) => Reflect.get(t, p, t)', async () => withStore(async (s) => {
      for (const made of [s, handleOf(s, 'runs'), rootView(handleOf(s, 'runs'))]) {
        refused(new Proxy(made, { get: (t, p) => Reflect.get(t, p, t) }));
      }
    }));

    legIt(leg, 'refused: naive-stores.ts\'s proxy, wrap(over, hide, base), over a made object', async () => withStore(async (s) => {
      for (const made of [s, handleOf(s, 'runs'), journalBridge(s)]) refused(wrap(() => ({}), [], made));
    }));

    legIt(leg, 'refused: a spread copy { ...handle }, and Object.assign({}, handle)', async () => withStore(async (s) => {
      const runs = handleOf(s, 'runs');
      for (const made of [s, runs, orgView(runs, 'a')]) {
        expect(Object.getOwnPropertySymbols({ ...made })).not.toContain(STORE_LINK);
        refused({ ...made });
        refused(Object.assign({}, made));
      }
    }));

    legIt(leg, 'refused: Object.create(handle)', async () => withStore(async (s) => {
      const runs = handleOf(s, 'runs');
      for (const made of [s, runs, personView(runs, 's')]) {
        const child = Object.create(made);
        expect(typeof child[STORE_LINK]).toBe('function');
        refused(child);
      }
    }));

    legIt(leg, 'refused: a hand-made { get, put }, and one that puts its own function under the symbol', async () => withStore(async (s) => {
      refused({ get: async () => undefined, put: async () => {} });
      // A hand-made resolver that answers a real port of another object: `durable`'s helper knows its own resolver.
      // (A structural reader cannot tell a forged function from the store's: it imports nothing to compare with.
      // What it reads it hands back to the store's operations, which resolve through `durable`'s helper.)
      const forged = { [STORE_LINK]: () => portOfGiven(s, 't') };
      expect(() => portOfGiven(forged, 'the test')).toThrow(StorePortMissingError);
      expect(((): unknown => { try { portOfGiven(forged, 'w'); } catch (x) { return (x as Error).cause; } })()).toBeInstanceOf(TypeError);
    }));

    legIt(leg, 'the property is not enumerable, not writable, and in no type', async () => withStore(async (s) => {
      const runs = handleOf(s, 'runs');
      for (const made of [s as object, runs, orgView(runs, 'o')]) {
        const d = Object.getOwnPropertyDescriptor(made, STORE_LINK)!;
        expect(d.enumerable).toBe(false);
        expect(d.writable).toBe(false);
        expect(d.configurable).toBe(false);
        expect(Object.prototype.propertyIsEnumerable.call(made, STORE_LINK)).toBe(false);
        expect(JSON.stringify(made)).not.toContain('storeLink');
      }
      // @ts-expect-error the link is declared in no type: `Store` has no member under the symbol.
      void s[STORE_LINK];
    }));
  });
}

describe('the guarded read', () => {
  it('a Proxy whose get trap throws gives the named refusal, with what was thrown as its cause', () => {
    const boom = new Error('unknown name');
    const e = refused(new Proxy({}, { get: () => { throw boom; } }));
    expect(e.cause).toBe(boom);
    try { structuralPortOf(new Proxy({}, { get: () => { throw boom; } }), 't'); } catch (x) { expect((x as Error).cause).toBe(boom); }
  });
  it('null gives the named refusal, with the TypeError as its cause', () => {
    const e = refused(null);
    expect(e.cause).toBeInstanceOf(TypeError);
    expect(e.message).toContain('the test was handed an object the store did not make');
  });
  it('a getter that throws, and a primitive, give the named refusal', () => {
    const boom = new Error('getter');
    const o = Object.defineProperty({}, STORE_LINK, { get: () => { throw boom; } });
    expect(refused(o).cause).toBe(boom);
    expect(refused(42).cause).toBeUndefined();
    expect(refused(undefined).cause).toBeInstanceOf(TypeError);
  });
});

describe('the plain call the structural packages copy', () => {
  it('its source, evaluated on its own, reads the link as durable\'s own helper does', async () => {
    const copy = new Function(`return (${STRUCTURAL_READ_SOURCE});`)() as (g: unknown, w: string) => object;
    const leg = LEGS.find((l) => l.name === 'sqlite-memory')!;
    const s = await (await leg.fresh()).open();
    try {
      const v = orgView(handleOf(s, 'runs'), 'o');
      expect(copy(v, 'w')).toBe(portOfGiven(v, 'w'));
      expect(() => copy({ ...v }, 'w')).toThrow(expect.objectContaining({ name: 'StorePortMissingError' }));
    } finally { await s.close(); }
  });
});
