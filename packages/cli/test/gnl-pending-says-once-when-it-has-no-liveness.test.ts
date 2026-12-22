// K-1 round AS, rulings AS2 and AS3 (verifier finding J2, J3): the AR3 note.
//
// When `gnl pending` cannot establish process liveness on a store that should have it — a transaction-mode pooler URL,
// or a session that could not be opened (a pool built from PG* variables says nowhere to open one) — it says so ONCE,
// in one sentence, and refuses nothing (AR3). AS2: the note is also written on the script paths — `--json` and
// `--not-done K --yes` — and ALWAYS on stderr, never into what stdout carries (the JSON).
//
// Asserted, on the REAL binary (packages/cli/dist/cli.js — build first: `pnpm --filter @gnldev/cli build`):
//   absent    a store whose liveness works (a direct Postgres URL, SQLite): no note on any path.
//   present   a pooler URL / an env-configured pool: the note appears exactly once on stderr — plain `gnl pending`,
//             `gnl pending --json`, `gnl pending --not-done K --yes` — and on no path on stdout.
//   json      with `--json`, stdout is exactly one JSON document (parses), the note is not in it.
//   refuses   nothing: `--not-done K --yes` through the pooler is accepted (exit 0, recorded), the plain list still
//             exits 2 and lists the call; the note changes no answer.
// And in the terminal (the interactive path, the real prompt on a pseudo-terminal): the note is written once, on stderr,
// before the first question, and not at all on a store whose liveness works.
//
// The pooler cells need GNL_PG_TXPOOL_URL (CI's `pgbouncer` service) and GNL_PG_URL; without them they are skipped.
// Postgres cells need GNL_PG_URL. SQLite always runs.
//
// Red today (AS2 is not implemented at this tip): the note goes to stdout (`console.log`) on the plain path, is absent
// on `--json` and on `--not-done K --yes`. The "absent" cells and the "nothing refused" cells are green.
import { describe, it, expect, afterAll, vi, afterEach } from 'vitest';
import * as durable from '@gnldev/durable';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { NOTE, count, PG_URL, POOLER_URL, gnl, answered, runCleanups, tmpDir, sqliteWorld, postgresWorld, viaPooler, writeConfig, pgEnvFor, terminal, type Ran } from './as-support.js';

afterAll(runCleanups);
afterEach(() => vi.restoreAllMocks());

/** One cell: a store, how the binary reaches it, and whether the note belongs. */
interface Cell { name: string; skip: boolean; note: boolean; make: () => Promise<{ cfg: string; key: string; env?: Record<string, string>; open: () => any }> }
const cells: Cell[] = [
  { name: 'SQLite (liveness works)', skip: false, note: false, make: async () => {
    const w = await sqliteWorld(); await w.close(); const dir = tmpDir('as3-cfg');
    return { cfg: writeConfig(dir, { sqlite: w.file }), key: w.key, open: () => new SqliteStorage(w.file) };
  } },
  { name: 'Postgres, direct URL (liveness works)', skip: !PG_URL, note: false, make: async () => {
    const w = await postgresWorld('as3_direct'); await w.close(); const dir = tmpDir('as3-cfg');
    return { cfg: writeConfig(dir, { pg: w.url }), key: w.key, open: () => new PostgresStorage({ connectionString: w.url }) };
  } },
  { name: 'Postgres through a transaction-mode pooler URL', skip: !PG_URL || !POOLER_URL, note: true, make: async () => {
    const w = await postgresWorld('as3_pool'); await w.close(); const dir = tmpDir('as3-cfg');
    return { cfg: writeConfig(dir, { pg: viaPooler(w.url) }), key: w.key, open: () => new PostgresStorage({ connectionString: w.url }) };
  } },
  { name: 'Postgres, a pool from PG* variables (no session can be opened)', skip: !PG_URL, note: true, make: async () => {
    const w = await postgresWorld('as3_env'); await w.close(); const dir = tmpDir('as3-cfg');
    return { cfg: writeConfig(dir, { envPool: true }), key: w.key, env: pgEnvFor(w.dbName!), open: () => new PostgresStorage({ connectionString: w.url }) };
  } },
];

const where = (r: Ran) => `exit ${r.code}\nstdout: ${r.stdout.slice(0, 400)}\nstderr: ${r.stderr.slice(0, 400)}`;

