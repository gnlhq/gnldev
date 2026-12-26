#!/usr/bin/env node
// Which test files need a real server (Postgres, MySQL, MariaDB, MongoDB) — found, not listed.
//
// A file needs one when it, or a local module it imports, reads one of the variables a real server is
// handed through: GNL_PG_URL, GNL_PG_ADMIN_URL, GNL_PGVECTOR_URL, GNL_MYSQL_URL, GNL_MARIADB_URL, GNL_MONGO_URL,
// GNL_MONGO_STANDALONE_URL, GNL_QDRANT_URL, GNL_CHROMA_URL, GNL_WEAVIATE_URL, GNL_ELASTICSEARCH_URL, GNL_OPENSEARCH_URL or GNL_PG_TXPOOL_URL (a transaction-mode pooler). Without the
// server such a file skips itself, so the default run stays green whether or not it was ever run. The CI job and
// scripts/check-real-backends.mjs used to name these files by hand; measured on 12 Oct 2026, 50 of them
// were named nowhere and ran only on a developer's machine — the new queue liveness and SIGTERM tests
// among them. A rule cannot forget a file that a list can.
//
// Two groups, because one kind of file must run alone: a test that terminates backends
// (`pg_terminate_backend`) reaches every other file's open pools when vitest runs them side by side.
//
//   node scripts/real-backend-tests.mjs                      # every file, one per line
//   node scripts/real-backend-tests.mjs --group alone         # only the ones that terminate backends
//   node scripts/real-backend-tests.mjs --run shared [-- ...]  # vitest over a group (args after -- go to vitest)
//   node scripts/real-backend-tests.mjs --run shared --only <file> [--only <file>]  # these files of the group
//
// A --run ends with what it did NOT run: the count of skipped tests, by file, with the server variable
// the file reads and did not get. Such a file skips itself, so vitest's own green says nothing about it.
// With --only, a named file in which no test ran is a failure: it was asked about and gave no answer.
//
// The gates use --run rather than `vitest run $(… --group …)`: an empty substitution would make vitest
// run the WHOLE suite against the server and report it as the real-backend gate.
//
// packages/upgrade-tests is left out: it runs on its own (`pnpm test:legacy`) in its own CI job, which
// already hands it the server.
import { mkdtempSync, readdirSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const SERVER_VARIABLE = /process\.env(?:\.|\[['"])GNL_(PG_URL|PG_ADMIN_URL|PGVECTOR_URL|MYSQL_URL|MARIADB_URL|MONGO_URL|MONGO_STANDALONE_URL|QDRANT_URL|CHROMA_URL|WEAVIATE_URL|ELASTICSEARCH_URL|OPENSEARCH_URL|PG_TXPOOL_URL)\b/;
const TERMINATES_BACKENDS = /\bpg_terminate_backend\b/;
const LOCAL_IMPORT = /(?:from\s+|import\s*\(\s*|import\s+)['"](\.{1,2}\/[^'"]+)['"]/g;
const TEST_FILE = /\.test\.tsx?$/;
const LEFT_OUT = ['packages/upgrade-tests/'];

function walk(dir, out) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (TEST_FILE.test(name)) out.push(p);
  }
  return out;
}

/** The source file a relative specifier names: `./x.js` is written for `./x.ts` under NodeNext. */
function resolveLocal(from, spec) {
  const base = resolve(dirname(from), spec);
  const stem = base.replace(/\.(m?js|tsx?)$/, '');
  for (const c of [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.js`, `${stem}.mjs`, join(base, 'index.ts')]) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return undefined;
}

const reads = new Map();
/** Whether `file`, or a local module it imports (transitively), reads a real server's variable. */
function readsServer(file, seen = new Set()) {
  if (reads.has(file)) return reads.get(file);
  if (seen.has(file)) return false;
  seen.add(file);
  const src = readFileSync(file, 'utf8');
  let hit = SERVER_VARIABLE.test(src);
  if (!hit) {
    for (const m of src.matchAll(LOCAL_IMPORT)) {
      const dep = resolveLocal(file, m[1]);
      if (dep && readsServer(dep, seen)) { hit = true; break; }
    }
  }
  reads.set(file, hit);
  return hit;
}

/** Every test file that needs a real server, as repository-relative paths, sorted; `alone` marks the ones that terminate backends. */
export function realBackendTests() {
  const dirs = [];
  for (const top of ['packages', 'examples']) {
    const d = join(root, top);
    if (!existsSync(d)) continue;
    for (const name of readdirSync(d)) dirs.push(join(d, name, 'test'));
  }
  dirs.push(join(root, 'test'));
  const files = dirs.flatMap((d) => walk(d, []))
    .map((f) => ({ abs: f, path: relative(root, f).split('\\').join('/') }))
    .filter((f) => !LEFT_OUT.some((p) => f.path.startsWith(p)))
    .filter((f) => readsServer(f.abs));
  return files
    .map((f) => ({ path: f.path, alone: TERMINATES_BACKENDS.test(readFileSync(f.abs, 'utf8')) }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The variables a gate hands over that `file`, or a local module it imports, reads. */
function variablesOf(file) {
  const found = new Set();
  const seen = new Set();
  const queue = [file];
  while (queue.length) {
    const f = queue.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(new RegExp(SERVER_VARIABLE, 'g'))) found.add(`GNL_${m[1]}`);
    for (const m of src.matchAll(/process\.env(?:\.|\[['"])(GNL_INTEGRATION|GNL_PG_EXPECT_COLLATION)\b/g)) found.add(m[1]);
    for (const m of src.matchAll(LOCAL_IMPORT)) {
      const dep = resolveLocal(f, m[1]);
      if (dep) queue.push(dep);
    }
  }
  // GNL_PG_ADMIN_URL falls back to GNL_PG_URL where it is read: unset, it leaves nothing out.
  if (found.has('GNL_PG_URL')) found.delete('GNL_PG_ADMIN_URL');
  return [...found].sort();
}

/**
 * What a vitest JSON report says was run and was not: totals, and each file with skipped tests and the
 * variables it reads that were not set. Vitest 2 records no reason for a skip, so an unset variable is
 * the likely reason, not a proven one; a file with none says so instead of being given one.
 *
 * `partFiles`: files with no skipped test that still read an unset variable. Some register a server's
 * tests only when it is there (the vector kit), so what is missing is in no count at all.
 */
export function summarize(report, env = process.env, asked = []) {
  const sum = { passed: 0, failed: 0, skipped: 0, skippedFiles: [], silentFiles: [], partFiles: [] };
  for (const file of report.testResults) {
    const count = { passed: 0, failed: 0, skipped: 0 };
    for (const t of file.assertionResults) count[t.status === 'passed' || t.status === 'failed' ? t.status : 'skipped']++;
    // A file that failed to load has no test in the report; it is a failure all the same.
    if (file.status === 'failed' && count.failed === 0) count.failed = 1;
    for (const k of Object.keys(count)) sum[k] += count[k];
    const path = relative(root, file.name).split('\\').join('/');
    if (count.passed + count.failed === 0) sum.silentFiles.push(path);
    const unset = existsSync(file.name) ? variablesOf(file.name).filter((v) => !env[v]) : [];
    if (count.skipped) sum.skippedFiles.push({ path, skipped: count.skipped, ran: count.passed + count.failed, unset });
    else if (unset.length) sum.partFiles.push({ path, unset });
  }
  // Asked for by name and not even in the report (a --shard that left it out, say): nothing ran in it either.
  const reported = new Set(report.testResults.map((f) => relative(root, f.name).split('\\').join('/')));
  sum.silentFiles.push(...asked.filter((f) => !reported.has(f)));
  return sum;
}

/** The lines a run ends with: the totals, then every file with skipped tests under its reason. */
export function describeSummary(sum) {
  const lines = [`${sum.passed} passed, ${sum.failed} failed, ${sum.skipped} skipped`];
  const byReason = new Map();
  for (const f of sum.skippedFiles) {
    const reason = f.unset.length ? `reads ${f.unset.join(', ')}, not set` : 'no unset server variable explains it; the test decided';
    byReason.set(reason, [...(byReason.get(reason) ?? []), f]);
  }
  for (const [reason, files] of byReason) {
    lines.push(`  ${files.reduce((n, f) => n + f.skipped, 0)} skipped: ${reason}`);
    for (const f of files) lines.push(`      ${f.path} (${f.skipped} of ${f.skipped + f.ran})`);
  }
  if (sum.partFiles.length) {
    lines.push('  no skip reported, but the file may leave out the tests of a server it was not given:');
    for (const f of sum.partFiles) lines.push(`      ${f.path} (${f.unset.join(', ')} not set)`);
  }
  return lines;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const dashes = argv.indexOf('--');
  const own = dashes < 0 ? argv : argv.slice(0, dashes);
  const passOn = dashes < 0 ? [] : argv.slice(dashes + 1);
  const flag = own.includes('--run') ? '--run' : own.includes('--group') ? '--group' : undefined;
  const group = flag ? own[own.indexOf(flag) + 1] : undefined;
  if (flag && group !== 'alone' && group !== 'shared') {
    console.error(`real-backend-tests: ${flag} takes "alone" or "shared", not "${group}"`);
    process.exit(2);
  }
  const only = own.flatMap((a, i) => (own[i - 1] === '--only' ? [a] : []));
  let files = realBackendTests().filter((f) => group === undefined || (group === 'alone') === f.alone).map((f) => f.path);
  const unknown = only.filter((f) => !files.includes(f));
  if (unknown.length || only.length !== own.filter((a) => a === '--only').length) {
    console.error(`real-backend-tests: --only takes a file of the group${unknown.length ? `; not one: ${unknown.join(', ')}` : ''}`);
    process.exit(2);
  }
  if (only.length) files = files.filter((f) => only.includes(f));
  if (flag !== '--run') {
    process.stdout.write(files.join('\n') + (files.length ? '\n' : ''));
  } else {
    if (files.length === 0) {
      console.error(`real-backend-tests: the rule found no "${group}" file — a gate that runs nothing has not passed`);
      process.exit(1);
    }
    console.log(`real-backend-tests: ${files.length} "${group}" file(s)`);
    const dir = mkdtempSync(join(tmpdir(), 'gnl-real-backend-'));
    const json = join(dir, 'report.json');
    // Naming a reporter turns off the one vitest adds by itself on GitHub, which writes a failure's annotation.
    const reporters = ['default', 'json', ...(process.env.GITHUB_ACTIONS === 'true' ? ['github-actions'] : [])].map((n) => `--reporter=${n}`);
    const r = spawnSync('pnpm', ['exec', 'vitest', 'run', ...reporters, `--outputFile.json=${json}`, ...passOn, ...files], { cwd: root, stdio: 'inherit' });
    let status = r.status ?? 1;
    if (existsSync(json)) {
      const sum = summarize(JSON.parse(readFileSync(json, 'utf8')), process.env, only);
      console.log(`\nreal-backend-tests, "${group}": ${describeSummary(sum).join('\n')}`);
      if (only.length && sum.silentFiles.length) {
        console.error(`real-backend-tests: no test ran in ${sum.silentFiles.join(', ')} — a file asked for by name has not passed`);
        status ||= 1;
      }
    } else {
      console.error('real-backend-tests: vitest left no report, so what ran and what was skipped is unknown');
      status ||= 1;
    }
    rmSync(dir, { recursive: true, force: true });
    process.exit(status);
  }
}
