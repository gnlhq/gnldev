// K-1 closing record AT3 (verifier note K3): `-h` / `--help` is read as a flag only where flags are read.
//
//   after `--`     Arguments after `--` are never flags (AS5), so `gnl <command> -- -h` is NOT a request for help: the command
//                  runs, and `-h` is only an argument it was given. (The verifier's mutation B9 — help read after `--` too —
//                  stayed green: `gnl runs -- -h` printed help instead of the list.)
//   as a value     A flag's value is `-h` (`--work-key -h`, `--not-done -h`): help is printed, exit 0, and nothing is done —
//                  `-h` is never taken as a key, a name, or an answer. (This is the behaviour measured at f810e545; it
//                  refuses nothing and writes nothing.)
//
// Real binary (packages/cli/dist/cli.js), SQLite store of the test's own, one call in doubt so "nothing was answered"
// can be read off the store.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { gnl, runCleanups, tmpDir, sqliteWorld, writeConfig, answered, type Ran } from './as-support.js';

afterAll(runCleanups);

const said = (r: Ran) => `exit ${r.code}${r.timedOut ? ' (timed out)' : ''}\nstdout: ${r.stdout.slice(0, 400)}\nstderr: ${r.stderr.slice(0, 400)}`;
const RUNS_USAGE = 'gnl runs [--status';
const PENDING_USAGE = 'gnl pending';

async function world() {
  const w = await sqliteWorld(); await w.close();
  return { w, cfg: writeConfig(tmpDir('at3'), { sqlite: w.file }), open: () => new SqliteStorage(w.file) };
}

describe('AT3 · `-h` after `--` is an argument, not a request for help (real binary)', () => {
  it('`gnl runs -- -h` runs the command (lists the runs), it does not print help', { timeout: 120_000 }, async () => {
    const { cfg } = await world();
    const r = await gnl(['runs', '--config', cfg, '--', '-h'], { timeoutMs: 60_000 });
    expect(r.stdout, `AT3: help printed after the separator\n${said(r)}`).not.toContain(RUNS_USAGE);
    expect(r.stdout, `the command ran: it listed the run\n${said(r)}`).toMatch(/\bA\b/);
  });
  it('`gnl runs -- --help` runs the command too', { timeout: 120_000 }, async () => {
    const { cfg } = await world();
    const r = await gnl(['runs', '--config', cfg, '--', '--help'], { timeoutMs: 60_000 });
    expect(r.stdout, `AT3: help printed after the separator\n${said(r)}`).not.toContain(RUNS_USAGE);
  });
  it('`gnl pending -- -h` does not print help (the list is printed, nothing is answered)', { timeout: 120_000 }, async () => {
    const { w, cfg, open } = await world();
    const r = await gnl(['pending', '--config', cfg, '--', '-h'], { timeoutMs: 60_000 });
    expect(r.stdout, `AT3: help printed after the separator\n${said(r)}`).not.toContain(`${PENDING_USAGE} [`);
    expect(r.stdout + r.stderr, `the call in doubt is listed\n${said(r)}`).toContain('pay');
    expect(await answered(open, w.key), 'nothing was answered').toBe(false);
  });
  it('control: `-h` BEFORE `--` is help (the separator is the only difference)', { timeout: 120_000 }, async () => {
    const { cfg } = await world();
    const r = await gnl(['runs', '--config', cfg, '-h', '--'], { timeoutMs: 60_000 });
    expect(r.code, said(r)).toBe(0);
    expect(r.stdout, said(r)).toContain(RUNS_USAGE);
  });
});

describe('AT3 · `-h` as a flag\'s value prints help and does nothing (real binary)', () => {
  it('`gnl runs --work-key -h` prints help, exit 0', { timeout: 120_000 }, async () => {
    const { cfg } = await world();
    const r = await gnl(['runs', '--config', cfg, '--work-key', '-h'], { timeoutMs: 60_000 });
    expect(r.code, said(r)).toBe(0);
    expect(r.stdout, said(r)).toContain(RUNS_USAGE);
  });
  it('`gnl pending --not-done -h --yes` prints help; "-h" is not taken as the call, nothing is answered', { timeout: 120_000 }, async () => {
    const { w, cfg, open } = await world();
    const r = await gnl(['pending', '--config', cfg, '--not-done', '-h', '--yes'], { timeoutMs: 60_000 });
    expect(r.code, said(r)).toBe(0);
    expect(r.stdout, said(r)).toContain(PENDING_USAGE);
    expect(await answered(open, w.key), 'nothing was answered').toBe(false);
  });
  it('`gnl pending --config -h` prints help; no config named "-h" is loaded', { timeout: 120_000 }, async () => {
    const dir = tmpDir('at3-cfg');
    const r = await gnl(['pending', '--config', '-h'], { cwd: dir, timeoutMs: 60_000 });
    expect(r.code, said(r)).toBe(0);
    expect(r.stdout, said(r)).toContain(PENDING_USAGE);
    expect(r.stderr, said(r)).not.toMatch(/no gnl\.config|ENOENT|Cannot find|not found/i);
  });
  it('K12-3: `gnl pricing set -h --input 1 --output 2` prints help, exit 0, and writes nothing (no model is priced as "-h")', { timeout: 120_000 }, async () => {
    const cwd = tmpDir('at3-pricing'); const home = join(cwd, '.home'); mkdirSync(home);
    const before = readdirSync(cwd).sort();
    const r = await gnl(['pricing', 'set', '-h', '--input', '1', '--output', '2'], { cwd, env: { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config') }, timeoutMs: 60_000 });
    expect(r.code, said(r)).toBe(0);
    expect(r.stdout, said(r)).toContain('gnl pricing');
    expect(readdirSync(cwd).sort(), 'nothing was created or written').toEqual(before);
    expect(readdirSync(home), 'nothing was written to the home directory').toEqual([]);
  });
});
