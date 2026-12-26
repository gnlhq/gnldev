// MongoDB only (GNL_MONGO_URL; skipped visibly otherwise): a first-wins insert is ONE upsert that makes the document when the key
// is absent and else only moves the document's `fence` (MONGODB'S FOR UPDATE); `mongoFirstWinsOr` answers the document that was
// there; the admission's `run_details` upsert is one statement; writes of one collection in a row (a turn's messages, a status
// change's counts) are one ordered bulk and so all or nothing. Written from those promises. What already has its file and is relied
// on, not repeated: store/admission/races.test.ts (two admissions of one run: one wins, the other enters it), store/transaction.test.ts
// (a conflicting transaction is run again, bounded), store/steps/races.test.ts (the claim of one step), store/admission/admit.test.ts
// (what an admission writes). Order is set by gates the test opens, never by a pause.
// NOT RUN WHERE THERE IS NO MONGODB: these cells have been checked by collection only.
import { describe, expect } from 'vitest';
import { LEGS, legIt } from './harness.js';
import { engineOf, type Store } from '../../src/store/port.js';
import { mongoLong, readMongoWhole, type MongoEngine, type MongoTx } from '../../src/store/mongo-engine.js';
import { mongoFirstWins, mongoFirstWinsOr } from '../../src/store/sql-helpers.js';
import { STORE_NOW, StoreNowPlus } from '../../src/store/time.js';
import { insertMessagesInMongo } from '../../src/store/messages/mongo.js';
import { moveRunCountInMongo } from '../../src/store/admission/mongo.js';
import { runShard } from '../../src/store/admission/rules.js';
import { StoreContendedError } from '../../src/store/errors.js';
import { user } from '../../src/contract/identity.js';

const mongo = LEGS.find((l) => l.name === 'mongodb')!;
const TIMEOUT = 120_000;
const O = 'org-m';

interface World { store: Store; e: MongoEngine; scratch: (name?: string) => Promise<string> }
/** `packages`: the packages beyond core whose collections (their validators and unique indexes) the cell needs: a table that is not there conflicts with nothing. */
async function world(packages?: readonly string[]): Promise<World> {
  const store = await (await mongo.fresh()).open(packages ? ({ packages } as never) : undefined);
  const e = engineOf(store) as MongoEngine;
  // A collection of the test's own, with the unique key a real one has.
  const scratch = async (name = 'mt_scratch') => { await e.db.createCollection(e.coll(name).collectionName).catch(() => undefined); await e.coll(name).createIndex({ k: 1 }, { unique: true }); return name; };
  return { store, e, scratch };
}
const fenceOf = (d: Record<string, unknown> | null | undefined): number | undefined => (d && d.fence !== undefined && d.fence !== null ? readMongoWhole(d.fence) ?? undefined : undefined);
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };

