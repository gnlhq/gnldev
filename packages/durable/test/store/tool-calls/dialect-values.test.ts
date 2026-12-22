// The dialect-level value forms the tool-calls domain's statements rely on, checked without a server: what each
// dialect reads a JSON column as, and how a boolean parameter is typed where a server must be told (Postgres types
// a bare parameter in a CASE branch as text).
import { describe, expect, it } from 'vitest';
import { postgresDialect } from '../../../src/store/sql-dialect/postgres.js';
import { mariadbDialect, mysqlDialect } from '../../../src/store/sql-dialect/mysql.js';
import { sqliteDialect } from '../../../src/store/sql-dialect/sqlite.js';
import { positional } from '../../../src/store/sql-dialect/dialect.js';
import { jsonText } from '../../../src/store/tool-calls/rules.js';

describe('dialect value forms', () => {
  it('reads a JSON column as its JSON text on every dialect (MariaDB and MySQL through a CAST)', () => {
    expect(postgresDialect.jsonRead('result')).toBe('"result"::text AS "result"');
    expect(mysqlDialect.jsonRead('result')).toBe('CAST(`result` AS CHAR) AS `result`');
    expect(mariadbDialect.jsonRead('result')).toBe('CAST(`result` AS CHAR) AS `result`');
    expect(sqliteDialect.jsonRead('result')).toBe('"result"');
  });

  it('types a boolean parameter on Postgres only', () => {
    expect(postgresDialect.boolParam('$3')).toBe('$3::boolean');
    for (const d of [mysqlDialect, mariadbDialect, sqliteDialect]) expect(d.boolParam('$3')).toBe('$3');
    expect(postgresDialect.bindBool(true)).toBe(true);
    expect(mysqlDialect.bindBool(true)).toBe(1);
    expect(mariadbDialect.bindBool(false)).toBe(0);
    expect(sqliteDialect.bindBool(true)).toBe(1n);
  });

  it('keeps each CASE parameter bound in order through the MySQL positional rewrite', () => {
    const sql = `CASE WHEN x THEN ${mariadbDialect.boolParam('$1')} ELSE ${mariadbDialect.boolParam('$2')} END`;
    expect(positional(sql, [1, 0])).toEqual(['CASE WHEN x THEN ? ELSE ? END', [1, 0]]);
  });

  it('writes a JSON string, number, object, array and null as JSON text (quotes kept), absent as SQL NULL', () => {
    expect(jsonText('boom')).toBe('"boom"');
    expect(jsonText(12)).toBe('12');
    expect(jsonText({ b: 1, a: [1, 'x'] })).toBe('{"a":[1,"x"],"b":1}');
    expect(jsonText(null)).toBe('null');
    expect(jsonText(undefined)).toBeNull();
  });
});
