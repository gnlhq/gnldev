// K-1 round AS, ruling AS5 (verifier finding J5): `gnl <command> --help` and `gnl <command> -h` work on EVERY command.
//
// AR10 made `gnl pending` read its flags strictly, and `--help` became "unknown option --help" there (it used to print the
// list). AS5: help is not a refusal anywhere — every command prints its help and exits 0, without doing what the command
// does. Strict parsing stays limited to `gnl pending`; this test does not ask any other command to be strict.
//
// The commands are enumerated from the CLI's own command table (`commandList`, src/commands/index.ts), so a command added
// later is covered without touching this file. Each one is run through the real binary (packages/cli/dist/cli.js) in an
// EMPTY directory with an empty HOME and no gnl.config — if help is not answered first, the command either fails to find a
// config (exit 1) or does its work; both are red. After the run the directory is still empty (nothing scaffolded, written
// or started) and the process ended on its own (no server left serving).
//
// Asserted per command and per spelling (`--help`, `-h`, and `--help` after other arguments):
//   exit 0 · help text on stdout that names the command (its usage line) · nothing on stderr that is an error ·
//   no file created in the directory.
// Baseline (green today): `gnl help <command>` prints the same usage and summary.
//
// Red today: whichever commands do not answer `--help`/`-h` before doing their work — the failing cells name them.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { commandList } from '../src/commands/index.js';
import { gnl, runCleanups, tmpDir } from './as-support.js';

afterAll(runCleanups);

describe('AS5 · the command table is what is tested', () => {
  it('has the commands the CLI lists (a guard against enumerating nothing)', () => {
    expect(commandList.length, 'the table lists the commands').toBeGreaterThanOrEqual(15);
    expect(commandList.map((c) => c.name)).toEqual(expect.arrayContaining(['init', 'dev', 'pending', 'upgrade', 'resume', 'sweep', 'rm']));
  });
});

const spellings: string[][] = [['--help'], ['-h'], ['x', '--help']];

describe('AS5 · `--help` and `-h` work on every `gnl` command (real binary)', () => {
  for (const command of commandList) {
    describe(`gnl ${command.name}`, () => {
      it('baseline: `gnl help ' + command.name + '` prints its usage', { timeout: 60_000 }, async () => {
        const cwd = tmpDir('as5-help');
        const r = await gnl(['help', command.name], { cwd, timeoutMs: 20_000 });
        expect(r.code).toBe(0);
        expect(r.stdout).toContain(command.usage);
      });
      for (const extra of spellings) {
        const args = [command.name, ...extra];
        it(`\`gnl ${args.join(' ')}\`: exit 0, help on stdout, nothing done`, { timeout: 60_000 }, async () => {
          const cwd = tmpDir('as5-help'); const home = join(cwd, '.home'); mkdirSync(home);
          const before = readdirSync(cwd).sort();
          const r = await gnl(args, { cwd, env: { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, '.config') }, timeoutMs: 20_000 });
          const said = `exit ${r.code}${r.timedOut ? ' (did not end: it started to work)' : ''}\nstdout: ${r.stdout.slice(0, 300)}\nstderr: ${r.stderr.slice(0, 300)}`;
          expect(r.timedOut, `help ends on its own\n${said}`).toBe(false);
          expect(r.code, `AS5: help is not a refusal\n${said}`).toBe(0);
          expect(r.stdout, `AS5: the help text names the command\n${said}`).toContain(`gnl ${command.name}`);
          expect(r.stdout.trim().length, `AS5: help text is on stdout\n${said}`).toBeGreaterThan(20);
          expect(r.stderr, `AS5: no error on stderr\n${said}`).not.toMatch(/unknown option|error|not found|ENOENT|no gnl\.config|Cannot find/i);
          expect(readdirSync(cwd).sort(), 'AS5: nothing was created or written').toEqual(before);
        });
      }
    });
  }
});
