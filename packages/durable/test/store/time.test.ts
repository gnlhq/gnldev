// THE TIME TYPE, STORE_NOW() and THE EXACT TIME (A1): a time written by the store's own clock is read back as
// the store's exact value and, bound back unchanged in a WHERE, matches its row; the clock never goes back;
// the worker's Date is never the bind (on Postgres and MySQL it drops the microseconds the store keeps).
import { describe, expect, it } from 'vitest';
import { LEGS, legIt } from './harness.js';
import { engineOf } from '../../src/store/port.js';
import { exactTime, exactRaw, displayMillis } from '../../src/store/time.js';
import { postgresDialect } from '../../src/store/sql-dialect/postgres.js';
import { mysqlDialect } from '../../src/store/sql-dialect/mysql.js';
import { sqliteDialect } from '../../src/store/sql-dialect/sqlite.js';
import { mongoTime } from '../../src/store/mongo-engine.js';

describe('the time type, as values', () => {
  it('each dialect names its own type\'s clock and exact forms', () => {
    expect(postgresDialect.storeNow).toBe('clock_timestamp()');
    expect(mysqlDialect.storeNow).toBe('UTC_TIMESTAMP(6)');
    expect(sqliteDialect.storeNow).toBe(`CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)`);
    // Postgres reads the time in UTC whatever the session's TimeZone is, so the same row reads the same on any pool.
    expect(postgresDialect.exactTimeRead('t')).toBe(`to_char((t) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US"+00"')`);
    expect(mysqlDialect.exactTimeRead('t')).toBe(`DATE_FORMAT(t, '%Y-%m-%d %H:%i:%s.%f')`);
    expect(mysqlDialect.exactTimeBind('$1')).toBe('CAST($1 AS DATETIME(6))');
  });
  it('a time is bound only on the store family that read it, and never read from a Date on a SQL store', () => {
    const t = exactTime('sqlite', 1_700_000_000_123n);
    expect(exactRaw(t, 'sqlite')).toBe(1_700_000_000_123n);
    expect(() => postgresDialect.bindTime(t)).toThrow(/sqlite time/);
    expect(() => postgresDialect.readTime(new Date())).toThrow(/never as a Date/);
    expect(() => mysqlDialect.readTime('2026-11-28 10:00:00')).toThrow(/exactTimeRead/);
    expect(displayMillis(exactTime('postgres', '2026-11-28 10:00:00.123456+00'))).toBe(Date.UTC(2026, 10, 28, 10, 0, 0, 123));
    expect(displayMillis(exactTime('mysql', '2026-11-28 10:00:00.123456'))).toBe(Date.UTC(2026, 10, 28, 10, 0, 0, 123));
  });
});

for (const leg of LEGS) {
  describe(`STORE_NOW and the exact time on ${leg.name}`, () => {
    legIt(leg, 'write STORE_NOW(), read it exactly, bind it back in a WHERE: exactly that row', async () => {
      const s = await (await leg.fresh()).open();
      await s.schema.insertFactFirstWins('clock:a', { value: 'a' });
      await new Promise((r) => setTimeout(r, 5));
      await s.schema.insertFactFirstWins('clock:b', { value: 'b' });
      const a = (await s.schema.readFact('clock:a'))!.updatedAt;
      const b = (await s.schema.readFact('clock:b'))!.updatedAt;
      const e = engineOf(s);
      if (e.family === 'sql') {
        const d = e.dialect;
        const t = d.table('store_facts');
        const match = await e.query(`SELECT fact_key FROM ${t} WHERE fact_key LIKE 'clock:%' AND updated_at = ${d.exactTimeBind('$1')}`, [d.bindTime(a)]);
        expect(match.rows.map((r) => d.readText(r.fact_key))).toEqual(['clock:a']);
        // The clock never goes back: compared by the store, in its own type.
        const order = await e.query(`SELECT CASE WHEN ${d.exactTimeBind('$1')} >= ${d.exactTimeBind('$2')} THEN 1 ELSE 0 END AS later`, [d.bindTime(b), d.bindTime(a)]);
        expect(d.readInt(order.rows[0]!.later)).toBe(1);
        // A horizon in the store's own type: STORE_NOW() + 1000 ms is after STORE_NOW().
        const ahead = await e.query(`SELECT CASE WHEN ${d.plusMs(d.storeNow, '$1')} > ${d.storeNow} THEN 1 ELSE 0 END AS ahead`, [d.bindInt(1000)]);
        expect(d.readInt(ahead.rows[0]!.ahead)).toBe(1);
        if (d.family === 'sqlite') {
          expect(typeof a.raw).toBe('bigint');
        } else {
          // Through a JavaScript Date the microseconds are lost: the bind misses the row it came from.
          const micros = (a.raw as string).replace(/\+00$/, '').split('.')[1] ?? '';
          if (micros.length === 6 && micros.slice(3) !== '000') {
            const viaDate = new Date(displayMillis(a));
            const miss = await e.query(`SELECT fact_key FROM ${t} WHERE fact_key = 'clock:a' AND updated_at = $1`, [d.family === 'mysql' ? viaDate.toISOString().replace('T', ' ').replace('Z', '') : viaDate]);
            expect(miss.rowCount).toBe(0);
          }
        }
      } else {
        const match = await e.coll('store_facts').find({ fact_key: { $in: ['clock:a', 'clock:b'] }, updated_at: mongoTime(a) }).toArray();
        expect(match.map((d: { fact_key: string }) => d.fact_key)).toEqual(['clock:a']);
        expect((b.raw as Date).getTime()).toBeGreaterThanOrEqual((a.raw as Date).getTime());
      }
      await s.close();
    });

    legIt(leg, 'the stored time is the store\'s clock, not the worker\'s (within a minute of it, in UTC)', async () => {
      const s = await (await leg.fresh()).open();
      await s.schema.insertFactFirstWins('clock:c', { value: 'c' });
      const t = (await s.schema.readFact('clock:c'))!.updatedAt;
      expect(Math.abs(displayMillis(t) - Date.now())).toBeLessThan(60_000);
      await s.close();
    });
  });
}
