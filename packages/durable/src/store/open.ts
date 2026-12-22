// openStore: opens a store of a given kind on a given database, refuses a server or key it cannot serve,
// creates the tables of the packages in use (package-gated: core always), checks the format, and resolves
// THE KEY. Nothing is written before the key and the server are known to be acceptable.
import { StoreKeyUnknownError, StoreServerError } from './errors.js';
import { keyBytes, resolveKeyRing, type FactsIO, type KeyRing } from './keys.js';
import { openMongo, readMongoTime, readMongoWhole, type MongoEngine } from './mongo-engine.js';
import { bindEngine, engineOf, type Engine, type Store, type StoreKind } from './port.js';
import type { StorePackage } from './schema/ddl.js';
import { insertFactInMongo, mongoSchemaOps } from './schema/mongo.js';
import { insertFactIn, readFactIn, sqlSchemaOps } from './schema/sql.js';
import type { Fact, SchemaOps } from './schema/types.js';
import type { SqlEngine } from './sql-dialect/dialect.js';
import { openMysql } from './sql-dialect/mysql.js';
import { openPostgres } from './sql-dialect/postgres.js';
import { openSqlite } from './sql-dialect/sqlite.js';
import { linkStore } from './views.js';
import { ownersOps } from './owners/ops.js';
import { sqlOwners } from './owners/sql.js';
import { mongoOwners } from './owners/mongo.js';
import { admissionOps } from './admission/ops.js';
import { sqlAdmission } from './admission/sql.js';
import { mongoAdmission } from './admission/mongo.js';
import { toolCallsOps } from './tool-calls/ops.js';
import { sqlToolCalls } from './tool-calls/sql.js';
import { mongoToolCalls } from './tool-calls/mongo.js';
import { stepsOps } from './steps/ops.js';
import { sqlSteps } from './steps/sql.js';
import { mongoSteps } from './steps/mongo.js';
import { endingsOps } from './endings/ops.js';
import { sqlEndings } from './endings/sql.js';
import { mongoEndings } from './endings/mongo.js';
import { messagesOps } from './messages/ops.js';
import { sqlMessages } from './messages/sql.js';
import { mongoMessages } from './messages/mongo.js';
import { metricsOps } from './metrics/ops.js';
import { sqlMetrics } from './metrics/sql.js';
import { mongoMetrics } from './metrics/mongo.js';
import { lineageOps } from './lineage/ops.js';
import { sqlLineage } from './lineage/sql.js';
import { mongoLineage } from './lineage/mongo.js';
import { recordsOps } from './records/ops.js';
import { sqlRecords } from './records/sql.js';
import { mongoRecords } from './records/mongo.js';
import { cancelOps } from './cancel/ops.js';
import { sqlCancel } from './cancel/sql.js';
import { mongoCancel } from './cancel/mongo.js';
import { workflowOps } from './workflow/ops.js';
import { sqlWorkflow } from './workflow/sql.js';
import { mongoWorkflow } from './workflow/mongo.js';
import { queueOps } from './queue/ops.js';
import { sqlQueue } from './queue/sql.js';
import { mongoQueue } from './queue/mongo.js';
import { mongoWork, sqlWork, workOps } from './queue/work.js';
import { schedulerOps } from './scheduler/ops.js';
import { sqlScheduler } from './scheduler/sql.js';
import { mongoScheduler } from './scheduler/mongo.js';
import { systemOps } from './system/ops.js';
import { sqlSystem } from './system/sql.js';
import { mongoSystem } from './system/mongo.js';
import { eventsOps } from './events/ops.js';
import { sqlEvents } from './events/sql.js';
import { mongoEvents } from './events/mongo.js';
import { memoryOps } from './memory/ops.js';
import { sqlMemory } from './memory/sql.js';
import { mongoMemory } from './memory/mongo.js';
import { erasureOps } from './erasure/ops.js';
import { sqlErasure } from './erasure/sql.js';
import { mongoErasure } from './erasure/mongo.js';
import { adoptionOps } from './adoption/ops.js';
import { sqlAdoption } from './adoption/sql.js';
import { mongoAdoption } from './adoption/mongo.js';
import { readsOps } from './reads/ops.js';
import { sqlReads } from './reads/sql.js';
import { mongoReads } from './reads/mongo.js';
import { tablesOf } from './scheduler/installed.js';


