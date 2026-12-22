// THE VIEWS (A1; design §9f item 1, the view table): ONE ISOLATION TEST PER VIEW. Through the port a view resolves
// to, its restriction holds for every operation a later package will build on it: the reads (the runs table and a
// table under a run, by the restriction's own WHERE clause, against seeded rows), the organization a write lands
// in, whether it may decide, whether it serves the counts and the feed, and a developer counter's answer. And THE
// MAKERS REGISTERED HERE: `asReaderJournal`'s Proxy, `operatorJournal`, the dry run's `silent`.
import { describe, expect } from 'vitest';
import { LEGS, legIt } from './harness.js';
import { ALL, O_RUNS, ROOT_RUNS, answerOf, expectMessage, ownerReader, readRuns, seed, writeRun } from './view-fixture.js';
import { StorePortMissingError, StoreViewRefusedError } from '../../src/store/errors.js';
import { portOfGiven, madeKindOf } from '../../src/store/link.js';
import { counterAnswered, mongoRunReadFilter, NONE, refuseDecision, sqlReadFilter } from '../../src/store/restriction.js';
import type { Store } from '../../src/store/port.js';
import {
  birthOnWriteView, handleOf, journalBridge, operatorJournalOf, orgStorageView, orgView, personView, readerJournal, rootJournalPort, rootView, silentView, STORE_HANDLES,
} from '../../src/store/views.js';

const SQLITE_ONLY = (name: string) => (name.startsWith('sqlite') ? false : 'the views fixture seeds SQLite; the restriction is dialect-neutral data');

