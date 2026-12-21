// K-7b ruling B4: when `strictInput` is on and refuses, there is NO extra warning — the error already says it.
// And B2: the refusal does not use up the identity's one warning — a later call of the same id WITHOUT
// strictInput still gets its warning. Green-today guard for the first half (the base warns about nothing at
// all); the second half is red until the warning exists. B21 confirms the second half.
// Postgres runs when GNL_PG_URL is set (one database per test).
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import { InMemoryStorage, toJournal, type Storage } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { runDurable } from '../src/run.js';
import { createGnl } from '../src/registry.js';
import { createMockModel, finalTextResult } from './mock.js';
import { captureWarnings, expectWarningFor, PLACES, type Captured } from './k7b2/warnings.js';

const ends: Array<() => Promise<unknown>> = [];
let w: Captured;
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });

const PG_URL = process.env.GNL_PG_URL;
const STORES: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:')],
];
if (PG_URL) {
  STORES.push(['postgres (real)', async () => {
    const pg = createRequire(import.meta.url)('pg');
    const name = `k7b2_s_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const admin = new pg.Client({ connectionString: PG_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const u = new URL(PG_URL); u.pathname = `/${name}`;
    const s = new PostgresStorage({ connectionString: u.toString() });
    ends.push(async () => { await s.close(); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
    return s;
  }]);
}
const A = 'K7B2-STRICT-PROMPT-A'; const B = 'K7B2-STRICT-PROMPT-B';
const model = () => createMockModel(async () => finalTextResult('ANSWER'));
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

describe.each(STORES)('K-7b B4: a strictInput refusal carries no extra warning — %s', (_s, make) => {
  it('runDurable: refused with RunInputMismatchError, and no K-7b warning beside it', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `k7b2-strict-${unique()}`;
    await runDurable({ journal: j, model: model(), runId: id, prompt: A, strictInput: true } as never);
    const err = await runDurable({ journal: j, model: model(), runId: id, prompt: B, strictInput: true } as never).then(() => undefined, (e: Error) => e);
    expect(err?.name).toBe('RunInputMismatchError');
    expect(w.about(id), 'B4: the error already says it').toEqual([]);
  });

  it("gnl.run under preset 'critical' (strictInput on by default): refused, no K-7b warning", async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `k7b2-critical-${unique()}`;
    const gnl = createGnl({ journal: j, preset: 'critical', agents: { a: { model: model() as never, maxSteps: 4 } } } as never);
    await gnl.run('a', { runId: id, prompt: A } as never);
    const err = await gnl.run('a', { runId: id, prompt: B } as never).then(() => undefined, (e: Error) => e);
    expect(err?.name).toBe('RunInputMismatchError');
    expect(w.about(id)).toEqual([]);
  });

  it('B2: the refusal does not use up the warning — the same id later WITHOUT strictInput is warned about once', async () => {
    const s = await make(); const j = toJournal(s.runs); const id = `k7b2-strict-then-default-${unique()}`;
    await runDurable({ journal: j, model: model(), runId: id, prompt: A } as never);
    await runDurable({ journal: j, model: model(), runId: id, prompt: B, strictInput: true } as never).then(() => undefined, () => undefined);
    expect(w.about(id)).toEqual([]);
    expect((await runDurable({ journal: j, model: model(), runId: id, prompt: B } as never)).text).toBe('ANSWER');
    const said = w.about(id);
    expect(said.length, 'the default call after a strict refusal was not warned about').toBe(1);
    expectWarningFor(PLACES.agent, said[0]!, id, [A, B], w.warned);
  });
});
