#!/usr/bin/env node
// A column whose name is a reserved word on a supported SQL server must be named through the dialect
// (`d.id('vector')`), never bare. MariaDB 11.7 made `vector` reserved (its VECTOR type); the store named
// the suggestions' `vector` column bare in one SELECT list, and every suggestion read failed on MariaDB
// 11.8 with a syntax error while 11.4, MySQL, Postgres and SQLite stayed green. A new reserved word in a
// server release, or a new column that happens to be one, would do the same again with nothing to say so.
//
// The check, from the source:
//   1. The columns are every column the checked-in schema files declare (store/ddl/*.sql, generated).
//   2. The reserved words are the union of MySQL 8.4's reserved words, MariaDB's (through 11.8, with
//      VECTOR), and Postgres 16's reserved ones (the lists below, copied from each server's manual).
//      SQLite accepts nearly every keyword as a column name, and its whole suite runs on every change.
//   3. Every SQL text in packages/durable/src, the schema's one owner (a string or template literal holding SELECT, INSERT INTO,
//      UPDATE, DELETE FROM, WHERE, ORDER BY, ...; or a single bare name inside an array, which is how
//      the stores write SELECT column lists) is searched for such a column named bare. A name written
//      through `d.id(...)` is an expression, not text, so it is never seen.
// Mongo files are not SQL and are skipped. A hit names the file and line; quote it with `d.id(...)`.
import ts from 'typescript';
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';

const root = resolve(process.argv[2] ?? '.');

// MySQL 8.4, https://dev.mysql.com/doc/refman/8.4/en/keywords.html, the words marked (R).
const MYSQL = `accessible add all alter analyze and as asc asensitive before between bigint binary blob both by call cascade case
change char character check collate column condition constraint continue convert create cross cume_dist current_date current_time
current_timestamp current_user cursor database databases day_hour day_microsecond day_minute day_second dec decimal declare default
delayed delete dense_rank desc describe deterministic distinct distinctrow div double drop dual each else elseif empty enclosed
escaped except exists exit explain false fetch first_value float float4 float8 for force foreign from fulltext function generated
get grant group grouping groups having high_priority hour_microsecond hour_minute hour_second if ignore in index infile inner inout
insensitive insert int int1 int2 int3 int4 int8 integer intersect interval into io_after_gtids io_before_gtids is iterate join
json_table key keys kill lag last_value lateral lead leading leave left like limit linear lines load localtime localtimestamp lock
long longblob longtext loop low_priority match maxvalue mediumblob mediumint mediumtext middleint minute_microsecond minute_second
mod modifies natural not no_write_to_binlog nth_value ntile null numeric of on optimize optimizer_costs option optionally or order
out outer outfile over partition percent_rank precision primary procedure purge qualify range rank read reads read_write real
recursive references regexp release rename repeat replace require resignal restrict return revoke right rlike row row_number rows
schema schemas second_microsecond select sensitive separator set show signal spatial specific sql sqlexception sqlstate sqlwarning
sql_big_result sql_calc_found_rows sql_small_result ssl starting stored straight_join system table tablesample terminated then
tinyblob tinyint tinytext to trailing trigger true undo union unique unlock unsigned update usage use using utc_date utc_time
utc_timestamp values varbinary varchar varcharacter varying virtual when where while window with write xor year_month zerofill`;
// MariaDB, https://mariadb.com/kb/en/reserved-words/, the main table (every version qualifier kept: a word
// reserved in any 11.x or later release counts, `vector` from 11.7).
const MARIADB = `accessible add all alter analyze and as asc asensitive before between bigint binary blob both by call cascade case
change char character check collate column condition constraint continue conversion convert create cross current_date current_path
current_role current_time current_timestamp current_user cursor databases day_hour day_microsecond day_minute day_second dec decimal
declare default delayed delete delete_domain_id deny desc describe deterministic distinct distinctrow div do_domain_ids double drop
dual each else elseif enclosed escaped except exists exit explain false fetch float float4 float8 for force foreign from fulltext
grant group having high_priority hour_microsecond hour_minute hour_second if ignore ignore_domain_ids in index infile inner inout
insensitive insert int int1 int2 int3 int4 int8 integer intersect interval into is iterate join key keys kill leading leave left
like limit linear lines load localtime localtimestamp lock long longblob longtext loop low_priority master_demote_to_replica
master_demote_to_slave master_ssl_verify_server_cert match maxvalue mediumblob mediumint mediumtext middleint minute_microsecond
minute_second mod modifies natural not no_write_to_binlog null numeric offset on optimize optionally or order out outer outfile over
page_checksum parse_vcol_expr partition portion precision primary procedure purge range read reads read_write real recursive
ref_system_id references regexp release rename repeat replace require resignal restrict return returning revoke right rlike
row_number rows schemas second_microsecond select sensitive separator set show signal smallint spatial specific sql sql_after_gtids
sql_before_gtids sqlexception sqlstate sqlwarning sql_big_result sql_calc_found_rows sql_small_result ssl starting stats_auto_recalc
stats_persistent stats_sample_pages straight_join table terminated then tinyblob tinyint tinytext to to_date trailing trigger true
undo union unique unlock unsigned update usage use using utc_date utc_time utc_timestamp values varbinary varchar varcharacter
varying vector when where while with write xor year_month zerofill`;
// Postgres 16, https://www.postgresql.org/docs/16/sql-keywords-appendix.html, "reserved" and
// "reserved (can be function or type)".
const POSTGRES = `all analyse analyze and any asc asymmetric both case cast check collate column constraint current_catalog
current_date current_role current_time current_timestamp current_user default deferrable desc distinct do else end false foreign
in initially lateral leading localtime localtimestamp not null only or placing primary references select session_user some
symmetric system_user table then trailing true unique user using variadic when authorization binary collation concurrently cross
current_schema freeze full ilike inner is join left like natural outer right similar tablesample verbose`;
const RESERVED = new Set([MYSQL, MARIADB, POSTGRES].flatMap((s) => s.split(/\s+/).filter(Boolean)));