for (const leg of LEGS) {
  describe(`the views on ${leg.name}`, () => {
    const it = (name: string, fn: (s: Store) => Promise<void>) => legIt(leg, name, async () => {
      const s = await (await leg.fresh()).open();
      try { await seed(s); await fn(s); } finally { await s.close(); }
    }, SQLITE_ONLY(leg.name));

    it('the raw store and its handles: every row, an unbound write, decisions and counts served', async (s) => {
      for (const x of [s, handleOf(s, 'runs'), handleOf(s, 'work')]) {
        expect(await answerOf(s, x)).toEqual({ runs: ALL, details: ALL, write: '(unbound)', decides: true, counts: true });
      }
    });

    it('withOrg(journal, o): org_id = :o on every operation; no row of another organization or of the root', async (s) => {
      const v = orgView(handleOf(s, 'runs'), 'o');
      expect(await answerOf(s, v)).toEqual({ runs: O_RUNS, details: O_RUNS, write: 'o', decides: true, counts: true });
      expect(await writeRun(s, portOfGiven(v, 't').restriction, 'r-new')).toBe('o');
      expect(await readRuns(s, portOfGiven(v, 't').restriction)).toEqual([...O_RUNS, 'o/r-new'].sort());
      // A counter of another organization is not answered; one of `o` is.
      const r = portOfGiven(v, 't').restriction;
      expect(await counterAnswered(r, { orgId: 'o', key: 'clicks' }, ownerReader(s))).toBe(true);
      expect(await counterAnswered(r, { orgId: 'a', key: 'clicks' }, ownerReader(s))).toBe(false);
      expect(await counterAnswered(r, { orgId: '', key: 'clicks' }, ownerReader(s))).toBe(false);
      // Today's refusal of an organization id, with today's message.
      expectMessage(() => orgView(handleOf(s, 'runs'), 'a:b'), "@gnldev/durable: invalid orgId 'a:b' — must be non-empty and must not contain ':'");
      expectMessage(() => orgView(handleOf(s, 'runs'), ''), "@gnldev/durable: invalid orgId '' — must be non-empty and must not contain ':'");
    });

    it('withOrgStorage(storage, o) with each of its handles: org_id = :o; processLiveness stays the store\'s', async (s) => {
      const os = orgStorageView(s, 'o');
      expect(madeKindOf(os)).toEqual({ kind: 'org-storage', orgId: 'o' });
      for (const x of [os, ...STORE_HANDLES.map((h) => handleOf(os, h))]) {
        expect(await answerOf(s, x)).toEqual({ runs: O_RUNS, details: O_RUNS, write: 'o', decides: true, counts: true });
      }
      expect(portOfGiven(handleOf(os, 'processLiveness'), 't')).toBe(portOfGiven(s, 't'));
      expect(portOfGiven(handleOf(os, 'processLiveness'), 't').restriction).toEqual(NONE);
    });

    it('withSubjectJournal(journal, s): reads through the person\'s runs only; writes to the parent; no counts or feed; decisions refused', async (s) => {
      const runs = handleOf(s, 'runs');
      const pv = personView(runs, 's');
      expect(await answerOf(s, pv)).toEqual({ runs: ['/r-root-s', 'a/r-a-s', 'o/r-o-s'], details: ['/r-root-s', 'a/r-a-s', 'o/r-o-s'], write: '(unbound)', decides: false, counts: false });
      // Over an organization's view: the person AND org_id = :o; writes to `o`, unfiltered by the person.
      const po = personView(orgView(runs, 'o'), 's');
      expect(await answerOf(s, po)).toEqual({ runs: ['o/r-o-s'], details: ['o/r-o-s'], write: 'o', decides: false, counts: false });
      // With root: true, :o = ''.
      const pr = personView(runs, 's', { root: true });
      expect(await answerOf(s, pr)).toEqual({ runs: ['/r-root-s'], details: ['/r-root-s'], write: '(unbound)', decides: false, counts: false });
      // A decision through it is refused with today's message.
      expectMessage(() => refuseDecision(portOfGiven(pv, 't').restriction, 'decideRunAccess'), "@gnldev/durable: decideRunAccess was handed an end user's VIEW — decisions read the raw journal");
      // Today's refusal of an empty subject, with today's message.
      expectMessage(() => personView(runs, ''), '@gnldev/durable: withSubjectJournal needs a non-empty subject');
      // The MongoDB filter of the same restriction says the same.
      expect(mongoRunReadFilter(portOfGiven(po, 't').restriction)).toEqual({ org_id: 'o', owner_kind: 'user', subject_id: 's' });
      expect(sqlReadFilter(portOfGiven(po, 't').restriction, { org: 'org_id', run: { self: { ownerKind: 'owner_kind', subjectId: 'subject_id' } } }))
        .toEqual({ sql: "org_id = $1 AND owner_kind = 'user' AND subject_id = $2", params: ['o', 's'] });
    });

    it('withSubjectJournal: getCounters of a developer counter answers as today\'s filter does, by the key\'s shape', async (s) => {
      const read = ownerReader(s);
      const runs = handleOf(s, 'runs');
      const po = portOfGiven(personView(orgView(runs, 'o'), 's'), 't').restriction;
      // (1) a key under one of the person's runs: answered.
      expect(await counterAnswered(po, { orgId: 'o', key: 'r-o-s:clicks' }, read)).toBe(true);
      // (2) under another owner's run, an ownerless (staff) run, or a run whose owner read fails: not answered.
      expect(await counterAnswered(po, { orgId: 'o', key: 'r-o-t:clicks' }, read)).toBe(false);
      expect(await counterAnswered(po, { orgId: 'o', key: 'r-o-staff:clicks' }, read)).toBe(false);
      expect(await counterAnswered(po, { orgId: 'o', key: 'r-o-s:clicks' }, async () => 'error')).toBe(false);
      expect(await counterAnswered(po, { orgId: 'o', key: 'r-o-s:x' }, async () => { throw new Error('down'); })).toBe(false);
      // (3) no prefix is a run: not answered.
      expect(await counterAnswered(po, { orgId: 'o', key: 'clicks' }, read)).toBe(false);
      expect(await counterAnswered(po, { orgId: 'o', key: 'daily:2026-11-27' }, read)).toBe(false);
      // (4) wfrun:<runId> is read as <runId>:.
      expect(await counterAnswered(po, { orgId: 'o', key: 'wfrun:r-o-s' }, read)).toBe(true);
      expect(await counterAnswered(po, { orgId: 'o', key: 'wfrun:r-o-t' }, read)).toBe(false);
      // Every `:`-bounded prefix is a candidate: `r-o-s:r-o-t` is no run, so only `r-o-s` claims the key.
      expect(await counterAnswered(po, { orgId: 'o', key: 'r-o-s:r-o-t:n' }, read)).toBe(true);
      // A counter of another organization: not answered, whatever its key.
      expect(await counterAnswered(po, { orgId: 'a', key: 'r-a-s:clicks' }, read)).toBe(false);
      // (5) with root: true, an `org:` key: not answered.
      const pr = portOfGiven(personView(runs, 's', { root: true }), 't').restriction;
      expect(await counterAnswered(pr, { orgId: '', key: 'r-root-s:clicks' }, read)).toBe(true);
      expect(await counterAnswered(pr, { orgId: '', key: 'org:o:r-o-s:clicks' }, read)).toBe(false);
    });

    it('withRootScope(journal): org_id = \'\' on every operation, writes included; no organization\'s row', async (s) => {
      const rv = rootView(handleOf(s, 'runs'));
      expect(await answerOf(s, rv)).toEqual({ runs: ROOT_RUNS, details: ROOT_RUNS, write: '', decides: true, counts: true });
      expect(await writeRun(s, portOfGiven(rv, 't').restriction, 'r-root-new')).toBe('');
      expect(await counterAnswered(portOfGiven(rv, 't').restriction, { orgId: 'o', key: 'clicks' }, ownerReader(s))).toBe(false);
    });

    it('rootJournal(arg, fn): refuses an organization\'s and a person\'s port with today\'s two messages; a root view\'s and the raw port pass', async (s) => {
      const runs = handleOf(s, 'runs');
      expectMessage(() => rootJournalPort(orgView(runs, 'acme'), 'scheduleWorkflow'),
        "@gnldev/scheduler: scheduleWorkflow was handed organization 'acme''s journal — triggers live in the ROOT journal, which the poller reads. Pass the root journal and set the trigger's `orgId` (or `caller: user(id, orgId)`) instead.");
      expectMessage(() => rootJournalPort(handleOf(orgStorageView(s, 'acme'), 'runs'), 'createWorkflowWaker'),
        "@gnldev/scheduler: createWorkflowWaker was handed organization 'acme''s journal — triggers live in the ROOT journal, which the poller reads. Pass the root journal and set the trigger's `orgId` (or `caller: user(id, orgId)`) instead.");
      expectMessage(() => rootJournalPort(personView(runs, 's'), 'createScheduler'),
        "@gnldev/scheduler: createScheduler was handed an end user's view of the journal — the scheduler reads and writes the raw root journal.");
      expectMessage(() => rootJournalPort(personView(rootView(runs), 's'), 'createScheduler'),
        "@gnldev/scheduler: createScheduler was handed an end user's view of the journal — the scheduler reads and writes the raw root journal.");
      const rv = rootView(runs);
      expect(rootJournalPort(rv, 'w')).toBe(portOfGiven(rv, 'w'));
      expect(rootJournalPort(journalBridge(s), 'w')).toBe(portOfGiven(s, 'w'));
      expect(() => rootJournalPort({ get: async () => undefined, put: async () => {} }, 'w')).toThrow(StorePortMissingError);
    });

    it('toJournal(source): a made object of its own, with its source\'s port (store, handle or view)', async (s) => {
      const runs = handleOf(s, 'runs');
      for (const src of [s, runs, orgView(runs, 'o'), personView(runs, 's'), rootView(runs)]) {
        const j = journalBridge(src);
        expect(j).not.toBe(src);
        expect(madeKindOf(j)).toEqual({ kind: 'journal' });
        expect(portOfGiven(j, 't')).toBe(portOfGiven(src, 't'));
        expect(await answerOf(s, j)).toEqual(await answerOf(s, src));
      }
      expect(() => journalBridge({ get: 1 })).toThrow(StorePortMissingError);
    });

    it('bornOnFirstWrite is a view with its source\'s port; a foreign Proxy and composite get no port', async (s) => {
      const runs = handleOf(s, 'runs');
      // bornOnFirstWrite's view over ctx.journal (`run-identity.ts`, `birthOnWriteView`): its source's port.
      const born = birthOnWriteView(runs, () => undefined);
      expect(madeKindOf(born)).toEqual({ kind: 'view', maker: 'bornOnFirstWrite' });
      expect(portOfGiven(born, 't')).toBe(portOfGiven(runs, 't'));
      expect(await answerOf(s, born)).toEqual(await answerOf(s, runs));
      // A forwarding Proxy the store did not make: no port.
      const foreign = new Proxy(runs, { get: (t, p, r) => Reflect.get(t, p, r) });
      expect(() => portOfGiven(foreign, 't')).toThrow(StorePortMissingError);
      // composite(): a Storage of handles from several stores has no single port.
      const other = await (await leg.fresh()).open();
      try {
        expect(() => portOfGiven({ runs, work: handleOf(other, 'work') }, 't')).toThrow(StorePortMissingError);
        expect(() => orgStorageView({ runs, work: handleOf(other, 'work') }, 'o')).toThrow(StorePortMissingError);
      } finally { await other.close(); }
    });

    it('THE MAKERS: asReaderJournal(storage.runs) and operatorJournal(storage.runs) resolve to the store\'s port, and a write lands', async (s) => {
      const runs = handleOf(s, 'runs');
      const reader = readerJournal(runs);
      const op = operatorJournalOf(runs);
      expect(reader).not.toBe(runs);
      expect(madeKindOf(reader)).toEqual({ kind: 'reader' });
      for (const x of [reader, op]) {
        expect(portOfGiven(x, 't')).toBe(portOfGiven(s, 't'));
        expect(await answerOf(s, x)).toEqual({ runs: ALL, details: ALL, write: '(unbound)', decides: true, counts: true });
      }
      expect(await writeRun(s, portOfGiven(op, 't').restriction, 'r-op')).toBe('');
      expect(await readRuns(s, portOfGiven(s, 't').restriction)).toContain('/r-op');
    });

    it('THE MAKERS: asReaderJournal of a person view, of an organization view and of toJournal(storage) is the object itself', async (s) => {
      const runs = handleOf(s, 'runs');
      for (const x of [personView(runs, 's'), orgView(runs, 'o'), journalBridge(s), rootView(runs), handleOf(orgStorageView(s, 'o'), 'runs'), s]) {
        expect(readerJournal(x)).toBe(x);
        expect(operatorJournalOf(x)).toBe(x);
      }
      // An object with no port stays one: no maker gives it a port.
      const plain = { listRuns: async () => [] };
      expect(readerJournal(plain)).toBe(plain);
    });

    it('THE MAKERS: the dry run\'s silent answers nothing to get, writes nothing on put, every other method under its source\'s restriction', async (s) => {
      const runs = handleOf(s, 'runs');
      for (const src of [runs, orgView(runs, 'o'), personView(orgView(runs, 'o'), 's')]) {
        const silent = silentView(src);
        const p = portOfGiven(silent, 't');
        expect(madeKindOf(silent)).toEqual({ kind: 'silent' });
        expect(p).not.toBe(portOfGiven(src, 't'));
        expect(p.swallows).toEqual(['get', 'put']);
        expect(p.restriction).toBe(portOfGiven(src, 't').restriction);
        expect(await (silent as { get: (k: string) => Promise<unknown> }).get('k')).toBeUndefined();
        expect(await (silent as { put: (k: string, v: unknown) => Promise<void> }).put('k', 1)).toBeUndefined();
        expect(await answerOf(s, silent)).toEqual(await answerOf(s, src));
      }
      expect(portOfGiven(runs, 't').swallows).toEqual([]);
    });

    it('withOrgStorage of something that is not a store is refused, named', async (s) => {
      const runs = handleOf(s, 'runs');
      for (const x of [runs, journalBridge(s), orgView(runs, 'o'), personView(runs, 's')]) {
        expect(() => orgStorageView(x, 'o')).toThrow(StoreViewRefusedError);
      }
    });
  });
}
