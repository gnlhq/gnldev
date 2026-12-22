// C6 (I:23): a run's model choice — the fallback chain's first successful candidate — is the store's
// `run_details.model_config` (design §8 "record the model choice", PL34; 0.18's journal record `<runId>:cfg:model`).
// Direct tests of the moved function (`withModelFallback`: its read before a call and its first-wins record after the
// first success) and of the store operations under it, on every store: the SQLite legs always; Postgres, MySQL,
// MariaDB and MongoDB when GNL_PG_URL, GNL_MYSQL_URL, GNL_MARIADB_URL, GNL_MONGO_URL name a server (skipped visibly
// otherwise). Each test name carries the engine's name (the MongoDB leg runs `-t mongodb`).
import { afterEach, describe, expect } from 'vitest';
import { stepCountIs } from 'ai';
import { LEGS, legIt, type Leg } from './store/harness.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { toJournal } from '../src/storage.js';
import type { Storage } from '../src/contract/storage.js';
import type { Journal } from '../src/journal.js';
import { withOrg } from '../src/organization.js';
import { personView } from '../src/store/views.js';
import { scopeOf } from '../src/store-scope.js';
import { withModelFallback } from '../src/model-router.js';
import { runDurable } from '../src/run.js';
import { createMockModel, finalTextResult } from './mock.js';

const toClose: Storage[] = [];
afterEach(async () => {
  for (const s of toClose.splice(0)) await s.close?.().catch(() => undefined);
});

