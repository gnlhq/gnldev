// The schema domain's MongoDB implementation (the full command set, §9e).
import { StoreFormatError, StoreUpgradeRequiredError } from '../errors.js';
import { forgetTablesOf } from '../scheduler/installed.js';
import { literal, mongoLong, readMongoTime, readMongoWhole, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { mongoFirstWins, mongoInsertIfAbsent, mongoLockedRead } from '../sql-helpers.js';
import { STORE_NOW } from '../time.js';
import { gateId } from '../values.js';
import { CLASHING_TABLES, legacyName } from '../upgrade/names.js';
import { adoptEmptyStray, refuseReplacedCore, strayTables, withRows } from '../upgrade/stray.js';
import { readMongoSchema, type StorePackage } from './ddl.js';
import {
  FACT_KEY_LIMIT, STORE_FORMAT, prefixEnd,
  type DebtNote, type Fact, type FactValue, type SchemaOps, type SchemaStep, type StepEnd, type StepState, type StepTransition,
} from './types.js';

type Doc = Record<string, any>;
const NAMESPACE_EXISTS = 48;

function factOf(d: Doc): Fact {
  return { key: d.fact_key, value: d.value ?? null, valueNumber: readMongoWhole(d.value_number), updatedAt: readMongoTime(d.updated_at)! };
}
function stepOf(d: Doc): SchemaStep {
  return {
    step: d.step, state: d.state, attempts: readMongoWhole(d.attempts)!, lastError: d.last_error ?? null, blockedBy: d.blocked_by ?? null,
    register: d.register ?? null, dataVersion: d.data_version ?? null, packageVersion: d.package_version ?? null, detail: d.detail ?? null,
    startedAt: readMongoTime(d.started_at)!, finishedAt: readMongoTime(d.finished_at),
  };
}
function factValues(key: string, v: FactValue): Doc {
  gateId('fact_key', key, FACT_KEY_LIMIT);
  if ('value' in v) return { value: v.value, value_number: null, updated_at: STORE_NOW };
  return { value: null, value_number: mongoLong('value_number', v.valueNumber), updated_at: STORE_NOW };
}

export async function checkFormatInMongo(tx: MongoTx): Promise<void> {
  const d: Doc | null = await tx.coll('store_facts').findOne({ fact_key: 'schema_version' }, { session: tx.session });
  const found = d ? readMongoWhole(d.value_number) ?? undefined : undefined;
  if (found !== STORE_FORMAT) throw new StoreFormatError(found, STORE_FORMAT);
}

export function insertFactInMongo(tx: MongoTx, key: string, v: FactValue): Promise<'inserted' | 'existed'> {
  return mongoFirstWins(tx, { table: 'store_facts', key: { fact_key: gateId('fact_key', key, FACT_KEY_LIMIT) }, values: factValues(key, v) });
}

export function mongoSchemaOps(engine: MongoEngine): SchemaOps {
  const facts = () => engine.coll('store_facts');
  return {
    async ensurePackages(packages: readonly StorePackage[]) {
      const wanted = new Set<StorePackage>(['core', ...packages]);
      const live = await engine.db.listCollections().toArray() as Array<{ name: string; options?: { validator?: unknown } }>;
      const existing = new Set<string>(live.map((c) => c.name));
      let recorded = false;
      // THE FORMAT BEFORE ANY COLLECTION (as the SQL stores, sql.ts): a store that records another format is refused
      // before anything is created in it; a new database, or one whose first open was killed, records none.
      if (existing.has('gnl_store_facts')) {
        const fact = await facts().findOne({ fact_key: 'schema_version' });
        const format = fact ? readMongoWhole(fact.value_number) ?? undefined : undefined;
        if (fact && format !== STORE_FORMAT) throw new StoreFormatError(format, STORE_FORMAT);
        recorded = fact !== null;
      }
      // A COLLECTION OF 0.18'S SHAPE (no validator) UNDER A NAME OF OURS (upgrade/stray.ts), in a store that records its
      // format or beside its own renamed 0.18 collection (an upgrade's build): a 0.18 process that still ran made it, at its boot or by a write (an upsert creates its collection).
      const clashes = (n: string) => (CLASHING_TABLES as readonly string[]).includes(n) && (recorded || existing.has(legacyName(n)));
      const strays = new Set(live.filter((c) => clashes(c.name) && !c.options?.validator).map((c) => c.name));
      if (recorded) refuseReplacedCore('MongoDB', [...strays]);
      // One with rows refuses before anything is created.
      const held = strays.size ? await withRows(engine, readMongoSchema().filter((b) => wanted.has(b.pkg) && strays.has(`gnl_${b.table}`)).map((b) => `gnl_${b.table}`)) : [];
      const still = held.length ? await strayTables(engine) : []; // another process may have adopted one since the listing
      if (held.some((n) => still.includes(n))) throw new StoreUpgradeRequiredError('MongoDB', held.filter((n) => still.includes(n)), false, 'written-after');
      const created: string[] = [];
      for (const block of readMongoSchema()) {
        if (!wanted.has(block.pkg)) continue;
        for (const op of block.ops) {
          if (op.op === 'createCollection') {
            if (existing.has(op.collection)) {
              if (strays.has(op.collection)) { await adoptEmptyStray(engine, block); created.push(block.table); }
              continue;
            }
            try {
              await engine.db.createCollection(op.collection, op.options);
              created.push(block.table);
            } catch (e) {
              if ((e as { code?: number }).code !== NAMESPACE_EXISTS) throw e; // another creator was first
              // …which may have been a 0.18 process's write, since the listing above.
              const [now] = clashes(op.collection) ? await engine.db.listCollections({ name: op.collection }).toArray() : [];
              if (now && !now.options?.validator) await adoptEmptyStray(engine, block);
            }
          } else {
            await engine.db.collection(op.collection).createIndex(op.keys, op.options); // the same index again is a no-op
          }
        }
      }
      // Insert-if-absent, no fence: the fact is written once, and every later ensure (an upgrade run again, each
      // open) leaves it untouched, as `INSERT … ON CONFLICT DO NOTHING` does on the SQL engines.
      await engine.transaction((tx) => mongoInsertIfAbsent(tx, { table: 'store_facts', key: { fact_key: 'schema_version' }, values: factValues('schema_version', { valueNumber: STORE_FORMAT }) }), { label: 'schema_version' });
      // The catalog is read again at the next need, whoever created the tables: a package ANOTHER process created
      // first (nothing created here) is held by this store from now on too — kept stale, a thread's removal skipped
      // every memory table as "not held" and its thread row's delete met the messages' foreign key.
      forgetTablesOf(engine);
      return { created };
    },
    async catalog() {
      const tables = new Set<string>();
      const indexes = new Set<string>();
      for (const c of await engine.db.listCollections({}, { nameOnly: true }).toArray()) {
        const name = String((c as Doc).name);
        if (!name.startsWith('gnl_')) continue;
        const short = name.slice(4);
        tables.add(short);
        for (const i of await engine.db.collection(name).listIndexes().toArray()) indexes.add(`${short}/${String((i as Doc).name)}`);
      }
      return { tables, indexes };
    },
    async readFact(key) {
      const d = await facts().findOne({ fact_key: gateId('fact_key', key, FACT_KEY_LIMIT) });
      return d ? factOf(d) : undefined;
    },
    async readFactsWithPrefix(prefix) {
      gateId('prefix', prefix, FACT_KEY_LIMIT);
      const docs = await facts().find({ fact_key: { $gte: prefix, $lt: prefixEnd(prefix) } }).sort({ fact_key: 1 }).toArray();
      return docs.map(factOf);
    },
    insertFactFirstWins: (key, v) => engine.transaction((tx) => insertFactInMongo(tx, key, v), { label: 'insertFact' }),
    deleteFact: (key) => engine.transaction(async (tx) => (await tx.coll('store_facts').deleteOne({ fact_key: gateId('fact_key', key, FACT_KEY_LIMIT) }, { session: tx.session })).deletedCount > 0, { label: 'deleteFact' }),
    checkFormat: () => engine.transaction(checkFormatInMongo, { label: 'checkFormat' }),
    async recordDebtNote(note: DebtNote) {
      const step = gateId('step', note.step);
      return engine.transaction((tx) => mongoFirstWins(tx, {
        table: 'schema_migrations',
        key: { step },
        values: {
          state: 'blocked', attempts: mongoLong('attempts', 0), last_error: null, blocked_by: note.blockedBy, register: note.register ?? null,
          data_version: note.dataVersion ?? null, package_version: note.packageVersion ?? null, detail: note.detail ?? null,
          started_at: STORE_NOW, finished_at: null,
        },
      }), { label: 'recordDebtNote' });
    },
    async recordStepEnd(end: StepEnd) {
      const step = gateId('step', end.step);
      return engine.transaction(async (tx): Promise<StepTransition> => {
        let row = await mongoLockedRead(tx, { table: 'schema_migrations', key: { step }, mode: 'exclusive' });
        if (!row) {
          const won = await mongoFirstWins(tx, {
            table: 'schema_migrations',
            key: { step },
            values: {
              state: end.outcome, attempts: mongoLong('attempts', 1), last_error: end.outcome === 'failed' ? end.error ?? null : null, blocked_by: null,
              register: end.register ?? null, data_version: end.dataVersion ?? null, package_version: end.packageVersion ?? null,
              detail: end.detail ?? null, started_at: STORE_NOW, finished_at: STORE_NOW,
            },
          });
          if (won === 'inserted') return { kind: 'inserted', to: end.outcome };
          row = await mongoLockedRead(tx, { table: 'schema_migrations', key: { step }, mode: 'exclusive' });
        }
        const from = (row as Doc).state as StepState;
        if (from === 'done' && !end.again) return { kind: 'unchanged', state: 'done' };
        const set: Doc = {
          state: literal(end.outcome),
          attempts: { $add: ['$attempts', mongoLong('attempts', 1)] },
          ...(end.again && end.detail === undefined ? {} : { detail: literal(end.detail ?? null) }),
          finished_at: '$$NOW',
        };
        if (end.outcome === 'failed') set.last_error = literal(end.error ?? null);
        if (end.packageVersion !== undefined) set.package_version = literal(end.packageVersion);
        if (end.dataVersion !== undefined) set.data_version = literal(end.dataVersion);
        const r = await tx.coll('schema_migrations').updateOne({ step, state: from }, [{ $set: set }], { session: tx.session });
        if (r.matchedCount !== 1) throw new Error(`@gnldev/durable: the step ${step} moved inside its transaction`);
        return { kind: 'moved', from, to: end.outcome };
      }, { label: 'recordStepEnd' });
    },
    async readSteps() {
      return (await engine.coll('schema_migrations').find({}).sort({ step: 1 }).toArray()).map(stepOf);
    },
  };
}