/**
 * @internal — built by gnl's storage classes (PostgresStorage, MysqlStorage, MongoStorage, the bundled Sqlite store) from
 * their own options, which they check; `openStore` is not exported from any entry, and the type is published only as a
 * name of the store's contract (`@gnldev/durable/contract`).
 */
export type OpenStoreOptions = (
  // `pool`: the pool a class was handed, the store runs ON it (no second connection; the class ends it, not the store).
  | { readonly kind: 'postgres'; readonly connectionString?: string; readonly pool?: unknown; readonly poolSize?: number }
  | { readonly kind: 'mysql' | 'mariadb'; readonly connectionString?: string; readonly pool?: unknown; readonly poolSize?: number }
  | { readonly kind: 'sqlite'; readonly path: string; /** The driver (default node:sqlite; `libsql` for LibsqlStorage). */ readonly driver?: 'node:sqlite' | 'libsql' }
  | { readonly kind: 'mongodb'; readonly connectionString: string; readonly database?: string }
) & {
  /** The packages in use beyond core, whose tables are created (package-gated). */
  readonly packages?: readonly StorePackage[];
  /** THE KEY, at least 32 bytes. Absent: `GNL_HMAC_KEY` from the environment; `null`: none configured (a generated key is kept in the store). */
  readonly hmacKey?: string | Uint8Array | null;
  /** The keys used before a rotation, kept so that old digests are still found. */
  readonly previousHmacKeys?: ReadonlyArray<string | Uint8Array>;
  /** Where the store's warnings go (default `console.warn`). */
  readonly warn?: (message: string) => void;
  /** @internal test seams: the server's version text (MySQL/MariaDB) or `hello` (MongoDB) in place of asking it. */
  readonly seams?: {
    readonly serverVersion?: () => Promise<string>;
    readonly hello?: () => Promise<Record<string, unknown>>;
    /**
     * THE STORE LAYER'S FAULT INJECTION (PL65f; test infrastructure, `test/store/faults.ts`): the connection the
     * store runs on, wrapped (a chosen statement fails, or answers as a broken store would), and each domain's
     * operations, wrapped so that a statement is known by the operation that sent it.
     */
    readonly faults?: {
      readonly engine: (engine: Engine) => Engine;
      readonly domain: <T extends object>(name: string, ops: T) => T;
    };
  };
};

function sqlFacts(e: SqlEngine, schema: SchemaOps): FactsIO {
  return {
    readPrefix: (p) => schema.readFactsWithPrefix(p),
    tx: (fn) => e.transaction((tx) => fn({ insert: (k, v) => insertFactIn(tx, k, v), read: (k) => readFactIn(tx, k) }), { label: 'keys' }),
  };
}
function mongoFacts(e: MongoEngine, schema: SchemaOps): FactsIO {
  return {
    readPrefix: (p) => schema.readFactsWithPrefix(p),
    tx: (fn) => e.transaction((tx) => fn({
      insert: (k, v) => insertFactInMongo(tx, k, v),
      read: async (k): Promise<Fact | undefined> => {
        const d = await tx.coll('store_facts').findOne({ fact_key: k }, { session: tx.session });
        return d ? { key: d.fact_key, value: d.value ?? null, valueNumber: readMongoWhole(d.value_number), updatedAt: readMongoTime(d.updated_at)! } : undefined;
      },
    }), { label: 'keys' }),
  };
}

