// K-7a, ruling X4: the refusal of an un-upgraded store is a TYPED error with a stable machine code, has a page under
// `docs/errors/`, and the wire status table pins its HTTP status.
//
// PROPOSED SURFACE (names taken from the repo's vocabulary: an `...Error` class and a snake_case code per `errors.ts`,
// a page `docs/errors/<code>.md`, a row in `WIRE_STATUS_BY_CODE`):
//   class `UpgradeRequiredError` (error.name), code `upgrade_required`, page `docs/errors/upgrade_required.md`,
//   HTTP 503 (the store is not served until `gnl upgrade` has run; the same request succeeds afterwards — the family
//   of `draining` and `liveness_unavailable`, both 503).
// For comparison, MEASURED: the existing `run-status` refusal is a plain `Error` with no code; through REST it has no one
// status (404 `run_not_found` on /agents/:name/run, /stream and /resume, because the route's run lookup swallows it; 500 on
// GET /runs). 503 is therefore a proposal, not a copy — a question for the architect (see the report).
// The class is asserted by `name` and `code` only (it need not be exported for the test to hold).
//
// Real stores: SQLite file always, Postgres when GNL_PG_URL is set.
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { claimRunOwner, toJournal, user, WIRE_ERROR_STATUS } from '../src/index.js';
import { newDueStore, seedRuns, kindsAvailable, closeAdmin, type DueStore, type Kind } from './k7a/due-store.js';

vi.spyOn(console, 'warn').mockImplementation(() => {});
const stores: DueStore[] = [];
afterEach(async () => { for (const s of stores.splice(0)) await s.drop(); });
afterAll(async () => { await closeAdmin(); });
const ROOT = join(__dirname, '..', '..', '..');

describe('the refusal of an un-upgraded store is typed', () => {
  it('has a page under docs/errors/ that names its code and its HTTP status', () => {
    const page = join(ROOT, 'docs', 'errors', 'upgrade_required.md');
    expect(existsSync(page), 'docs/errors/upgrade_required.md').toBe(true);
    const text = readFileSync(page, 'utf8');
    expect(text).toContain('upgrade_required');
    expect(text).toMatch(/HTTP 503/);
    expect(text, 'the page says what to run').toMatch(/gnl upgrade/);
  });

  it('the wire status table pins `upgrade_required` to 503', () => {
    expect((WIRE_ERROR_STATUS as Record<string, number | undefined>).upgrade_required).toBe(503);
  });
});

// CHANGELOG: "`UpgradeRequiredError` is no longer thrown by the engine"; a database holding 0.18's tables is refused
// (`StoreUpgradeRequiredError`) until `gnl upgrade`. The class, its code, its docs page and its 503 above stay (an error
// rebuilt from a record or thrown by a foreign store keeps them); the refusal of a 0.18 database is the typed store error.
describe.each(kindsAvailable())('the refusal of a 0.18 database is a StoreUpgradeRequiredError — %s', (kind: Kind) => {
  it('a birth on a 0.18 database throws it, carrying the instruction; nothing of the refused run is written', async () => {
    const store = await newDueStore(kind); stores.push(store);
    await seedRuns(store, { live: ['typed-live'], swept: ['typed-swept'] }, { upgrade: false });
    const tables = () => store.rows(kind === 'sqlite' ? 'SELECT name FROM sqlite_master ORDER BY name' : "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' ORDER BY 1");
    const before = await tables();
    expect(before.map((r) => r.name), 'the 0.18 database holds 0.18 tables').toContain('gnl_runs');
    const s = store.open();
    try {
      const j: any = toJournal(s.runs);
      const err = await claimRunOwner(j, 'typed-fresh', user('ayse')).then(() => ({ name: 'ran', message: '' }), (e: { name?: string; message?: string }) => ({ name: e.name, message: String(e.message ?? '') }));
      expect(err.name, `what the birth threw: ${err.message.slice(0, 80)}`).toBe('StoreUpgradeRequiredError');
      expect(err.message).toMatch(/gnl upgrade/);
    } finally { await store.release(); }
    expect(await tables(), 'nothing was created or changed by the refused birth').toEqual(before);
  });
});
