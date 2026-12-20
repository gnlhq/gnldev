// THE UPGRADE'S LAST FAMILIES (plan A15, "A15f"; the owner's test policy: one test per record SHAPE): a 0.18 store
// written through TODAY'S OWN CODE (the metrics counters, claims and usage as 0.18 wrote them: fixtures/metrics-0.18.ts; the registration
// records and purge marks, the budget documents, today's journal user store and journal audit sink), upgraded by the
// new module, read back through the new store (`store.reads`, `store.owners`, the staff store of `@gnldev/auth-ee`)
// and compared with today's answer on the same file. Then a kill at every statement of each new step resumes to the
// same rows, the short-key refusal and the dry run. SQLite; the other engines run these on the servers.
import { describe, expect, it } from 'vitest';
import { createJournalUserStore } from './fixtures/staff-user-store-0.18.js';
import { createJournalAuditSink, readJournalAudit } from './fixtures/staff-audit-0.18.js';
import { staffOps } from '../../../../auth-ee/src/store/staff/ops.js';
import { registeredOrganizations018 } from './fixtures/organizations-0.18.js';
import { readBudget018 } from './fixtures/budget-0.18.js';
import { getOrgUsage018, readCounter018, readMetricsSummary018, recordRunMetrics018, recordRunScores018, recordRunUsage018 } from './fixtures/metrics-0.18.js';
import { stampFormat } from '../../../src/format.js';
import { METRICS_ALL_KEY } from '../../../src/metrics.js';
import { legacy018 } from '../../legacy-018.js';
import { engineOf } from '../../../src/store/port.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { legacyTokenHex } from '../../../src/store/upgrade/staff.js';
import { StoreKeyTooShortError } from '../../../src/store/errors.js';
import { faultSeams } from '../faults.js';
import { checksumOf, cloneFile, copyFixture, DatabaseSync, openNew, sqliteOptions, write018 } from './fixture.js';

const SECRET = 'an-audit-secret-of-at-least-32-bytes!!';
const model = (n: number) => ({ usage: { inputTokens: n / 2, outputTokens: n / 2, totalTokens: n } });
const tokens: Record<string, string> = {};

async function run(j: any, id: string, n: number, agent?: string): Promise<void> {
  await j.put(`${id}:input`, stampFormat({ prompt: 'p' }));
  await j.put(`${id}:model:0`, model(n));
  await j.put(`${id}:outcome`, { status: 'completed', at: Date.now() });
  // 0.18's own writes of the ending: the counters, the claim and the run's row, then the organization's usage.
  await recordRunMetrics018(j, id, { tokens: n, modelSteps: 1, toolCalls: 0, ...(agent ? { agentName: agent } : {}) });
  await recordRunUsage018(j, id, { tokens: n });
}

const world = () => write018(async (j) => {
  // U-6: runs counted by today's metrics (the whole organization, one agent named with a `:`), one scored run, a
  // run of an organization, and a run that never ended (no claim: not counted).
  await run(j, 'r1', 100, 'support:bot');
  await run(j, 'r2', 40);
  await recordRunScores018(j, 'r1', 'support:bot', { quality: 0.8, tone: { score: 0.3 } });
  await run((await legacy018()).withOrg(j, 'acme'), 'a1', 60);
  await j.put('r3:input', stampFormat({ prompt: 'p' }));
  // The organizations: registered; deleted then purged; purged then registered again; a mark alone.
  await j.put('__org__:acme', { id: 'acme', label: 'Acme', createdAt: 1_700_000_000_000 });
  await j.put('__org__:gone', null);
  await j.put('__org_purged__:gone', { at: 1_700_000_100_000, n: 3 });
  await j.put('__org_purged__:back', { at: 1_700_000_200_000, n: 1 });
  await j.put('__org__:back', { id: 'back', createdAt: 1_700_000_300_000 });
  // The budgets: limits past the column's scale (rounded down), a document with no limit, the platform default.
  await j.put('__budget__:acme', { usdLimit: 1.2345678919, tokenLimit: 1000.7 });
  await j.put('__budget__:back', {});
  await j.put('__budget__:default', { usdLimit: 5, tokenLimit: 10 });
  // The staff directory through today's journal user store, and its audit trail through today's journal sink.
  const users = createJournalUserStore(j, { seats: 3 });
  await users.bindLicenceSeats(3);
  const a = await users.create({ email: 'Ann@X.io', name: 'Ann', roles: ['viewer', 'admin'], permissions: ['runs:read', 'runs:cancel'], kind: 'operator' } as never);
  const b = await users.create({ email: 'bob@x.io', roles: ['member'], orgId: 'acme' } as never);
  const c = await users.create({ email: 'cy@x.io', roles: ['viewer'] } as never);
  await users.revoke(c.user.id);
  tokens.ann = a.token; tokens.bob = b.token; tokens.cy = c.token;
  await users.authenticate(a.token);
  const sink = createJournalAuditSink(j, { secret: SECRET });
  await sink.write({ ts: 1_700_000_400_000, principalId: a.user.id, kind: 'operator', path: '/runs', method: 'GET', action: 'read', allowed: true, status: 200 } as never);
  await sink.write({ ts: 1_700_000_400_001, principalId: b.user.id, kind: 'subject', orgId: 'acme', path: '/runs/r1', method: 'DELETE', action: 'delete', permission: 'runs:delete', allowed: false, reason: 'forbidden', detail: 'no grant' } as never);
});