describe('MongoDB: a first-wins insert is one statement', () => {
  legIt(mongo, 'an absent key makes the WHOLE document: values with `$`, null, undefined, Dates, the store\'s clock, a time from it on, and the fence the caller gives', async () => {
    const w = await world(); const t = await w.scratch();
    const when = new Date(86_400_000);
    const out = await w.e.transaction((tx) => mongoFirstWins(tx, { table: t, key: { k: 'a' }, values: { dollar: '$not_a_field', expr: { $add: [1, 2] }, nul: null, undef: undefined, when, made: STORE_NOW, later: new StoreNowPlus(60_000), fence: mongoLong('fence', 7), n: mongoLong('n', 3) } }), { label: 'mt-first' });
    expect(out).toBe('inserted');
    const d = (await w.e.coll(t).findOne({ k: 'a' }))!;
    expect(d.dollar, 'a `$` string is a value, never a field path').toBe('$not_a_field');
    expect(d.expr, 'an object with `$` keys is a value').toEqual({ $add: [1, 2] });
    expect(d.nul).toBeNull();
    expect(d.undef, 'undefined is null, present').toBeNull();
    expect('undef' in d).toBe(true);
    expect((d.when as Date).getTime()).toBe(when.getTime());
    expect(d.made).toBeInstanceOf(Date);
    expect((d.later as Date).getTime() - (d.made as Date).getTime(), 'a time from the store\'s clock on, the same clock').toBe(60_000);
    expect(fenceOf(d), 'the document keeps the fence its caller gave it').toBe(7);
    expect(readMongoWhole(d.n)).toBe(3);
  }, undefined, TIMEOUT);

  legIt(mongo, 'a document made with no fence given has none', async () => {
    const w = await world(); const t = await w.scratch();
    await w.e.transaction((tx) => mongoFirstWins(tx, { table: t, key: { k: 'a' }, values: { v: 1 } }), { label: 'mt-first' });
    const d = (await w.e.coll(t).findOne({ k: 'a' }))!;
    expect('fence' in d).toBe(false);
  }, undefined, TIMEOUT);

  legIt(mongo, 'an existing key keeps every field and its _id; only its fence moves, by one each time; the answer says `existed`', async () => {
    const w = await world(); const t = await w.scratch();
    await w.e.transaction((tx) => mongoFirstWins(tx, { table: t, key: { k: 'a' }, values: { v: 1, text: 'first', fence: mongoLong('fence', 4) } }), { label: 'mt-first' });
    const made = (await w.e.coll(t).findOne({ k: 'a' }))!;
    for (const expected of [5, 6]) {
      expect(await w.e.transaction((tx) => mongoFirstWins(tx, { table: t, key: { k: 'a' }, values: { v: 99, text: 'second', extra: true, made: STORE_NOW } }), { label: 'mt-first' })).toBe('existed');
      const d = (await w.e.coll(t).findOne({ k: 'a' }))!;
      expect(String(d._id), 'its _id').toBe(String(made._id));
      expect(readMongoWhole(d.v)).toBe(1);
      expect(d.text).toBe('first');
      expect('extra' in d, 'nothing of the loser\'s values is added').toBe(false);
      expect('made' in d).toBe(false);
      expect(fenceOf(d), 'the fence moved by one').toBe(expected);
    }
    expect(await w.e.coll(t).countDocuments({ k: 'a' })).toBe(1);
  }, undefined, TIMEOUT);

  legIt(mongo, '`mongoFirstWinsOr`: an absent key answers nothing (this one made it); an existing one answers the document that was there, its fence moved, the rest as it was', async () => {
    const w = await world(); const t = await w.scratch();
    const first = await w.e.transaction((tx) => mongoFirstWinsOr(tx, { table: t, key: { k: 'a' }, values: { v: 1, text: 'first', made: STORE_NOW } }), { label: 'mt-or' });
    expect(first, 'made here: no document answered').toBeUndefined();
    const there = await w.e.transaction((tx) => mongoFirstWinsOr(tx, { table: t, key: { k: 'a' }, values: { v: 2, text: 'second' } }), { label: 'mt-or' });
    expect(there).toBeDefined();
    expect(there!.text).toBe('first');
    expect(readMongoWhole(there!.v)).toBe(1);
    expect(there!.made).toBeInstanceOf(Date);
    expect(fenceOf(there), 'the fence moved').toBe(1);
    const d = (await w.e.coll(t).findOne({ k: 'a' }))!;
    expect(String(d._id)).toBe(String(there!._id));
    expect(fenceOf(d)).toBe(1);
  }, undefined, TIMEOUT);

  legIt(mongo, 'two creators of one key at the same moment: one document, one winner, and the loser\'s rerun sees the winner\'s', async () => {
    const w = await world(); const t = await w.scratch();
    const aWrote = gate(); const aHold = gate();
    const attemptsOfB: number[] = [];
    const a = w.e.transaction(async (tx) => {
      const r = await mongoFirstWins(tx, { table: t, key: { k: 'a' }, values: { who: 'A' } });
      if (tx.attempt === 1) { aWrote.open(); await aHold.p; }
      return r;
    }, { label: 'mt-A' });
    await aWrote.p; // A has made the document, and holds its transaction open
    const b = w.e.transaction(async (tx) => {
      attemptsOfB.push(tx.attempt);
      if (tx.attempt >= 2) aHold.open(); // B met A's write and began again: A may commit
      return mongoFirstWins(tx, { table: t, key: { k: 'a' }, values: { who: 'B' } });
    }, { label: 'mt-B' });
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra, 'the winner').toBe('inserted');
    expect(rb, 'the loser\'s rerun found the winner\'s').toBe('existed');
    expect(Math.max(...attemptsOfB), 'B was run again').toBeGreaterThan(1);
    const docs = await w.e.coll(t).find({ k: 'a' }).toArray();
    expect(docs).toHaveLength(1);
    expect(docs[0]!.who).toBe('A');
  }, undefined, TIMEOUT);

  legIt(mongo, 'a document the merged statement fenced still conflicts with a concurrent writer: two transactions on one existing key, one reruns, the fence moved twice', async () => {
    const w = await world(); const t = await w.scratch();
    await w.e.transaction((tx) => mongoFirstWins(tx, { table: t, key: { k: 'a' }, values: { v: 1 } }), { label: 'mt-seed' });
    // The rivals, each with its own text and the move of the fence it is expected to leave: A's first-wins statement moves it by one, and a rival
    // that is a first-wins insert moves it once more; a plain `$set` does not touch the fence.
    const rivals: Array<{ name: string; rival: (tx: MongoTx) => Promise<unknown>; moves: number }> = [
      { name: 'a first-wins insert', rival: (tx) => mongoFirstWins(tx, { table: t, key: { k: 'a' }, values: { v: 2 } }), moves: 2 },
      { name: 'a plain write', rival: async (tx) => { await tx.coll(t).updateOne({ k: 'a' }, { $set: { touched: 'a plain write' } }, { session: tx.session }); return 'written'; }, moves: 1 },
    ];
    for (const { name, rival, moves } of rivals) {
      const before = fenceOf((await w.e.coll(t).findOne({ k: 'a' }))!) ?? 0; // the seed has no fence: a missing one is 0
      const aFenced = gate(); const aHold = gate(); const attemptsOfB: number[] = [];
      const a = w.e.transaction(async (tx) => {
        const r = await mongoFirstWins(tx, { table: t, key: { k: 'a' }, values: { v: 3 } });
        if (tx.attempt === 1) { aFenced.open(); await aHold.p; }
        return r;
      }, { label: 'mt-A' });
      await aFenced.p;
      const b = w.e.transaction(async (tx) => { attemptsOfB.push(tx.attempt); if (tx.attempt >= 2) aHold.open(); return rival(tx); }, { label: 'mt-B' });
      await Promise.all([a, b]);
      expect(Math.max(...attemptsOfB), `${name}: the concurrent writer met the fence and reran`).toBeGreaterThan(1);
      const after = fenceOf((await w.e.coll(t).findOne({ k: 'a' }))!) ?? 0;
      expect(after - before, `${name}: A's fence, and B's when it is a first-wins insert`).toBe(moves);
    }
  }, undefined, TIMEOUT);
});

