// A part's store, opened from its location alone (two-part test). Plain module: the child process imports it too.
export type StoreKind = 'in-memory' | 'sqlite' | 'postgres' | 'mysql' | 'mariadb' | 'mongodb';
/** Where a part's database is: a SQLite file path, a server URL naming the part's database, or (in-memory) nothing. */
export interface Location { kind: StoreKind; at: string }

/** Opens the part's store from its location (only the published entry points: one module copy of durable). */
export async function openStore(loc: Location): Promise<any> {
  switch (loc.kind) {
    case 'in-memory': { const { InMemoryStorage } = await import('@gnldev/durable'); return new InMemoryStorage(); }
    case 'sqlite': { const { SqliteStorage } = await import('@gnldev/durable/sqlite'); return new SqliteStorage(loc.at); }
    case 'postgres': { const { PostgresStorage } = await import('@gnldev/durable/postgres'); return new PostgresStorage({ connectionString: loc.at }); }
    case 'mysql': case 'mariadb': { const { MysqlStorage } = await import('@gnldev/durable/mysql'); return new MysqlStorage({ connectionString: loc.at }); }
    case 'mongodb': { const { MongoStorage } = await import('@gnldev/durable/mongo'); return new MongoStorage({ connectionString: loc.at }); }
  }
}

