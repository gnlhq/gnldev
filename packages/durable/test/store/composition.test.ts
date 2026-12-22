// THE COMPOSITION RULE (A1; design §9f item 1, the pair table): ONE ISOLATION TEST PER PAIR OF RESTRICTIONS, named
// by the pair, each built as the table's "bound port after 0.18.0" column says. Each pair is also built through
// every made object that counts as its source (a handle, `toJournal(x)`, `asReaderJournal(x)`,
// `operatorJournal(x)`), which must give the same answer as the source itself. A refused pair is refused with
// today's message and leaves the rows unchanged; a pair the table does not decide is refused, named.
import { describe, expect } from 'vitest';
import { LEGS, legIt } from './harness.js';
import { ALL, O_RUNS, ROOT_RUNS, answerOf, expectMessage, readRuns, seed, writeRun, type PortAnswer } from './view-fixture.js';
import { StorePortMissingError, StoreViewRefusedError } from '../../src/store/errors.js';
import { PAIR_TABLE, compose } from '../../src/store/compose.js';
import { portOfGiven } from '../../src/store/link.js';
import { restriction } from '../../src/store/restriction.js';
import type { Store } from '../../src/store/port.js';
import {
  handleOf, journalBridge, operatorJournalOf, orgStorageView, orgView, personView, readerJournal, rootView, scopeConfigView, STORE_HANDLES,
} from '../../src/store/views.js';

const SQLITE_ONLY = (name: string) => (name.startsWith('sqlite') ? false : 'the views fixture seeds SQLite; the restriction is dialect-neutral data');

/** The made objects that count as `x` (`x` itself first). */
const asSource = (x: object): object[] => [x, journalBridge(x), readerJournal(x), operatorJournalOf(x)];
/** The raw store's objects: the store, its handles, and each made object over them. */
const rawOf = (s: Store): object[] => {
  const runs = handleOf(s, 'runs');
  return [s, ...STORE_HANDLES.map((h) => handleOf(s, h)), journalBridge(s), ...asSource(runs)];
};

const ALREADY = (a: string, o: string) => `@gnldev/durable: this journal is already scoped to organization '${a}' — scoping it again `
  + `as '${o}' would nest the prefixes (org:${a}:org:${o}:…), leaving the data inside '${a}' where that organization can read and delete it. Scope the unscoped journal instead.`;
const STORAGE_ALREADY = (a: string, o: string) => `@gnldev/durable: this storage is already scoped to organization '${a}' — scoping it again `
  + `as '${o}' would nest the prefixes (org:${a}:org:${o}:…), leaving the data inside '${a}' where that organization can read and delete it. Scope the unscoped storage instead.`;
const ROOT_OF_ORG = (a: string) => `@gnldev/durable: withRootScope was handed organization '${a}''s journal. It hides organizations' rows from the ROOT journal; an organization's view already holds only its own.`;

const PERSON_IN_O: PortAnswer = { runs: ['o/r-o-s'], details: ['o/r-o-s'], write: 'o', decides: false, counts: false };
const ORG_O: PortAnswer = { runs: O_RUNS, details: O_RUNS, write: 'o', decides: true, counts: true };