describe('MongoDB: the admission\'s run_details upsert is one statement that fills only what is null or absent', () => {
  const agent = (runId: string, limits: Record<string, unknown>) => ({ orgId: O, runId, caller: user('ann'), kind: 'agent' as const, startedBy: 'direct' as const, entityName: 'helper', details: { limits } });
  legIt(mongo, 'a field that is set is never written over (false and 0 too), a null or absent one is filled, `created_at` is made once', async () => {
    const w = await world();
    await w.store.admission.admit(agent('r1', { strict: true, maxToolCalls: 3 }) as never);
    const d1 = (await w.e.coll('run_details').findOne({ org_id: O, run_id: 'r1' }))!;
    expect(d1.created_at, 'made with its row').toBeInstanceOf(Date);
    // Set what the next admission would write over: a false, a 0, a null, and one the document has not got.
    await w.e.coll('run_details').updateOne({ org_id: O, run_id: 'r1' }, { $set: { strict: false, max_tool_calls: mongoLong('max_tool_calls', 0), loop_on_repeat: null }, $unset: { max_tokens: '' } });
    await w.store.admission.admit(agent('r1', { strict: true, maxToolCalls: 9, loopOnRepeat: 'reflect', maxTokens: 500 }) as never);
    const d2 = (await w.e.coll('run_details').findOne({ org_id: O, run_id: 'r1' }))!;
    expect(d2.strict, 'false is set: kept').toBe(false);
    expect(readMongoWhole(d2.max_tool_calls), '0 is set: kept').toBe(0);
    expect(d2.loop_on_repeat, 'null is filled').toBe('reflect');
    expect(readMongoWhole(d2.max_tokens), 'absent is filled').toBe(500);
    expect((d2.created_at as Date).getTime(), 'created_at only on a new row').toBe((d1.created_at as Date).getTime());
    expect(String(d2._id)).toBe(String(d1._id));
    // (A document WITHOUT `created_at` cannot exist: the validator requires it, so "a later admission does not give one to a document that has none" is not a case; the cell does not make one.)
  }, undefined, TIMEOUT);

  legIt(mongo, 'the fence of the row moves by one on each admission of an existing run', async () => {
    const w = await world();
    await w.store.admission.admit(agent('r1', { strict: true }) as never);
    const made = fenceOf((await w.e.coll('run_details').findOne({ org_id: O, run_id: 'r1' }))!) ?? 0;
    await w.store.admission.admit(agent('r1', { strict: true }) as never);
    expect(fenceOf((await w.e.coll('run_details').findOne({ org_id: O, run_id: 'r1' }))!) ?? 0, 'moved by one').toBe(made + 1);
  }, undefined, TIMEOUT);
});

