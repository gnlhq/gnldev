// RULING O-1 (4 Dec 2026): a run born on this version records its limits with its admission (`run_details` limit
// columns, `limits_source` set). If its frozen input is there and `limits_source` is NULL, its limits were recorded and
// are gone: every entry refuses it with RunLimitsUnreadableError (fail closed, as an unreadable record), before anything
// is written; it never continues on the process's defaults. Only `legacy_absent` (a 0.18 run born before limits were
// recorded) runs on the process's values. The rows that legitimately say nothing are kept working: the lessons freeze's
// `run_details` row before the run's birth (design §4.1, PL57b) and a run born by another path (a birth record with no
// limits) whose first agent entry records them. On every store (each test's name carries the engine's; the MongoDB leg
// runs `-t mongodb`).
import { afterEach, describe, expect } from 'vitest';
import { LEGS, legIt, type Leg } from './store/harness.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { toJournal } from '../src/storage.js';
import type { Storage } from '../src/contract/storage.js';
import type { Journal } from '../src/journal.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { MongoEngine } from '../src/store/mongo-engine.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { LIMIT_COLUMNS } from '../src/store/admission/rules.js';
import { user } from '../src/contract/identity.js';
import { runDurable, resolveProtections } from '../src/run.js';
import { claimRunOwner, runOwnerOf } from '../src/run-identity.js';
import { protectionsOfRecord } from '../src/recorded-protections.js';
import { RunLimitsUnreadableError } from '../src/errors.js';
import { createMockModel, finalTextResult } from './mock.js';

type Opts = { kind: 'sqlite'; path: string } | { kind: 'postgres' | 'mysql' | 'mariadb'; connectionString: string } | { kind: 'mongodb'; connectionString: string; database?: string };
const toClose: Storage[] = [];
afterEach(async () => { for (const s of toClose.splice(0)) await s.close?.().catch(() => undefined); });

async function journalOn(leg: Leg): Promise<Journal> {
  const o = (await leg.fresh()).options as unknown as Opts;
  let s: Storage;
  switch (o.kind) {
    case 'sqlite': s = new SqliteStorage(o.path); break;
    case 'postgres': s = new PostgresStorage({ connectionString: o.connectionString }); break;
    case 'mysql':
    case 'mariadb': s = new MysqlStorage({ connectionString: o.connectionString }); break;
    case 'mongodb': s = new MongoStorage({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) }); break;
  }
  toClose.push(s);
  await s.init?.();
  return toJournal(s);
}

/** Sets the run's limit columns (and `limits_source`, `limits_version`) to `source` with no values: NULL = gone. */
async function setLimitsSource(j: Journal, runId: string, source: 'legacy_absent' | null): Promise<void> {
  const s = await scopeOf(j, 't');
  const e = engineOf(s.store);
  const orgId = s.at.orgId ?? '';
  if (e.family === 'sql') {
    const d = (e as SqlEngine).dialect;
    await (e as SqlEngine).query(`UPDATE ${d.table('run_details')} SET ${LIMIT_COLUMNS.map(([c]) => `${d.id(c)} = ${c === 'limits_source' ? '$3' : 'NULL'}`).join(', ')} WHERE org_id = $1 AND run_id = $2`, [orgId, runId, source]);
  } else {
    await (e as MongoEngine).coll('run_details').updateOne({ org_id: orgId, run_id: runId }, { $set: Object.fromEntries(LIMIT_COLUMNS.map(([c]) => [c, c === 'limits_source' ? source : null])) });
  }
}
const sourceOf = async (j: Journal, runId: string) => { const s = await scopeOf(j, 't'); return (await s.store.admission.readRunLimits({ ...s.at, runId }))?.limitsSource; };
const ok = () => createMockModel(async () => finalTextResult('done'));
const AYSE = user('ayse');
const T = 120_000;

