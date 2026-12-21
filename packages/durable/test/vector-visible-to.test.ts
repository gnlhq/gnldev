// `visibleTo` — one rule, every vector store: an end user is answered from the general shelf and their
// own, never another user's and never an unlabelled document. Run against each implementation, because
// the rule lives in each (SQL in two, code in the rest) and a store that silently ignores an option it
// does not know would still type-check.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorage, withOrgStorage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { freshPostgresDatabase } from './real-backends.js';
import { InMemoryVectorStore, GraphRag } from '../../rag/src/index.js';
import type { VectorItem, VectorMatch, VectorQueryOptions } from '../src/storage.js';

type Store = { upsert(i: VectorItem[]): Promise<void>; query(e: number[], k: number, o?: VectorQueryOptions): Promise<VectorMatch[]> };

const dirs: string[] = [];
const opened: Array<{ close?(): Promise<void> | void }> = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const s of opened.splice(0)) await Promise.resolve(s.close?.()).catch(() => {});
});
const PG_URL = process.env.GNL_PG_URL;
const sqlitePath = () => { const d = mkdtempSync(join(tmpdir(), 'gnl-vis-')); dirs.push(d); return join(d, 't.db'); };

const STORES: Array<[string, () => Promise<Store>]> = [
  ['InMemoryStorage', async () => new InMemoryStorage().vectors!],
  ['SqliteStorage', async () => { const s = new SqliteStorage(sqlitePath()); opened.push(s); return s.vectors!; }],
  // Postgres: a real database of its own (pg-mem is refused by name); only where GNL_PG_URL is set.
  ...(PG_URL ? [['PostgresStorage', async () => {
    const s = new PostgresStorage({ connectionString: await freshPostgresDatabase(PG_URL) });
    await s.init!();
    opened.push(s);
    return s.vectors!;
  }] as [string, () => Promise<Store>]] : []),
  ['withOrgStorage', async () => withOrgStorage(new InMemoryStorage(), 'acme').vectors!],
  ['rag InMemoryVectorStore', async () => new InMemoryVectorStore()],
  ['rag GraphRag', async () => new GraphRag({ threshold: 0.6, hops: 1, decay: 0.8, seeds: 2 })],
];

const Q = [1, 0, 0];
// Ayşe's documents sit CLOSER to the query than Mehmet's: a store that ranked first and filtered after
// would hand Mehmet fewer than he asked for, so the count below is part of the assertion.
const CORPUS: VectorItem[] = [
  { id: 'a1', text: 'ayse-1', owner: 'ayse', embedding: [1, 0, 0] },
  { id: 'a2', text: 'ayse-2', owner: 'ayse', embedding: [0.99, 0.14, 0] },
  { id: 'm1', text: 'mehmet-1', owner: 'mehmet', embedding: [0.8, 0.6, 0] },
  { id: 'g1', text: 'general-1', shared: true, embedding: [0.7, 0.71, 0] },
  { id: 'u1', text: 'untagged-1', embedding: [0.98, 0.2, 0] },
];
const ids = (ms: VectorMatch[]) => ms.map((m) => m.id).sort();

describe.each(STORES)('%s', (_name, make) => {
  it('an end user gets the general shelf and their own — the full count, not what survived a global top K', async () => {
    const s = await make();
    await s.upsert(CORPUS);
    expect(ids(await s.query(Q, 2, { visibleTo: 'mehmet' }))).toEqual(['g1', 'm1']);
    expect(ids(await s.query(Q, 10, { visibleTo: 'ayse' }))).toEqual(['a1', 'a2', 'g1']);
  });

  it('an unlabelled document is nobody\'s, and a stranger sees only the general shelf', async () => {
    const s = await make();
    await s.upsert(CORPUS);
    expect(ids(await s.query(Q, 10, { visibleTo: 'nobody-here' }))).toEqual(['g1']);
  });

  it('no end user, no narrowing', async () => {
    const s = await make();
    await s.upsert(CORPUS);
    expect(ids(await s.query(Q, 10))).toEqual(['a1', 'a2', 'g1', 'm1', 'u1']);
  });

  it('the label comes back with the match', async () => {
    const s = await make();
    await s.upsert(CORPUS);
    const got = Object.fromEntries((await s.query(Q, 10)).map((m) => [m.id, { owner: m.owner, shared: m.shared }]));
    expect(got.a1).toEqual({ owner: 'ayse', shared: undefined });
    expect(got.g1).toEqual({ owner: undefined, shared: true });
  });
});

describe('GraphRag: the walk cannot carry another user\'s document', () => {
  it('a neighbour strongly linked to a visible hit stays out when it is not yours', async () => {
    const g = new GraphRag({ threshold: 0.6, hops: 1, decay: 0.8, seeds: 2 });
    await g.upsert([
      { id: 'bridge', text: 'general bridge', shared: true, embedding: [0.7, 0.7, 0] },
      { id: 'far', text: 'ayse only via walk', owner: 'ayse', embedding: [0, 1, 0] },
    ]);
    expect(ids(await g.query(Q, 10))).toEqual(['bridge', 'far']); // the edge is real
    expect(ids(await g.query(Q, 10, { visibleTo: 'mehmet' }))).toEqual(['bridge']);
  });
});

// "An existing SQLite file, the morning of the upgrade" (a four-column `gnl_vectors` gaining its label columns on open) is gone:
// a store of an earlier format is not served at all, and only its upgrade changes it (CHANGELOG "A store of an earlier format
// is not served at all, by the store's format check"; an-earlier-store-is-changed-only-by-its-upgrade.test.ts W1/W5). Its
// promise that an unlabelled document is visible to staff and to no end user is asserted above ("an unlabelled document is
// nobody's", "no end user, no narrowing") on every store.