for (const cell of cells) {
  describe.skipIf(cell.skip)(`AS2/AS3 · the AR3 note, real binary · ${cell.name}`, () => {
    it('plain `gnl pending`: the list; the note ' + (cell.note ? 'once, on stderr' : 'absent'), { timeout: 120_000 }, async () => {
      const w = await cell.make();
      const r = await gnl(['pending', '--config', w.cfg], { env: w.env });
      expect(r.code, `lists the call and says it blocks (nothing is refused)\n${where(r)}`).toBe(2);
      expect(r.stdout, 'the list is on stdout').toMatch(/in doubt/);
      if (cell.note) {
        expect(count(r.stderr, NOTE), `AR3/AS2: the note exactly once, on stderr\n${where(r)}`).toBe(1);
        expect(count(r.stdout, NOTE), `AS2: never on stdout\n${where(r)}`).toBe(0);
      } else {
        expect(count(r.stdout + r.stderr, NOTE), `no note where liveness works\n${where(r)}`).toBe(0);
      }
    });

    it('`gnl pending --json`: stdout is one JSON document without the note; the note ' + (cell.note ? 'once on stderr' : 'absent'), { timeout: 120_000 }, async () => {
      const w = await cell.make();
      const r = await gnl(['pending', '--json', '--config', w.cfg], { env: w.env });
      expect(r.code, where(r)).toBe(2);
      let parsed: any;
      expect(() => { parsed = JSON.parse(r.stdout); }, `AS2: stdout parses as JSON (the note is not in it)\n${where(r)}`).not.toThrow();
      expect(parsed.inDoubt.some((c: any) => c.key === w.key), 'the call is listed').toBe(true);
      expect(count(r.stdout, NOTE), 'AS2: not in the JSON').toBe(0);
      expect(count(r.stderr, NOTE), cell.note ? `AS2: once on stderr\n${where(r)}` : `absent\n${where(r)}`).toBe(cell.note ? 1 : 0);
    });

    it('`gnl pending --not-done K --yes`: accepted and recorded; the note ' + (cell.note ? 'once on stderr' : 'absent'), { timeout: 120_000 }, async () => {
      const w = await cell.make();
      const r = await gnl(['pending', '--not-done', w.key, '--yes', '--config', w.cfg], { env: w.env });
      expect(r.code, `AR3: nothing is refused\n${where(r)}`).toBe(0);
      expect(r.stdout, 'the answer is reported on stdout').toMatch(/recorded as not done/);
      expect(await answered(w.open, w.key), 'the answer is on the call').toBe(true);
      expect(count(r.stdout, NOTE), `AS2: never on stdout\n${where(r)}`).toBe(0);
      expect(count(r.stderr, NOTE), cell.note ? `AS2: once on stderr\n${where(r)}` : `absent\n${where(r)}`).toBe(cell.note ? 1 : 0);
    });

    it('`--not-done K --yes --json` together: stdout is not mixed with the note', { timeout: 120_000 }, async () => {
      const w = await cell.make();
      const r = await gnl(['pending', '--not-done', w.key, '--yes', '--json', '--config', w.cfg], { env: w.env });
      expect(r.code, where(r)).toBe(0);
      expect(count(r.stdout, NOTE), `AS2: never on stdout\n${where(r)}`).toBe(0);
      expect(count(r.stderr, NOTE), cell.note ? `AS2: once on stderr\n${where(r)}` : `absent\n${where(r)}`).toBe(cell.note ? 1 : 0);
    });
  });
}

// ---- the interactive path: the real prompt on a pseudo-terminal ---------------------------------------------------
const { settlePending } = await import('../src/commands/pending.js');
const interactiveCells = cells.filter((c) => c.name.startsWith('SQLite') || c.name.includes('direct') || c.name.includes('pooler URL'));
for (const cell of interactiveCells) {
  describe.skipIf(cell.skip)(`AS3 · the AR3 note in the terminal · ${cell.name}`, () => {
    it(cell.note ? 'written once, on stderr, before the first question' : 'not written', { timeout: 120_000 }, async () => {
      const w = await cell.make();
      // The store the command is GIVEN is the one the binary's config file builds (pooler URL, direct URL, SQLite).
      const { loadConfig } = await import('../src/config.js');
      const config = await loadConfig(w.cfg);
      const events: string[] = []; const out: string[] = []; const err: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); });
      vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { err.push(a.join(' ')); events.push('stderr'); });
      vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { err.push(a.join(' ')); events.push('stderr'); });
      const term = terminal({ columns: 100, rows: 40, keys: (n) => { events.push(`question${n}`); return 'Q'; } });
      try { await settlePending(config as never, durable as never, { interactive: true, wait: false }); } finally { term.stop(); await (config.storage as any)?.close?.(); }
      const all = [...out, ...err].join('\n');
      expect(term.opened.length, 'a question was asked (the terminal path ran)').toBeGreaterThan(0);
      if (cell.note) {
        expect(count(err.join('\n'), NOTE), `AS3: the note once, on stderr (stderr: ${err.join(' | ').slice(0, 300)}; stdout: ${out.join(' | ').slice(0, 300)})`).toBe(1);
        expect(count(out.join('\n') + term.screen.text(), NOTE), 'AS2: never on stdout or on the screen the prompt draws').toBe(0);
        expect(events.indexOf('stderr'), 'before the first question').toBeLessThan(events.indexOf('question0'));
        expect(events.indexOf('stderr'), 'the note was written').toBeGreaterThanOrEqual(0);
      } else {
        expect(count(all + term.screen.text(), NOTE), 'no note where liveness works').toBe(0);
      }
    });
  });
}