async function bundled(leg: Leg): Promise<Journal> {
  const o = (await leg.fresh()).options;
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

const SPECS = ['#0', '#1'];
async function choiceOf(journal: object, runId: string, candidates = SPECS): Promise<string | undefined> {
  const s = await scopeOf(journal, 'test');
  return s.store.admission.readModelChoice({ ...s.at, runId, candidates });
}

/** A candidate that fails every call (counted), and one that answers (counted). */
function down(calls: { n: number }) {
  return createMockModel(async () => { calls.n++; throw new Error('provider down'); });
}
function up(calls: { n: number }, text: string) {
  return createMockModel(async () => { calls.n++; return finalTextResult(text); });
}

/** One locked-free run of `runId` through a fallback chain over `journal` (its admission writes `run_details`). */
async function runWith(journal: Journal, runId: string, models: unknown[]) {
  const model = withModelFallback(models.map((m, i) => ({ spec: `#${i}`, model: m })), journal, runId);
  return runDurable({ runId, journal, model, prompt: 'hi', stopWhen: stepCountIs(2) } as any);
}

const T = 120_000;

describe('C6: the model choice is the store\'s', () => {
  for (const leg of LEGS) {
    legIt(leg, 'the first successful candidate is recorded; a later wrapper of the run tries only it', async () => {
      const j = await bundled(leg);
      const a = { n: 0 };
      const b = { n: 0 };
      const r = await runWith(j, 'fb-1', [down(a), up(b, 'from backup')]);
      expect(r.text).toBe('from backup');
      expect(a.n).toBeGreaterThan(0);
      expect(await choiceOf(j, 'fb-1')).toBe('#1');
      // A new wrapper (another process, a resume) reads the choice before its call: the primary is never asked.
      const a2 = { n: 0 };
      const b2 = { n: 0 };
      const again = withModelFallback([{ spec: '#0', model: up(a2, 'primary') }, { spec: '#1', model: up(b2, 'backup') }], j, 'fb-1');
      const out = await again.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] });
      expect(out.content[0].text).toBe('backup');
      expect([a2.n, b2.n]).toEqual([0, 1]);
      // First wins: a later record of another candidate does not replace it.
      const s = await scopeOf(j, 'test');
      expect(await s.store.admission.recordModelChoice({ ...s.at, runId: 'fb-1', spec: '#0', candidates: SPECS })).toBe('kept');
      expect(await choiceOf(j, 'fb-1')).toBe('#1');
    }, false, T);

    legIt(leg, 'nothing is recorded when every candidate fails, for one candidate, or without the run\'s details row', async () => {
      const j = await bundled(leg);
      const a = { n: 0 };
      const b = { n: 0 };
      await expect(runWith(j, 'fb-2', [down(a), down(b)])).rejects.toThrow('provider down');
      expect(await choiceOf(j, 'fb-2')).toBeUndefined();
      // One candidate: the raw model, nothing read or written (today's short cut).
      const only = up({ n: 0 }, 'only');
      expect(withModelFallback([{ spec: 'm/1', model: only }], j, 'fb-3')).toBe(only);
      const s = await scopeOf(j, 'test');
      expect(await s.store.admission.recordModelChoice({ ...s.at, runId: 'fb-1x', spec: 'm/1', candidates: ['m/1'] })).toBe('kept');
      // A run with no `run_details` row (never admitted): 0 rows, no error, nothing to read.
      expect(await s.store.admission.recordModelChoice({ ...s.at, runId: 'never-admitted', spec: '#1', candidates: SPECS })).toBe('kept');
      expect(await choiceOf(j, 'never-admitted')).toBeUndefined();
      const c = { n: 0 };
      const chain = withModelFallback([{ spec: '#0', model: down(c) }, { spec: '#1', model: up({ n: 0 }, 'ok') }], j, 'never-admitted');
      await chain.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] });
      expect(await choiceOf(j, 'never-admitted')).toBeUndefined();
    }, false, T);

    legIt(leg, 'a stored choice that names no candidate is ignored; a person\'s view reads none; two wrappers racing keep one', async () => {
      const j = await bundled(leg);
      await runWith(j, 'fb-4', [down({ n: 0 }), up({ n: 0 }, 'b')]);
      expect(await choiceOf(j, 'fb-4')).toBe('#1');
      // Another chain for the same run whose labels do not include '#1': the stored value is ignored, all are tried.
      expect(await choiceOf(j, 'fb-4', ['x/1', 'x/2'])).toBeUndefined();
      const x1 = { n: 0 };
      const other = withModelFallback([{ spec: 'x/1', model: up(x1, 'x1') }, { spec: 'x/2', model: up({ n: 0 }, 'x2') }], j, 'fb-4');
      const o = await other.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] });
      expect(o.content[0].text).toBe('x1');
      expect(await choiceOf(j, 'fb-4')).toBe('#1'); // and its own success did not replace the first
      // A person's view answers nothing (the choice is not a person's to read).
      expect(await choiceOf(personView(j, 'ayse'), 'fb-4')).toBeUndefined();
      // Two wrappers of one admitted run, each with a different first success, at once: one value is kept.
      await runWith(j, 'fb-5', [up({ n: 0 }, 'warm')]); // admitted (one candidate writes nothing)
      expect(await choiceOf(j, 'fb-5')).toBeUndefined();
      const s = await scopeOf(j, 'test');
      const results = await Promise.all(['#0', '#1', '#0', '#1'].map((spec) => s.store.admission.recordModelChoice({ ...s.at, runId: 'fb-5', spec, candidates: SPECS })));
      expect(results.filter((x) => x === 'written')).toHaveLength(1);
      expect(SPECS).toContain(await choiceOf(j, 'fb-5'));
    }, false, T);

    legIt(leg, 'an organization\'s run keeps its own choice', async () => {
      const j = await bundled(leg);
      const acme = withOrg(j, 'acme');
      const globex = withOrg(j, 'globex');
      await runWith(acme, 'same', [down({ n: 0 }), up({ n: 0 }, 'b')]);
      await runWith(globex, 'same', [up({ n: 0 }, 'a'), up({ n: 0 }, 'b')]);
      expect(await choiceOf(acme, 'same')).toBe('#1');
      expect(await choiceOf(globex, 'same')).toBe('#0');
      expect(await choiceOf(j, 'same')).toBeUndefined();
    }, false, T);
  }
});
