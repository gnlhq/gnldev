// K-1 round AS, rulings AS3 (nearest-flag naming) and AS5 (arguments after `--`), verifier findings J3 and J5.
//
// AR10: every unknown `--` flag of `gnl pending` is refused with a sentence naming the NEAREST known flag, and nothing is
// read or written. The verifier's mutation A12 ("the nearest is always the first of the list") stayed green: no test
// asked which flag is named. Here, for each misspelling a person is likely to make, the flag the sentence names is the one
// they meant — the six flags `gnl pending` knows are all named by some case, so a list-order answer cannot pass.
//
// AS5: `--` ends the flags. What follows it is never read as a flag by `gnl pending` — `-- --not-done K --yes` must not
// answer the call (the verifier saw it answer), `-- --json` must not switch the output to JSON, `-- --config X` must not
// move the store, and a bad flag after `--` is not "an unknown option".
//
// Real binary (packages/cli/dist/cli.js), SQLite store of the test's own. The misspelling cases refuse before any store
// is read, so they need no world; the `--` cases use a world with one call in doubt and check that it is still unanswered.
//
// Red today: the `--` cases (AS5 is not implemented at this tip). The nearest-flag cases are green, so a mutation of the
// naming turns them red.
import { describe, it, expect, afterAll } from 'vitest';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { gnl, runCleanups, tmpDir, sqliteWorld, writeConfig, answered, type Ran } from './as-support.js';

afterAll(runCleanups);

const cases: Array<[string, string]> = [
  // [what the person typed, the flag that is meant]
  ['--notdone', 'not-done'],
  ['--not-don', 'not-done'],
  ['--not_done', 'not-done'],
  ['--no-done', 'not-done'],
  ['--done', 'not-done'],
  ['--jsno', 'json'],
  ['--jason', 'json'],
  ['--yess', 'yes'],
  ['--yse', 'yes'],
  ['--wiat', 'wait'],
  ['--waiting', 'wait'],
  ['--timeot', 'timeout'],
  ['--time-out', 'timeout'],
  ['--confg', 'config'],
  ['--configg', 'config'],
];

describe('AR10/AS3 · `gnl pending` names the flag a person meant (real binary)', () => {
  for (const [typed, meant] of cases) {
    it(`${typed} → the sentence names --${meant}`, { timeout: 60_000 }, async () => {
      const cwd = tmpDir('as3-flags');
      // Both spellings of the misspelled flag: bare, and with a value after it (`--x=v` is read as one flag).
      for (const argv of [[typed], [`${typed}=K`], [typed, 'K', '--yes']]) {
        const r = await gnl(['pending', ...argv], { cwd });
        const said = `${r.stderr}${r.stdout}`;
        expect(r.code, `refused with exit 1: ${argv.join(' ')}\n${said.slice(0, 300)}`).toBe(1);
        expect(said, `says it is unknown: ${argv.join(' ')}`).toMatch(new RegExp(`unknown option ${typed.replace(/[-_.]/g, (m) => `\\${m}`)}\\b`));
        const m = /nearest is (--[a-z-]+)/.exec(said);
        expect(m?.[1], `names the nearest flag (${argv.join(' ')}): ${said.slice(0, 300)}`).toBe(`--${meant}`);
        expect(said, 'nothing was read or written').toMatch(/Nothing was read or written/);
      }
    });
  }
});

describe('AS5 · arguments after `--` are never read as flags by `gnl pending` (real binary, SQLite)', () => {
  async function world() {
    const w = await sqliteWorld(); await w.close();
    const dir = tmpDir('as5-sep');
    return { w, cfg: writeConfig(dir, { sqlite: w.file }), open: () => new SqliteStorage(w.file), dir };
  }
  const said = (r: Ran) => `exit ${r.code}\nstdout: ${r.stdout.slice(0, 300)}\nstderr: ${r.stderr.slice(0, 300)}`;

  it('`-- --not-done K --yes` does not answer the call', { timeout: 120_000 }, async () => {
    const { w, cfg, open } = await world();
    const r = await gnl(['pending', '--config', cfg, '--', '--not-done', w.key, '--yes']);
    expect(await answered(open, w.key), `AS5: nothing was written\n${said(r)}`).toBe(false);
    expect(r.stdout + r.stderr, 'no "recorded" line').not.toMatch(/recorded as not done/);
  });

  it('`--not-done K --yes -- --yes` is the same as without the part after `--`: the answer is the flags before it', { timeout: 120_000 }, async () => {
    // The part before `--` is read as before; the part after it adds nothing. Without --yes before the separator, the
    // call is refused with the sentence and nothing is written — a `--yes` after `--` is not the confirmation.
    const { w, cfg, open } = await world();
    const r = await gnl(['pending', '--config', cfg, '--not-done', w.key, '--', '--yes']);
    expect(await answered(open, w.key), `AS5: a --yes after the separator is not the confirmation\n${said(r)}`).toBe(false);
    expect(r.code, said(r)).toBe(1);
  });

  it('`-- --json` does not switch the output to JSON', { timeout: 120_000 }, async () => {
    const { cfg } = await world();
    const r = await gnl(['pending', '--config', cfg, '--', '--json']);
    expect(() => JSON.parse(r.stdout), `AS5: stdout is not the --json document\n${said(r)}`).toThrow();
  });

  it('`-- --config <elsewhere>` does not move the store', { timeout: 120_000 }, async () => {
    const { cfg, dir } = await world();
    const r = await gnl(['pending', '--config', cfg, '--', '--config', `${dir}/no-such-config.ts`]);
    expect(r.stdout + r.stderr, `AS5: the config after the separator is never loaded\n${said(r)}`).not.toMatch(/no-such-config/);
  });

  it('a misspelled flag after `--` is not an "unknown option"', { timeout: 120_000 }, async () => {
    const { cfg } = await world();
    const r = await gnl(['pending', '--config', cfg, '--', '--notdone']);
    expect(r.stdout + r.stderr, `AS5: after \`--\` nothing is a flag\n${said(r)}`).not.toMatch(/unknown option --notdone/);
  });

  it('control: the same flags BEFORE `--` still work (the separator is the only difference)', { timeout: 120_000 }, async () => {
    const { w, cfg, open } = await world();
    const r = await gnl(['pending', '--config', cfg, '--not-done', w.key, '--yes', '--']);
    expect(r.code, said(r)).toBe(0);
    expect(await answered(open, w.key), 'answered').toBe(true);
  });
});