// 1. The schema's columns.
const ddl = join(root, 'packages/durable/src/store/ddl');
const columns = new Set();
for (const f of ['postgres.sql', 'mysql.sql', 'mariadb.sql', 'sqlite.sql']) {
  for (const m of readFileSync(join(ddl, f), 'utf8').matchAll(/^\s+[`"]([a-z_0-9]+)[`"] /gm)) columns.add(m[1]);
}
const hits = [...columns].filter((c) => RESERVED.has(c)).sort();
if (columns.size === 0) { console.error('check-sql-reserved: no column was read from the schema files; the check reads nothing.'); process.exit(1); }

// 2. The SQL texts.
const files = [];
const walk = (d) => {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) { if (!['node_modules', 'dist', 'test'].includes(n)) walk(p); }
    else if (/\.tsx?$/.test(n) && !n.endsWith('.d.ts') && !/mongo/i.test(n)) files.push(p);
  }
};
// The schema is @gnldev/durable's, and only its sources name these tables (other packages that speak SQL,
// such as the pgvector store, own their own tables).
const src = join(root, 'packages/durable/src');
if (existsSync(src)) walk(src);

const SQL = /\b(SELECT|INSERT INTO|UPDATE|DELETE FROM|WHERE|ORDER BY|GROUP BY|VALUES|ON CONFLICT|ON DUPLICATE KEY|SET|CREATE (UNIQUE )?INDEX|ALTER TABLE)\b/;
const bare = hits.length ? new RegExp(`(?<![\\w"\`'.$])(${hits.join('|')})(?![\\w"\`'])`, 'g') : null;
const found = [];
for (const file of files) {
  const text = readFileSync(file, 'utf8');
  if (!bare) break;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const report = (node, s) => {
    for (const m of s.matchAll(bare)) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      found.push(`${relative(root, file)}:${line + 1}: the column \`${m[1]}\` is a reserved word; name it through the dialect (d.id('${m[1]}'))`);
    }
  };
  const visit = (node) => {
    if (ts.isTemplateExpression(node)) {
      const parts = [node.head.text, ...node.templateSpans.map((s) => s.literal.text)];
      if (SQL.test(parts.join(' ? '))) for (const p of parts) report(node, p);
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const inArray = ts.isArrayLiteralExpression(node.parent);
      if (SQL.test(node.text) || (inArray && /^[a-z_][a-z0-9_]*$/.test(node.text))) report(node, node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

if (found.length) {
  console.error(found.join('\n'));
  console.error(`check-sql-reserved: ${found.length} bare reserved column name(s). Reserved columns of the schema: ${hits.join(', ')}.`);
  process.exit(1);
}
console.log(`check-sql-reserved: ${files.length} files, ${columns.size} columns; the reserved ones (${hits.join(', ') || 'none'}) are never named bare in SQL.`);