describe('a run whose recorded limits are gone is refused at every entry (ruling O-1)', () => {
  for (const leg of LEGS) {
    legIt(leg, 'born with limits, its limit columns emptied: the resume, the record and the engine\'s read refuse, and nothing is written', async () => {
      const j = await journalOn(leg);
      await runDurable({ journal: j, runId: 'g1', model: ok(), prompt: 'x', caller: AYSE, limits: { maxToolCalls: 2 } } as any);
      expect(await sourceOf(j, 'g1')).toBe('birth');
      await setLimitsSource(j, 'g1', null);
      const err: any = await runDurable({ journal: j, runId: 'g1', model: ok(), prompt: 'x', caller: AYSE } as any).then(() => undefined, (e) => e);
      expect(err).toBeInstanceOf(RunLimitsUnreadableError);
      expect(err.code).toBe('run_limits_unreadable');
      // A host naming limits (an override) is refused too: the run's own record cannot be read.
      expect(await runDurable({ journal: j, runId: 'g1', model: ok(), prompt: 'x', caller: AYSE, limits: { maxToolCalls: 100 } } as any).then(() => undefined, (e) => e)).toBeInstanceOf(RunLimitsUnreadableError);
      expect(await resolveProtections(j, 'g1', {}).then(() => undefined, (e) => e)).toBeInstanceOf(RunLimitsUnreadableError);
      const owner = await runOwnerOf(j as never, 'g1');
      expect(() => protectionsOfRecord('g1', (owner as { record: unknown }).record)).toThrow(RunLimitsUnreadableError);
      // Refused before the admission writes: the limits were not re-born from this process's values.
      expect(await sourceOf(j, 'g1')).toBeUndefined();
    }, undefined, T);

    legIt(leg, 'legacy_absent (a 0.18 run born before limits were recorded) still runs on the process\'s values', async () => {
      const j = await journalOn(leg);
      await runDurable({ journal: j, runId: 'g2', model: ok(), prompt: 'x', caller: AYSE } as any);
      await setLimitsSource(j, 'g2', 'legacy_absent');
      const r: any = await runDurable({ journal: j, runId: 'g2', model: ok(), prompt: 'x', caller: AYSE, limits: { maxToolCalls: 7 } } as any);
      expect(r.text).toBe('done');
      expect((await resolveProtections(j, 'g2', { limits: { maxToolCalls: 7 } })).limits).toEqual({ maxToolCalls: 7 });
      expect(await sourceOf(j, 'g2')).toBe('legacy_absent');
    }, undefined, T);

    legIt(leg, 'the rows that say nothing on purpose keep working: the lessons freeze before the birth, and a run born elsewhere with no limits', async () => {
      const j = await journalOn(leg);
      const s = await scopeOf(j, 't');
      // The lessons freeze writes the run's `run_details` row (limits NULL) before the run is born (design §4.1).
      await s.store.system.freezeLessons({ ...s.at, runId: 'g3', subjectId: 'ayse', choose: async () => ({ ids: [], text: '' }) });
      expect(await sourceOf(j, 'g3')).toBeUndefined();
      expect((await runDurable({ journal: j, runId: 'g3', model: ok(), prompt: 'x', caller: AYSE, limits: { maxToolCalls: 3 } } as any) as any).text).toBe('done');
      expect(await sourceOf(j, 'g3')).toBe('birth');
      expect((await resolveProtections(j, 'g3', {})).limits).toEqual({ maxToolCalls: 3 });
      // A run born by another path with no limits (no frozen input yet): its first agent entry records them.
      await claimRunOwner(j as never, 'g4', AYSE, { prompt: 'x' });
      expect(await sourceOf(j, 'g4')).toBeUndefined();
      expect((await runDurable({ journal: j, runId: 'g4', model: ok(), prompt: 'x', caller: AYSE, limits: { maxToolCalls: 4 } } as any) as any).text).toBe('done');
      expect(await sourceOf(j, 'g4')).toBe('birth');
      expect((await resolveProtections(j, 'g4', {})).limits).toEqual({ maxToolCalls: 4 });
    }, undefined, T);
  }
});
