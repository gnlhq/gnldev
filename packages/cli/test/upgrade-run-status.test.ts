// `gnl upgrade` and `gnl doctor` on a store 0.10 left: its run table keeps status in four flag columns,
// which this version refuses to serve until the `run-status` step has run. `gnl upgrade` must reach the
// step without booting the store first (a boot is what refuses), and `gnl doctor` must say what is
// pending instead of dying on the refusal.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { SqliteStorage } from '@gnldev/durable/sqlite';

const loadConfig = vi.fn();
vi.mock('../src/config.js', () => ({ loadConfig: (...a: unknown[]) => loadConfig(...a) }));
const { upgradeCommand } = await import('../src/commands/upgrade.js');
const { doctorCommand } = await import('../src/commands/doctor.js');
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (p: string) => any };

let dir: string;
let logged: string[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'gnl-cli-runstatus-'));
  logged = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logged.push(a.join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); loadConfig.mockReset(); process.exitCode = undefined; rmSync(dir, { recursive: true, force: true }); });

/** A Sqlite file whose `gnl_runs` is in 0.10's shape (four flags, the flag index), with a suspended run and a failed one. Nothing else of 0.18 is in it. */
async function flagStore(): Promise<string> {
  const file = join(dir, 'runs.db');
  const db = new DatabaseSync(file);
  for (const sql of [
    `CREATE TABLE gnl_runs (run_id TEXT PRIMARY KEY, suspended INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, running INTEGER NOT NULL DEFAULT 0, canceled INTEGER NOT NULL DEFAULT 0, suspended_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
    `CREATE INDEX gnl_runs_open ON gnl_runs (created_at, run_id) WHERE canceled = 1 OR suspended = 1 OR failed = 1 OR running = 1`,
    `INSERT INTO gnl_runs (run_id, created_at, updated_at) VALUES ('r1', 1, 1)`,
    `INSERT INTO gnl_runs (run_id, suspended, suspended_count, created_at, updated_at) VALUES ('r2', 1, 1, 2, 2)`,
    `INSERT INTO gnl_runs (run_id, failed, created_at, updated_at) VALUES ('r3', 1, 3, 3)`,
  ]) db.exec(sql);
  db.close();
  return file;
}

// A store 0.18 did not write: `gnl upgrade` upgrades from 0.18 only (CHANGELOG: "A store written by an earlier release is
// refused with \"upgrade to 0.18 first\": run 0.18's `gnl upgrade`, then this release's."), so the `run-status` step of 0.10 is not
// run by this version; the command says so, writes nothing, and `gnl doctor` says what is pending instead of dying on the refusal.
describe('a store in 0.10\'s run-status format', () => {
  it('gnl upgrade refuses it with "upgrade to 0.18 first" and writes nothing', async () => {
    const file = await flagStore();
    const rowsOf = () => { const db = new DatabaseSync(file); try { return JSON.stringify(db.prepare('SELECT * FROM gnl_runs ORDER BY run_id').all()); } finally { db.close(); } };
    const before = rowsOf();
    loadConfig.mockImplementation(async () => ({ storage: new SqliteStorage(file) })); // each command closes its store
    await expect(upgradeCommand.run({ argv: ['--list'] })).rejects.toThrow(/upgrade to 0\.18 first/i);
    await expect(upgradeCommand.run({ argv: [] })).rejects.toThrow(/upgrade to 0\.18 first/i);
    expect(rowsOf(), 'nothing was written').toBe(before);
  });

  it('gnl doctor lists the refusal, and exits non-zero, instead of crashing', async () => {
    const storage = new SqliteStorage(await flagStore());
    const config = join(dir, 'gnl.config.ts');
    writeFileSync(config, 'export default {}\n');
    loadConfig.mockResolvedValue({ storage, agents: {} });
    await doctorCommand.run({ argv: ['--config', config] });
    const out = logged.join('\n');
    expect(out).toMatch(/upgrade pending[\s\S]*upgrade to 0\.18 first/i);
    expect(out).toMatch(/gnl upgrade/);
    expect(process.exitCode).toBe(1);
  });
});
