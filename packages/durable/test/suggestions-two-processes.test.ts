// Two processes, one database (B5-S4): two store handles over the SAME database each run the suggestion layer.
//  - the learning pass of one run is AT-MOST-ONCE across both: one model call, one memo, and both read the same
//    suggestions (the claim lands in the store before the model call; the loser reads the memo);
//  - a decision racing another decision and a late evidence: the first decision stands, for both handles, and the
//    lesson exists exactly when it was an approval.
// Every store that can hold a database two handles open (SQLite file; Postgres, MySQL, MariaDB, MongoDB when their
// URLs are set, skipped visibly otherwise).
import { afterEach, describe, expect } from 'vitest';
import { LEGS, legIt, type Leg } from './store/harness.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { toJournal } from '../src/storage.js';
import type { Storage } from '../src/contract/storage.js';
import { createSuggestions } from '../src/suggestions.js';
import { personalLessonKey } from '../src/store/system/rules.js';
import { createMockModel, finalTextResult } from './mock.js';
import { bornRun, seedPersonal, sysOf } from './store-suggestion-rows.js';

const toClose: Storage[] = [];
afterEach(async () => {
  for (const s of toClose.splice(0)) await s.close?.().catch(() => undefined);
});

/** Two storage handles over one database of the leg: two processes' view of one store. */
async function twoHandles(leg: Leg): Promise<[Storage, Storage]> {
  const o = (await leg.fresh()).options;
  const open = (): Storage => {
    switch (o.kind) {
      case 'sqlite': return new SqliteStorage(o.path);
      case 'postgres': return new PostgresStorage({ connectionString: o.connectionString });
      case 'mysql':
      case 'mariadb': return new MysqlStorage({ connectionString: o.connectionString });
      case 'mongodb': return new MongoStorage({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) });
    }
  };
  const a = open();
  await a.init?.();
  const b = open();
  await b.init?.();
  toClose.push(a, b);
  return [a, b];
}

const LESSON = { found: true, rule: 'Confirm the target environment before deploys.', mechanism: 'Ambiguity causes mistakes.' };
const T = 120_000;

describe('two processes, one database: the suggestion layer', () => {
  for (const leg of LEGS.filter((l) => !l.memory)) {
    legIt(leg, 'one run learned from by both processes at once: one model call, one memo, the same suggestions on both', async () => {
      const [sa, sb] = await twoHandles(leg);
      const ja = toJournal(sa.runs);
      const jb = toJournal(sb.runs);
      await bornRun(ja, 'r1', 'ayse');
      const counter = { n: 0 };
      // The model is slow, so the second process arrives while the first is still generating.
      const model = createMockModel(async () => {
        counter.n += 1;
        await new Promise((r) => setTimeout(r, 150));
        return finalTextResult(JSON.stringify(LESSON));
      });
      const cfg = { generate: true, apply: false, model } as const;
      const a = createSuggestions(ja, cfg);
      const b = createSuggestions(jb, cfg);
      const input = { runId: 'r1', resourceId: 'ayse', threadId: 't1', prompt: 'deploy', output: 'done' };
      const [ra, rb] = await Promise.all([a.generateFor(input), b.generateFor(input)]);
      expect(counter.n).toBe(1);
      // One of them answered the suggestion it made; the other read the claim and learned nothing of its own.
      expect([ra, rb].filter((x) => x !== null)).toHaveLength(1);
      const la = await a.list();
      const lb = await b.list();
      expect(la).toHaveLength(1);
      expect(lb.map((s) => s.id)).toEqual(la.map((s) => s.id));
      expect(la[0]!.evidence).toHaveLength(1);
      const { sys, at } = await sysOf(ja);
      expect(await sys.readMemo({ ...at, runId: 'r1' })).toEqual({ state: 'found', suggId: la[0]!.id, merged: false });
      // Asked again, by either, the memo answers and the model is not called.
      await a.generateFor(input);
      await b.generateFor(input);
      expect(counter.n).toBe(1);
      expect(await b.list()).toHaveLength(1);
    }, undefined, T);

    legIt(leg, 'a decision racing a decision and a late evidence: the first decision stands on both handles', async () => {
      const [sa, sb] = await twoHandles(leg);
      const ja = toJournal(sa.runs);
      const jb = toJournal(sb.runs);
      const a = createSuggestions(ja, { generate: false, apply: false });
      const b = createSuggestions(jb, { generate: false, apply: false });
      const sysB = await sysOf(jb);
      for (let round = 0; round < 6; round++) {
        const id = `sg-${round}`;
        await seedPersonal(ja, id, 'ayse', 'pending', { rule: `rule ${round}` });
        await bornRun(ja, `late-${round}`, 'ayse');
        const [x, y, ev] = await Promise.all([
          a.decide(id, { approve: true, by: 'op-a' }),
          b.decide(id, { approve: false, by: 'op-b' }),
          sysB.sys.addEvidence({ ...sysB.at, suggId: id, evidence: { runId: `late-${round}`, subjectId: 'ayse' } }),
        ]);
        expect(x.status, `round ${round}`).toBe(y.status);
        expect([x.alreadyDecided, y.alreadyDecided].filter((d) => !d), `round ${round}: a single winner`).toHaveLength(1);
        expect(ev, `round ${round}: the evidence is not lost`).toBe('added');
        // The verdict both handles read, after a later decision that would flip it.
        const late = await b.decide(id, { approve: x.status !== 'approved' });
        expect(late, `round ${round}`).toEqual({ status: x.status, alreadyDecided: true });
        const ra = (await a.list()).find((s) => s.id === id)!;
        const rb = (await b.list()).find((s) => s.id === id)!;
        expect(ra.status).toBe(x.status);
        expect(rb.status).toBe(x.status);
        expect(ra.evidence).toHaveLength(2);
        const lessons = (await a.lessons('ayse')).map((l) => l.key);
        expect(lessons.includes(personalLessonKey('ayse', id)), `round ${round}: the lesson exists exactly when approved`).toBe(x.status === 'approved');
      }
    }, undefined, T);
  }
});
