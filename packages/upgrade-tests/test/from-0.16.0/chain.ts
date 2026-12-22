// The documented chain for an older store on Postgres (support.ts `upgradeWith018` is the SQLite half), and a raw dump of a
// SQLite file, shared by test/from-0.10.0 and test/from-0.16.0.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { ROOT_018 } from '../support.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

/**
 * Runs the published 0.18.0's own upgrade (every step; with `only`, `gnl upgrade --only` those) on the SQLite file or the
 * Postgres database at `where`, in a child process.
 */
export function upgradeWith018At(kind: 'sqlite' | 'postgres', where: string, only?: string[]): Array<{ name: string; ran: boolean; error: unknown }> {
  if (!ROOT_018) throw new Error('GNL_018_ROOT is not set: the chain from an older store needs the published 0.18.0');
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('./upgrade-018-store.mjs', import.meta.url)), kind, where], {
    env: { ...process.env, GNL_018_ROOT: ROOT_018, ONLY: only?.join(',') ?? '' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(out.trim().split('\n').pop()!);
}

/** Every object of the SQLite file's schema and every row of every table, as one text. */
export function sqliteSnapshot(file: string): string {
  const db = new DatabaseSync(file);
  try {
    const objects = db.prepare(`SELECT type, name, sql FROM sqlite_master ORDER BY type, name`).all() as Array<{ type: string; name: string }>;
    const rows = Object.fromEntries(objects.filter((o) => o.type === 'table').map((o) => {
      const q = db.prepare(`SELECT * FROM "${o.name}" ORDER BY 1`); q.setReadBigInts(true);
      return [o.name, q.all()];
    }));
    return JSON.stringify({ objects, rows }, (_k, v) => (typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v));
  } finally {
    db.close();
  }
}