export async function openStore(options: OpenStoreOptions): Promise<Store> {
  // THE KEY first: a short key is refused before any connection is made.
  const fromEnv = options.hmacKey === undefined ? process.env.GNL_HMAC_KEY : undefined;
  const given = options.hmacKey ?? fromEnv;
  const configured = given === undefined || given === null || given === '' ? undefined : keyBytes(given, options.hmacKey === undefined ? 'GNL_HMAC_KEY' : 'hmacKey');
  const previous = (options.previousHmacKeys ?? []).map((k, i) => keyBytes(k, `previousHmacKeys[${i}]`));
  const warn = options.warn ?? ((m: string) => console.warn(m));

  let engine: Engine;
  switch (options.kind) {
    case 'postgres': engine = await openPostgres(options); break;
    case 'mysql':
    case 'mariadb': engine = await openMysql({ ...options, readVersion: options.seams?.serverVersion }); break;
    case 'sqlite': engine = await openSqlite(options); break;
    case 'mongodb': engine = await openMongo({ ...options, readHello: options.seams?.hello }); break;
    default: throw new StoreServerError(`unknown store kind ${JSON.stringify((options as { kind?: unknown }).kind)}`);
  }
  const faults = options.seams?.faults;
  if (faults) engine = faults.engine(engine);
  const domain = <T extends object>(name: string, ops: T): T => (faults ? faults.domain(name, ops) : ops);
  try {
    const schema = domain('schema', engine.family === 'sql' ? sqlSchemaOps(engine) : mongoSchemaOps(engine));
    await schema.ensurePackages(options.packages ?? []);
    await schema.checkFormat();
    // The package-gated tables this store holds, read once now (a run's removal deletes `trigger_fires` where they exist).
    await tablesOf(engine);
    const keys = await resolveKeyRing(engine.family === 'sql' ? sqlFacts(engine, schema) : mongoFacts(engine, schema), { configured, previous, warn });
    return await assemble(engine, keys, domain, schema, () => engine.close());
  } catch (e) {
    await engine.close().catch(() => undefined);
    throw e;
  }
}

type Wrap = <T extends object>(name: string, ops: T) => T;