for (const leg of LEGS) {
  describe(`the composition rule on ${leg.name}`, () => {
    const named = new Set<string>();
    const pair = (name: string, fn: (s: Store) => Promise<void>) => {
      named.add(name);
      legIt(leg, name, async () => {
        const s = await (await leg.fresh()).open();
        try { await seed(s); await fn(s); } finally { await s.close(); }
      }, SQLITE_ONLY(leg.name));
    };
    /** Every variant gives `want`; the first variant's port is used for the write. */
    const each = async (s: Store, inners: object[], build: (x: object) => object, want: PortAnswer) => {
      for (const x of inners) expect(await answerOf(s, build(x)), `built over ${String(Object.keys(x))}`).toEqual(want);
    };
    /** Each variant is refused with `message`, and no row changed. */
    const refusedAll = async (s: Store, inners: object[], build: (x: object) => unknown, message: string) => {
      const before = await readRuns(s, restriction([]));
      for (const x of inners) expectMessage(() => build(x), message);
      expect(await readRuns(s, restriction([]))).toEqual(before);
    };

    pair('ORGANIZATION over NONE: withOrg(raw, o)', async (s) => {
      await each(s, rawOf(s), (x) => orgView(x, 'o'), ORG_O);
      expect(await writeRun(s, portOfGiven(orgView(journalBridge(s), 'o'), 't').restriction, 'r-w')).toBe('o');
      expect(await readRuns(s, portOfGiven(orgView(readerJournal(handleOf(s, 'runs')), 'o'), 't').restriction)).toContain('o/r-w');
    });

    pair('ORGANIZATION over NONE: withOrgStorage(s, o)', async (s) => {
      const os = orgStorageView(s, 'o');
      for (const x of [os, ...STORE_HANDLES.map((h) => handleOf(os, h)), journalBridge(handleOf(os, 'runs'))]) expect(await answerOf(s, x)).toEqual(ORG_O);
      // scopeConfigToOrg({ storage }, o) is the same pair.
      expect(await answerOf(s, scopeConfigView({ storage: s }, 'o'))).toEqual(ORG_O);
    });

    pair('ROOT over NONE: withRootScope(raw)', async (s) => {
      await each(s, rawOf(s), (x) => rootView(x), { runs: ROOT_RUNS, details: ROOT_RUNS, write: '', decides: true, counts: true });
    });

    pair('PERSON over NONE: withSubjectJournal(raw, s)', async (s) => {
      const mine = ['/r-root-s', 'a/r-a-s', 'o/r-o-s'];
      await each(s, rawOf(s), (x) => personView(x, 's'), { runs: mine, details: mine, write: '(unbound)', decides: false, counts: false });
      await each(s, rawOf(s), (x) => personView(x, 's', { root: true }), { runs: ['/r-root-s'], details: ['/r-root-s'], write: '(unbound)', decides: false, counts: false });
    });

    pair('withOrg(rootView, o)', async (s) => {
      // The root binding '' replaced by :o, for the root view and for toJournal of it (PL85c).
      const rv = rootView(handleOf(s, 'runs'));
      await each(s, asSource(rv), (x) => orgView(x, 'o'), ORG_O);
      expect(await writeRun(s, portOfGiven(orgView(journalBridge(rv), 'o'), 't').restriction, 'r-w')).toBe('o');
    });

    pair('withOrg(orgView(a), o)', async (s) => {
      const runs = handleOf(s, 'runs');
      const oa = orgView(runs, 'a');
      await refusedAll(s, [...asSource(oa), handleOf(orgStorageView(s, 'a'), 'runs')], (x) => orgView(x, 'o'), ALREADY('a', 'o'));
      // A spread copy of the view carries no port: refused as an object the store did not make.
      expect(() => orgView({ ...oa }, 'o')).toThrow(StorePortMissingError);
    });

    pair('withOrg(personView(s) over a raw journal, o)', async (s) => {
      const runs = handleOf(s, 'runs');
      for (const raw of [runs, s, journalBridge(s)]) await each(s, asSource(personView(raw, 's')), (x) => orgView(x, 'o'), PERSON_IN_O);
      // With root: true the bindings '' and :o intersect to nothing readable; writes go to `o`.
      await each(s, asSource(personView(runs, 's', { root: true })), (x) => orgView(x, 'o'), { runs: [], details: [], write: 'o', decides: false, counts: false });
    });

    pair('withOrg(personView(s) over rootView, o)', async (s) => {
      const rv = rootView(handleOf(s, 'runs'));
      await each(s, asSource(personView(rv, 's')), (x) => orgView(x, 'o'), PERSON_IN_O);
      // The server's root instance passes `{ root }`: the person's own root binding stays, so nothing is readable in `o`.
      await each(s, asSource(personView(rv, 's', { root: true })), (x) => orgView(x, 'o'), { runs: [], details: [], write: 'o', decides: false, counts: false });
      // scopeConfigToOrg({ journal: either view }, o) is the same pair.
      expect(await answerOf(s, scopeConfigView({ journal: personView(rv, 's') }, 'o'))).toEqual(PERSON_IN_O);
      expect(await answerOf(s, scopeConfigView({ journal: personView(handleOf(s, 'runs'), 's') }, 'o'))).toEqual(PERSON_IN_O);
    });

    pair('withOrg(personView(s) over orgView(a), o)', async (s) => {
      const pa = personView(orgView(handleOf(s, 'runs'), 'a'), 's');
      await refusedAll(s, asSource(pa), (x) => orgView(x, 'o'), ALREADY('a', 'o'));
    });

    pair('withRootScope(rootView)', async (s) => {
      const rv = rootView(handleOf(s, 'runs'));
      expect(rootView(rv)).toBe(rv);
      // toJournal of it counts as the root view: the same object comes back.
      const j = journalBridge(rv);
      expect(rootView(j)).toBe(j);
    });

    pair('withRootScope(orgView(a))', async (s) => {
      await refusedAll(s, [...asSource(orgView(handleOf(s, 'runs'), 'a')), orgStorageView(s, 'a')], (x) => rootView(x), ROOT_OF_ORG('a'));
    });

    pair('withRootScope(personView(s) over orgView(a))', async (s) => {
      await refusedAll(s, asSource(personView(orgView(handleOf(s, 'runs'), 'a'), 's')), (x) => rootView(x), ROOT_OF_ORG('a'));
    });

    pair('withRootScope(personView(s) over a raw journal)', async (s) => {
      await each(s, asSource(personView(handleOf(s, 'runs'), 's')), (x) => rootView(x), { runs: ['/r-root-s'], details: ['/r-root-s'], write: '', decides: false, counts: false });
    });

    pair('withRootScope(personView(s) over rootView)', async (s) => {
      const pv = personView(rootView(handleOf(s, 'runs')), 's');
      expect(rootView(pv)).toBe(pv);
      expect(await answerOf(s, rootView(pv))).toEqual({ runs: ['/r-root-s'], details: ['/r-root-s'], write: '', decides: false, counts: false });
    });

    pair('withSubjectJournal(orgView(o), s)', async (s) => {
      await each(s, [...asSource(orgView(handleOf(s, 'runs'), 'o')), orgStorageView(s, 'o'), handleOf(orgStorageView(s, 'o'), 'runs')], (x) => personView(x, 's'), PERSON_IN_O);
      // `{ root: true }` over an organization's view is no pair the table decides: refused, named.
      expect(() => personView(orgView(handleOf(s, 'runs'), 'o'), 's', { root: true })).toThrow(StoreViewRefusedError);
    });

    pair('withSubjectJournal(rootView, s, { root })', async (s) => {
      const want: PortAnswer = { runs: ['/r-root-s'], details: ['/r-root-s'], write: '', decides: false, counts: false };
      await each(s, asSource(rootView(handleOf(s, 'runs'))), (x) => personView(x, 's', { root: true }), want);
      await each(s, asSource(rootView(handleOf(s, 'runs'))), (x) => personView(x, 's'), want);
    });

    pair('withSubjectJournal(personView(s1), s2)', async (s) => {
      const runs = handleOf(s, 'runs');
      // s1 ≠ s2: nothing is read (both predicates hold); s1 = s2: the same as one view.
      const nothing: PortAnswer = { runs: [], details: [], write: '(unbound)', decides: false, counts: false };
      await each(s, asSource(personView(runs, 's')), (x) => personView(x, 't'), nothing);
      const mine = ['/r-root-s', 'a/r-a-s', 'o/r-o-s'];
      await each(s, asSource(personView(runs, 's')), (x) => personView(x, 's'), { runs: mine, details: mine, write: '(unbound)', decides: false, counts: false });
    });

    pair('withSubjectJournal(personView(s1), s2), personView(s1) over rootView', async (s) => {
      const pv = personView(rootView(handleOf(s, 'runs')), 's');
      await each(s, asSource(pv), (x) => personView(x, 't'), { runs: [], details: [], write: '', decides: false, counts: false });
      await each(s, asSource(pv), (x) => personView(x, 's'), { runs: ['/r-root-s'], details: ['/r-root-s'], write: '', decides: false, counts: false });
    });

    pair('withSubjectJournal(personView(s1), s2), personView(s1) over orgView(o)', async (s) => {
      const pv = personView(orgView(handleOf(s, 'runs'), 'o'), 's');
      await each(s, asSource(pv), (x) => personView(x, 't'), { runs: [], details: [], write: 'o', decides: false, counts: false });
      await each(s, asSource(pv), (x) => personView(x, 's'), PERSON_IN_O);
    });

    pair('withOrgStorage(withOrgStorage(s, a), o)', async (s) => {
      const oa = orgStorageView(s, 'a');
      await refusedAll(s, [oa], (x) => orgStorageView(x, 'o'), STORAGE_ALREADY('a', 'o'));
      await refusedAll(s, [oa], (x) => scopeConfigView({ storage: x }, 'o'), STORAGE_ALREADY('a', 'o'));
    });

    // Beside the pair table: the rows the design's table states over made objects that count as their source.

    legIt(leg, 'toJournal(personView(s)): the person view\'s port; a decision through it is refused; a foreign run is not read', async () => {
      const s = await (await leg.fresh()).open();
      try {
        await seed(s);
        const pv = personView(orgView(handleOf(s, 'runs'), 'o'), 's');
        const j = journalBridge(pv);
        expect(portOfGiven(j, 't')).toBe(portOfGiven(pv, 't'));
        expect(await answerOf(s, j)).toEqual(PERSON_IN_O);
      } finally { await s.close(); }
    }, SQLITE_ONLY(leg.name));

    legIt(leg, 'withOrgStorage(x, o) where x is not a store is refused, named', async () => {
      const s = await (await leg.fresh()).open();
      try {
        const runs = handleOf(s, 'runs');
        for (const x of [runs, journalBridge(s), readerJournal(runs), orgView(runs, 'o'), rootView(runs), personView(runs, 's'), handleOf(orgStorageView(s, 'a'), 'runs')]) {
          expect(() => orgStorageView(x, 'o')).toThrow(StoreViewRefusedError);
          expect(() => orgStorageView(x, 'o')).toThrow(/is refused: it is not a store/);
        }
      } finally { await s.close(); }
    }, SQLITE_ONLY(leg.name));

    legIt(leg, 'a pair of restrictions the table does not decide is refused, named', async () => {
      const s = await (await leg.fresh()).open();
      try {
        const runs = handleOf(s, 'runs');
        const personOverRaw = personView(runs, 's');
        const undecided: Array<[string, () => unknown]> = [
          ['withOrg(withRootScope(personView(s)), o)', () => orgView(rootView(personOverRaw), 'o')],
          ['withSubjectJournal(withOrg(personView(s), o), t)', () => personView(orgView(personOverRaw, 'o'), 't')],
          ['withRootScope(withOrg(personView(s), o))', () => rootView(orgView(personOverRaw, 'o'))],
          ['withSubjectJournal(withRootScope(personView(s)), t)', () => personView(rootView(personOverRaw), 't')],
          ['withOrgStorage of a store bound to a person', () => compose(restriction([{ kind: 'person', subject: 's', root: false }]), { outer: 'withOrgStorage', orgId: 'o' })],
        ];
        for (const [name, build] of undecided) {
          expect(build, name).toThrow(StoreViewRefusedError);
          expect(build, name).toThrow(/does not decide this pair of restrictions/);
        }
      } finally { await s.close(); }
    }, SQLITE_ONLY(leg.name));

    // Every pair of the table has its test, and no test names a pair the table does not have.
    legIt(leg, 'every pair of the pair table has one test, named by the pair', async () => {
      expect([...named].sort()).toEqual(PAIR_TABLE.map((r) => r.pair).sort());
    }, SQLITE_ONLY(leg.name));
  });
}