const detail = (report: any, step: string) => report.steps.find((x: any) => x.step === step)!.detail as Record<string, any>;
/** The 0.18 file read through the PUBLISHED 0.18 storage and journal (today's storage refuses a 0.18 file until `upgrade()`). */
async function today<T>(path: string, f: (j: any) => Promise<T>): Promise<T> {
  const old = await legacy018();
  const st = new old.SqliteStorage(path);
  try { return await f(old.toJournal(st.runs) as any); } finally { await st.close(); }
}
function rows(path: string, sql: string): Array<Record<string, any>> {
  const db = new DatabaseSync(path);
  try { return db.prepare(sql).all() as never; } finally { db.close(); }
}

describe('the upgrade from 0.18: metrics, organizations, budget and staff (SQLite)', () => {
  it('U-6 THE METRICS COUNTERS: readMetricsSummary and every counter key read today\'s numbers (scores, an agent\'s day included)', async () => {
    const path = await world();
    const keys = rows(path, `SELECT DISTINCT key FROM gnl_counters WHERE key LIKE '%__metrics__:%'`).map((r) => String(r.key).replace(/#\d+$/, ''));
    const old = await legacy018();
    const was = await today(path, async (j) => ({
      summary: await readMetricsSummary018(j, { days: 3 }), acme: await readMetricsSummary018(old.withOrg(j, 'acme'), { days: 0 }),
      keys: Object.fromEntries(await Promise.all([...new Set(keys)].map(async (k) => [k, await readCounter018(j, k)] as const))),
    }));
    expect(was.summary.all?.runs).toBe(2);
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    expect(await s.reads.readMetricsSummary({ orgId: '', days: 3 })).toEqual(was.summary);
    expect(await s.reads.readMetricsSummary({ orgId: 'acme', days: 0 })).toEqual(was.acme);
    for (const [k, v] of Object.entries(was.keys)) {
      const m = /^org:([^:]+):(.*)$/.exec(k);
      // The new reader adds the exact `costUsd` and each score's `avg` (A14b's reads, `reads/metrics-ops.ts`); the rest is today's.
      const got = { ...(await s.reads.readMetricsCounter({ orgId: m ? m[1]! : '', key: m ? m[2]! : k })) } as Record<string, number>;
      for (const f of Object.keys(got)) if (/^score:.*:avg$/.test(f) || (f === 'costUsd' && v?.costUsd === undefined)) delete got[f];
      expect(got, k).toEqual(v);
    }
    expect(detail(report, 'legacy-metrics')).toMatchObject({ unknownFields: {}, countedRuns: 3, scoredRuns: 1 });
    expect(keys).toContain(METRICS_ALL_KEY);
  });

  it('U-6 THE RUN\'S MARKS AND org_usage: counted_outcome/day/agent from today\'s claim, scores_counted_at; readUsage reads today\'s tokens and cost', async () => {
    const path = await world();
    const was = await today(path, async (j) => ({ root: await getOrgUsage018(j), acme: await getOrgUsage018((await legacy018()).withOrg(j, 'acme') as never) }));
    await upgradeFrom018({ store: sqliteOptions(path) });
    const marks = rows(path, `SELECT org_id, run_id, counted_outcome, counted_day IS NOT NULL AS day, counted_agent, scores_counted_at IS NOT NULL AS scored FROM gnl_runs ORDER BY org_id, run_id`);
    expect(marks).toEqual([
      { org_id: '', run_id: 'r1', counted_outcome: 'completed', day: 1, counted_agent: 'support_bot', scored: 1 },
      { org_id: '', run_id: 'r2', counted_outcome: 'completed', day: 1, counted_agent: null, scored: 0 },
      { org_id: '', run_id: 'r3', counted_outcome: null, day: 0, counted_agent: null, scored: 0 },
      { org_id: 'acme', run_id: 'a1', counted_outcome: 'completed', day: 1, counted_agent: null, scored: 0 },
    ]);
    const s = await openNew(path);
    for (const [orgId, w] of [['', was.root], ['acme', was.acme]] as const) {
      const now = await s.reads.readUsage({ orgId, strict: false });
      expect({ tokens: now.tokens, costUsd: Number(now.costUsd) }, orgId).toEqual({ tokens: w.tokens, costUsd: w.costUsd });
    }
  });

  it('THE ORGANIZATIONS (IN8, adopted_root): registered ids as today, label and times, purged and re-registered ones', async () => {
    const path = await world();
    const was = await today(path, (j) => registeredOrganizations018(j));
    expect(was).toEqual(['acme', 'back']);
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    const now = (await s.owners.listOrganizations()).filter((o: any) => o.registeredAt !== undefined).map((o: any) => o.id ?? o.orgId).sort();
    expect(now).toEqual([...was].sort());
    expect(rows(path, `SELECT org_id, status, label, registered_at, purged_at, adopted_root FROM gnl_organizations ORDER BY org_id`)).toEqual([
      { org_id: 'acme', status: 'active', label: 'Acme', registered_at: 1_700_000_000_000, purged_at: null, adopted_root: 0 },
      { org_id: 'back', status: 'active', label: null, registered_at: 1_700_000_300_000, purged_at: 1_700_000_200_000, adopted_root: 0 },
      { org_id: 'gone', status: 'purged', label: null, registered_at: null, purged_at: 1_700_000_100_000, adopted_root: 0 },
    ]);
    expect(detail(report, 'legacy-organizations')).toMatchObject({ carried: 3, purgedThenRegistered: ['back'] });
  });

  it('THE BUDGET (U-7, §9g.4 (1)): readBudget reads 0.18\'s limits rounded down at the column, counted; the default as stored', async () => {
    const path = await world();
    const was = await today(path, async (j) => ({ acme: await readBudget018(j, 'acme'), back: await readBudget018(j, 'back'), root: await readBudget018(j) }));
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    expect(await s.owners.readBudget({ orgId: 'acme' })).toEqual({ usdLimit: 1.234567891, tokenLimit: 1000 });
    expect(was.acme).toEqual({ usdLimit: 1.2345678919, tokenLimit: 1000.7 });
    expect(await s.owners.readBudget({ orgId: 'back' })).toEqual(was.back);
    expect(await s.owners.readBudget({ orgId: '' })).toEqual(was.root);
    expect(detail(report, 'legacy-budget')).toMatchObject({ carried: 2, rounded: ['acme.usdLimit', 'acme.tokenLimit'], unreadable: [], defaultCarried: true });
  });

  it('THE STAFF DIRECTORY (§7c Upgrade, §9g.4 (7)): listUsers and authenticate as today, roles in order, a revoked user\'s token not carried, seats and licence', async () => {
    const path = await world();
    const was = await today(path, async (j) => {
      const u = createJournalUserStore(j);
      const auth = { ann: await u.authenticate(tokens.ann!, 1), bob: await u.authenticate(tokens.bob!, 1), cy: await u.authenticate(tokens.cy!, 1) };
      return { list: await u.list(), ...auth };
    });
    const report = await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    const staff = staffOps(engineOf(s) as never);
    expect(await staff.listUsers()).toEqual(was.list);
    expect(was.list.find((u) => u.email === 'Ann@X.io')!.roles).toEqual(['viewer', 'admin']);
    for (const who of ['ann', 'bob', 'cy'] as const) expect(await staff.authenticate(tokens[who]!, 1), who).toEqual((was as any)[who]);
    expect(rows(path, `SELECT slot FROM gnl_staff_seats ORDER BY slot`)).toHaveLength(2);
    expect(rows(path, `SELECT name, seats FROM gnl_licence`)).toEqual([{ name: 'seats', seats: 3 }]);
    expect(detail(report, 'legacy-staff')).toMatchObject({ users: 3, tokens: 2, seats: 2, licence: 3, auditLines: 2, auditNotCarried: [] });
    // Today's revoke leaves the revoked user's token key in place; it is not carried (F16), and listed.
    expect(detail(report, 'legacy-staff').tokensNotCarried).toEqual([legacyTokenHex(tokens.cy!)]);
  });

  it('THE AUDIT TRAIL (P8-16): each line byte for byte, its v2 MAC verifies, readAudit reads today\'s lines', async () => {
    const path = await world();
    const was = await today(path, (j) => readJournalAudit(j, undefined, { secret: SECRET }));
    await upgradeFrom018({ store: sqliteOptions(path) });
    const s = await openNew(path);
    const staff = staffOps(engineOf(s) as never);
    const keys = { current: { id: 'k1', secret: SECRET } };
    expect(await staff.verifyAudit(keys)).toMatchObject({ tampered: [] });
    const strip = (x: any) => { const { integrity: _i, ...rest } = x; return rest; };
    expect((await staff.readAudit(undefined, { keys })).map(strip)).toEqual(was.map(strip));
  });

  it('two accounts with one e-mail key stop legacy-staff, naming both', async () => {
    const path = await world();
    const db = new DatabaseSync(path);
    try { db.prepare(`INSERT INTO gnl_run_journal (key, value, created_at) VALUES ('__eeuser__:legacy', '{"json":{"id":"legacy","email":"ANN@x.io","roles":[],"tokenHash":"x","createdAt":1}}', 1)`).run(); } finally { db.close(); }
    await expect(upgradeFrom018({ store: sqliteOptions(path) })).rejects.toThrow(/one e-mail key 'ann@x\.io'/);
  });

  it('a kill at every statement of the four steps resumes to the same rows', async () => {
    const TABLES = ['daily_stats', 'daily_scores', 'org_usage', 'runs', 'organizations', 'org_settings', 'store_facts', 'staff_users', 'staff_tokens', 'staff_user_roles', 'staff_user_permissions', 'staff_seats', 'licence', 'staff_audit'];
    const strip = (c: Record<string, string>) => Object.fromEntries(Object.entries(c).map(([t, v]) => [t, v.replace(/\\"(updated_at|scores_counted_at|last_activity_at|admitted_at|created_at|value)\\":(?:\\"[^\\]*\\"|\d+|null)/g, '')]));
    const source = await world();
    const clean = cloneFile(source);
    const f0 = faultSeams();
    await upgradeFrom018({ store: sqliteOptions(clean, { seams: { faults: f0.seams } }) });
    const want = strip(checksumOf(clean, TABLES));
    for (const step of ['legacy-metrics', 'legacy-organizations', 'legacy-budget', 'legacy-staff']) {
      const n = f0.statements.filter((x) => x.operation === `upgrade.${step}`).length;
      expect(n, step).toBeGreaterThan(0);
      for (let k = 1; k <= n; k++) {
        const path = cloneFile(source);
        const f = faultSeams([{ operation: `upgrade.${step}`, statement: k, mode: { kind: 'throw' } }]);
        await expect(upgradeFrom018({ store: sqliteOptions(path, { seams: { faults: f.seams } }) })).rejects.toThrow();
        await upgradeFrom018({ store: sqliteOptions(path) });
        expect(strip(checksumOf(path, TABLES)), `${step}: kill at ${k}`).toEqual(want);
      }
    }
  }, 900_000);

  it('THE SHORT KEY (TC12): refused before anything is written, the dry run reports it with the command; the dry run writes nothing', async () => {
    const path = copyFixture('0.18.0/r3-cost.db');
    const before = rows(path, `SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`);
    await expect(upgradeFrom018({ store: sqliteOptions(path, { hmacKey: 'short' }) })).rejects.toThrow(StoreKeyTooShortError);
    const dry = await upgradeFrom018({ store: sqliteOptions(path, { hmacKey: 'short' }), dryRun: true });
    expect(dry).toMatchObject({ from: '0.18', dryRun: true, hmacKey: { configured: true, source: 'hmacKey', bytes: 5, short: true }, dropByDefault: true });
    expect(dry.hmacKey.generate).toMatch(/randomBytes\(32\)/);
    expect(dry.steps.every((x) => x.state === 'pending')).toBe(true);
    expect(dry.legacyRows.run_journal).toBeGreaterThan(0);
    expect(rows(path, `SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)).toEqual(before);
    // After the upgrade `legacy-drop` ran by default: nothing is pending, and the renamed tables are gone.
    await upgradeFrom018({ store: sqliteOptions(path) });
    const after = await upgradeFrom018({ store: sqliteOptions(path), dryRun: true });
    expect(after.steps.filter((x) => x.state === 'pending').map((x) => x.step)).toEqual([]);
    expect(after.legacyRows.counters).toBeUndefined();
  });
});