/** The domains, THE KEY's boot check and the store object over an engine whose schema is ready and whose key ring is known. */
async function assemble(engine: Engine, keys: KeyRing, domain: Wrap, schema: SchemaOps, closeEngine: () => Promise<void>): Promise<Store> {
  const kind: StoreKind = engine.family === 'sql' ? engine.dialect.name : 'mongodb';
  let closed = false;
  const own = domain('store', {
    async ping() {
      // A SQL store asks its closed pool, which refuses; MongoDB's driver would reconnect a closed client, so it is told here.
      if (engine.family === 'sql') await engine.query('SELECT 1 AS ok');
      else if (closed) throw new StoreServerError('this store is closed.');
      else await engine.db.command({ ping: 1 });
    },
  });
  let self: Store | undefined;
  const owners = domain('owners', ownersOps(() => self!, engine.family === 'sql' ? sqlOwners(engine, keys) : mongoOwners(engine, keys)));
  const admission = domain('admission', admissionOps(() => self!, engine.family === 'sql' ? sqlAdmission(engine, keys) : mongoAdmission(engine, keys)));
  const toolCalls = domain('toolCalls', toolCallsOps(() => self!, engine.family === 'sql' ? sqlToolCalls(engine, keys) : mongoToolCalls(engine, keys)));
  const steps = domain('steps', stepsOps(() => self!, engine.family === 'sql' ? sqlSteps(engine, keys) : mongoSteps(engine, keys)));
  const endings = domain('endings', endingsOps(() => self!, engine.family === 'sql' ? sqlEndings(engine, keys) : mongoEndings(engine, keys)));
  const messages = domain('messages', messagesOps(() => self!, engine.family === 'sql' ? sqlMessages(engine, keys) : mongoMessages(engine, keys)));
  const metrics = domain('metrics', metricsOps(() => self!, engine.family === 'sql' ? sqlMetrics(engine, keys) : mongoMetrics(engine, keys)));
  const lineage = domain('lineage', lineageOps(() => self!, engine.family === 'sql' ? sqlLineage(engine, keys) : mongoLineage(engine, keys)));
  const records = domain('records', recordsOps(() => self!, engine.family === 'sql' ? sqlRecords(engine, keys) : mongoRecords(engine, keys)));
  const cancel = domain('cancel', cancelOps(() => self!, engine.family === 'sql' ? sqlCancel(engine, keys) : mongoCancel(engine, keys)));
  const workflow = domain('workflow', workflowOps(() => self!, engine.family === 'sql' ? sqlWorkflow(engine, keys) : mongoWorkflow(engine, keys)));
  const queue = domain('queue', { ...queueOps(() => self!, engine.family === 'sql' ? sqlQueue(engine, keys) : mongoQueue(engine, keys)), ...workOps(() => self!, engine.family === 'sql' ? sqlWork(engine) : mongoWork(engine)) });
  const scheduler = domain('scheduler', schedulerOps(() => self!, engine.family === 'sql' ? sqlScheduler(engine, keys) : mongoScheduler(engine, keys)));
  const system = domain('system', systemOps(() => self!, engine.family === 'sql' ? sqlSystem(engine, keys) : mongoSystem(engine, keys)));
  const events = domain('events', eventsOps(() => self!, engine.family === 'sql' ? sqlEvents(engine, keys) : mongoEvents(engine, keys)));
  const memory = domain('memory', memoryOps(() => self!, engine.family === 'sql' ? sqlMemory(engine, keys) : mongoMemory(engine, keys)));
  const reads = domain('reads', readsOps(() => self!, engine.family === 'sql' ? sqlReads(engine, keys) : mongoReads(engine, keys)));
  const erasureImpl = engine.family === 'sql' ? sqlErasure(engine, keys) : mongoErasure(engine, keys);
  // THE KEY's BOOT CHECK (§7d, TC26): a tombstone, a batch tombstone or a receipt under a key id this process does not
  // know refuses the boot, before anything is written: its digests could no longer be found (a run id reborn).
  const unknown = await erasureImpl.unknownKeyIds(keys.knownKeyIds);
  if (unknown.length) throw new StoreKeyUnknownError(unknown);
  const erasure = domain('erasure', erasureOps(() => self!, erasureImpl));
  const adoption = domain('adoption', adoptionOps(() => self!, engine.family === 'sql' ? sqlAdoption(engine) : mongoAdoption(engine)));
  const store: Store = {
    kind,
    schema,
    owners,
    admission,
    toolCalls,
    steps,
    endings,
    messages,
    metrics,
    lineage,
    records,
    cancel,
    workflow,
    queue,
    scheduler,
    system,
    events,
    memory,
    reads,
    erasure,
    adoption,
    keys,
    ping: () => own.ping(),
    async close() {
      if (closed) return;
      closed = true;
      await engine.close();
    },
  };
  // THE STRUCTURAL LINK: the store is a made object, with the raw port (views.ts), before it is frozen.
  linkStore(store);
  self = bindEngine(Object.freeze(store), engine);
  return self;
}

/**
 * @internal — THE STORE LAYER'S FAULT INJECTION on a store already open (the conformance kit, testing.ts): a second
 * store over the SAME connection and key ring, its connection and domains wrapped by `faults` (store/faults.ts). Its
 * data is the store's own; closing it does not close the connection, which stays the store's.
 */
export async function storeWithFaults(store: Store, faults: NonNullable<NonNullable<OpenStoreOptions['seams']>['faults']>): Promise<Store> {
  // The connection is the wrapped store's: the twin's close ends the twin, never the shared connection (a server
  // driver refuses a second close of its pool; SQLite's idempotent close hid it).
  const engine: Engine = { ...faults.engine(engineOf(store)), close: async () => undefined };
  const schema = faults.domain('schema', engine.family === 'sql' ? sqlSchemaOps(engine) : mongoSchemaOps(engine));
  await tablesOf(engine);
  return assemble(engine, store.keys, faults.domain, schema, async () => undefined);
}