describe('MongoDB: writes of one collection in a row are one bulk, all or nothing', () => {
  const msg = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }], text });
  legIt(mongo, 'the messages of one turn: stored in order with their numbers, more than one; and when a write in the middle meets a conflict, NONE of them is stored', async () => {
    const w = await world(['memory']); // gnl_messages is the memory package's: with its unique index and validator
    const turn = [msg('one'), msg('two'), msg('three')];
    await w.e.transaction((tx) => insertMessagesInMongo(tx, O, 'th-ok', null, turn as never, 1), { label: 'mt-msgs' });
    const stored = await w.e.coll('messages').find({ org_id: O, thread_id: 'th-ok' }).sort({ seq: 1 }).toArray();
    expect(stored.map((m: Record<string, unknown>) => [readMongoWhole(m.seq), m.text])).toEqual([[1, 'one'], [2, 'two'], [3, 'three']]);
    // Another transaction holds message 2 of the thread; the turn's bulk meets it at its SECOND write.
    const held = gate(); const release = gate(); const abort = new Error('A gives up');
    const a = w.e.transaction(async (tx) => { await tx.coll('messages').updateOne({ org_id: O, thread_id: 'th-x', seq: mongoLong('seq', 2) }, { $set: { run_id: null, role: 'assistant', content: 'A', text: 'A', created_at: new Date() } }, { upsert: true, session: tx.session }); /* a whole document: the validator refuses a part */ held.open(); await release.p; throw abort; }, { label: 'mt-A', maxAttempts: 1 });
    a.catch(() => undefined);
    await held.p;
    const b = await w.e.transaction((tx) => insertMessagesInMongo(tx, O, 'th-x', null, turn as never, 1), { label: 'mt-B', maxAttempts: 1 }).then(() => undefined, (e) => e);
    expect(b, 'the turn did not go through while its second message was held').toBeInstanceOf(StoreContendedError);
    release.open(); await a.catch(() => undefined);
    expect(await w.e.coll('messages').countDocuments({ org_id: O, thread_id: 'th-x' }), 'nothing of the turn, not even its first message').toBe(0);
  }, undefined, TIMEOUT);

  legIt(mongo, 'a status change\'s counts (the one left, the one entered): both or neither', async () => {
    const w = await world();
    const runId = 'r-count';
    await w.e.transaction((tx) => moveRunCountInMongo(tx, O, runId, 'running', 'completed'), { label: 'mt-count' });
    const counts = async () => Object.fromEntries((await w.e.coll('org_run_counts').find({ org_id: O }).toArray()).map((d: Record<string, unknown>) => [d.status, readMongoWhole(d.count)]));
    expect(await counts(), 'both moved').toEqual({ running: -1, completed: 1 });
    // Another transaction holds the `running` count; the change meets it at its second write (`completed` sorts first).
    const held = gate(); const release = gate(); const abort = new Error('A gives up');
    const a = w.e.transaction(async (tx) => { await tx.coll('org_run_counts').updateOne({ org_id: O, status: 'running', shard: mongoLong('shard', runShard(runId)) }, { $inc: { count: mongoLong('count', 5) } }, { session: tx.session }); held.open(); await release.p; throw abort; }, { label: 'mt-A', maxAttempts: 1 });
    a.catch(() => undefined);
    await held.p;
    const b = await w.e.transaction((tx) => moveRunCountInMongo(tx, O, runId, 'running', 'completed'), { label: 'mt-B', maxAttempts: 1 }).then(() => undefined, (e) => e);
    expect(b).toBeInstanceOf(StoreContendedError);
    release.open(); await a.catch(() => undefined);
    expect(await counts(), 'neither moved: the first write of the bulk was not kept').toEqual({ running: -1, completed: 1 });
  }, undefined, TIMEOUT);
});
