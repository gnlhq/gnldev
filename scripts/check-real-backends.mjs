#!/usr/bin/env node
// The real-backend gate, runnable locally instead of only on a push.
//
// WHY THIS EXISTS, precisely. `.github/workflows/ci.yml` already has an `integration` job that brings
// up Postgres (two collations) and runs the env-gated suite. It is well built and it would
// have caught the defect described below. It has also never run on this repository's work, because the
// repository has no remote: development happens locally and the public snapshot is pushed separately.
// A gate that only fires on `git push` protects nothing in a workflow with no push.
//
// What that cost, measured: commit bd393b29 turned twelve transaction-scoped Postgres statements into
// pool statements, which silently removed `applyBatch`'s atomicity and made `put`'s run-row lock a
// no-op — two of the guarantees exactly-once rests on. The default suite stayed green at 3579 tests
// for a full day, and it could not have done otherwise: it runs Postgres on pg-mem, which accepts
// BEGIN/COMMIT/ROLLBACK without undoing on rollback and does not enforce row locking (see the comment
// at postgres-storage.ts:186). The tests that CAN see it are skipped without a live server. So the
// suite was not merely silent — it was structurally incapable of speaking.
//
// This script closes the loop the way it can be closed locally: bring the servers up, run every
// env-gated test against them, tear the servers down.
//
//   node scripts/check-real-backends.mjs          # both Postgres legs, as CI (+ the model provider if a key is set)
//   node scripts/check-real-backends.mjs --pg C       # one leg: C or utf8
//   node scripts/check-real-backends.mjs <test file> [...]  # only these files, on the same servers
//   node scripts/check-real-backends.mjs --workers 2   # fewer test files side by side (default 3, as CI)
//   node scripts/check-real-backends.mjs --failover  # also the kill-the-primary scenario
//   node scripts/check-real-backends.mjs --keep      # leave the containers up afterwards
//
// The provider leg runs only when NVIDIA_API_KEY or OPENAI_API_KEY is present, and says so when it
// skips. The failover leg is opt-in because it KILLS a container and needs a fresh compose each run.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { realBackendTests } from './real-backend-tests.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const usage = (why) => {
  console.error(`check-real-backends: ${why}\n  usage: node scripts/check-real-backends.mjs [--pg C|utf8|both] [--workers N] [--failover] [--keep] [test file ...]`);
  process.exit(2);
};
let withFailover = false;
let keep = false;
let pg = 'both';
let workers = 3;
const named = [];
for (let argv = process.argv.slice(2); argv.length;) {
  const a = argv.shift();
  if (a === '--failover') withFailover = true;
  else if (a === '--keep') keep = true;
  else if (a === '--pg') pg = argv.shift();
  else if (a === '--workers') workers = Number(argv.shift());
  else if (a.startsWith('-')) usage(`unknown option ${a}`);
  else named.push(relative(root, resolve(a)).split('\\').join('/'));
}
if (!['C', 'utf8', 'both'].includes(pg)) usage('--pg takes C, utf8 or both');
if (!Number.isInteger(workers) || workers < 1) usage('--workers takes a whole number of 1 or more');

// A named file must be one the rule finds: another file needs no server, and running it here would report
// the real-backend gate on a test that never met one.
const known = new Map(realBackendTests().map((f) => [f.path, f.alone]));
const strangers = named.filter((f) => !known.has(f));
if (strangers.length) usage(`not a test that reads a real server (or no such file): ${strangers.join(', ')}`);
const only = (alone) => named.filter((f) => known.get(f) === alone).flatMap((f) => ['--only', f]);

// CI's two Postgres legs (ci.yml, `integration`): byte ordering, and a linguistic collation under which a
// prefix range can miss keys. docker-compose.yml sets POSTGRES_PASSWORD and POSTGRES_DB but not
// POSTGRES_USER, so the role is the image default `postgres`. `collation` is what the leg asserts it got.
const LEGS = [
  { name: 'C', label: 'Postgres C', service: 'postgres', pooler: 'pgbouncer', collation: 'C', port: 55432, poolerPort: 55435 },
  { name: 'utf8', label: 'Postgres en_US.utf8', service: 'postgres-utf8', pooler: 'pgbouncer-utf8', collation: 'en_US.utf8', port: 55434, poolerPort: 55436 },
].filter((l) => pg === 'both' || l.name === pg);
const SHARED_SERVICES = ['pgvector', 'mysql', 'mariadb', 'mongo', 'mongo-standalone'];
// The `pgvector` service: same credentials, its own port (docker-compose.yml).
const PGVECTOR_URL = 'postgres://postgres:gnl@localhost:55433/gnl';
// The `mysql` and `mariadb` services (MysqlStorage): root, the compose file's password, their own ports.
const MYSQL_URL = 'mysql://root:gnl@127.0.0.1:55306/gnl';
const MARIADB_URL = 'mysql://root:gnl@127.0.0.1:55307/gnl';
// The `mongo` replica set (initiated below) and the `mongo-standalone` server MongoStorage must refuse.
const MONGO_URL = 'mongodb://root:gnl@127.0.0.1:55317/gnl?authSource=admin&directConnection=true';
const MONGO_STANDALONE_URL = 'mongodb://127.0.0.1:55318/gnl';

const run = (cmd, argv, opts = {}) =>
  spawnSync(cmd, argv, { cwd: root, stdio: 'inherit', encoding: 'utf8', ...opts });
const quiet = (cmd, argv) =>
  spawnSync(cmd, argv, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });

/**
 * `docker compose` (v2 plugin) or `docker-compose` (v1 binary), whichever this machine has.
 * Resolved rather than assumed: v2 rejects `-f` as an unknown shorthand when only v1 is installed,
 * and the error names the flag rather than the missing plugin, which reads as a broken script.
 */
function composeCmd() {
  if (quiet('docker', ['compose', 'version']).status === 0) return ['docker', ['compose']];
  if (quiet('docker-compose', ['version']).status === 0) return ['docker-compose', []];
  return null;
}

const compose = composeCmd();
if (!compose) {
  console.error('check-real-backends: neither `docker compose` nor `docker-compose` is available.\n'
    + '  These tests need a real Postgres — there is no in-process substitute that\n'
    + '  can prove transaction rollback or row locking. Install Docker, or run the suite on a machine\n'
    + '  that has it, before calling the real-backend gate passed.');
  process.exit(2);
}
const [bin, pre] = compose;
const composeRun = (file, ...rest) => run(bin, [...pre, '-f', file, ...rest]);

/** Polls until Postgres answers a real query, or gives up. `pg_isready` is not enough — it reports
 *  ready while the initdb bootstrap is still creating the database the URL names.
 *
 *  The container is resolved through `compose ps -q` rather than named: v1 and v2 generate different
 *  names for the same service (`<project>_postgres_1` vs `<project>-postgres-1`), and a hardcoded guess
 *  fails on whichever machine has the other one — as a timeout, which reads as "the database is
 *  broken" rather than "the script looked for the wrong container". */
function waitForPostgres(service = 'postgres', seconds = 90) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const id = quiet(bin, [...pre, '-f', 'docker-compose.yml', 'ps', '-q', service]).stdout?.trim().split('\n')[0];
    if (id) {
      const r = quiet('docker', ['exec', id, 'psql', '-U', 'postgres', '-d', 'gnl', '-c', 'SELECT 1']);
      if (r.status === 0) return true;
    }
    if (Date.now() > deadline) {
      console.error(id ? `  ${service} is up but never answered a query` : `  the ${service} container was never found`);
      return false;
    }
    spawnSync('sleep', ['2']);
  }
}

/** Polls until a MySQL-family server answers a query over TCP (the image's init server listens on no port). */
function waitForMysql(service, client, seconds = 120) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const id = quiet(bin, [...pre, '-f', 'docker-compose.yml', 'ps', '-q', service]).stdout?.trim().split('\n')[0];
    if (id && quiet('docker', ['exec', id, client, '-h127.0.0.1', '-uroot', '-pgnl', '-e', 'SELECT 1']).status === 0) return true;
    if (Date.now() > deadline) {
      console.error(id ? `  ${service} is up but never answered a query` : `  the ${service} container was never found`);
      return false;
    }
    spawnSync('sleep', ['2']);
  }
}

/**
 * Initiates the `mongo` service's replica set once its real server is up (the image first runs a
 * throwaway server for its init scripts, started without `--replSet`), and waits for it to be primary.
 */
function initiateMongo(seconds = 120) {
  const deadline = Date.now() + seconds * 1000;
  const id = () => quiet(bin, [...pre, '-f', 'docker-compose.yml', 'ps', '-q', 'mongo']).stdout?.trim().split('\n')[0];
  const ask = (c, js) => quiet('docker', ['exec', c, 'mongosh', '-u', 'root', '-p', 'gnl', '--quiet', '--eval', js]).stdout?.trim();
  for (let initiated = false; ;) {
    const c = id();
    if (c) {
      if (ask(c, 'db.hello().isWritablePrimary') === 'true') return true;
      if (!initiated && ask(c, 'db.adminCommand({getCmdLineOpts:1}).parsed.replication ? 1 : 0') === '1') {
        initiated = ask(c, 'try { rs.initiate({_id:"rs0",members:[{_id:0,host:"127.0.0.1:27017"}]}).ok } catch (e) { e.codeName === "AlreadyInitialized" ? 1 : 0 }') === '1';
      }
    }
    if (Date.now() > deadline) {
      console.error(c ? '  mongo is up but never became a replica set primary' : '  the mongo container was never found');
      return false;
    }
    spawnSync('sleep', ['2']);
  }
}

const failures = [];
const skipped = [];

function step(label, fn) {
  console.log(`\n\x1b[1m▸ ${label}\x1b[0m`);
  const ok = fn();
  if (ok === 'skip') return;
  if (!ok) failures.push(label);
}

/** One Postgres leg: fresh servers, as every CI job has, then the two groups the CI job runs. */
function runLeg(leg) {
  const services = [leg.service, leg.pooler, ...SHARED_SERVICES];
  composeRun('docker-compose.yml', 'rm', '-sfv');
  step(`${leg.label}: servers up`, () => composeRun('docker-compose.yml', 'up', '-d', ...services).status === 0
    && waitForPostgres(leg.service) && waitForPostgres('pgvector')
    && waitForMysql('mysql', 'mysql') && waitForMysql('mariadb', 'mariadb')
    && initiateMongo());
  if (failures.at(-1) === `${leg.label}: servers up`) return;

  // The env names matter and have been wrong before: the CI job originally exported PG_URL,
  // which the tests never read, so it connected to the built-in defaults and failed on a retry timeout
  // while looking like a real-backend run. These are the names integration-real.test.ts actually reads.
  // GNL_PGVECTOR_URL was missing until the erasure contract round, and GNL_PG_TXPOOL_URL and
  // GNL_PG_EXPECT_COLLATION until 24 Dec 2026: the tests that read them were skipped by their own
  // `skipIf` on every run of this gate, and the gate said nothing.
  // test/real-backend-servers-match-ci.test.ts holds these names to the CI job's.
  const env = {
    ...process.env,
    GNL_INTEGRATION: '1',
    GNL_PG_URL: `postgres://postgres:gnl@localhost:${leg.port}/gnl`,
    GNL_PG_TXPOOL_URL: `postgres://postgres:gnl@127.0.0.1:${leg.poolerPort}/gnl`,
    GNL_PG_EXPECT_COLLATION: leg.collation,
    GNL_PGVECTOR_URL: PGVECTOR_URL,
    GNL_MYSQL_URL: MYSQL_URL,
    GNL_MARIADB_URL: MARIADB_URL,
    GNL_MONGO_URL: MONGO_URL,
    GNL_MONGO_STANDALONE_URL: MONGO_STANDALONE_URL,
  };

  // Every test that needs the server, found by rule (scripts/real-backend-tests.mjs) — the same two
  // runs as the CI integration job. These were named by hand here and in ci.yml, and on 12 Oct 2026
  // 64 real-Postgres tests were named in neither; test/real-backend-tests-run.test.ts holds both to it.
  //
  // `alone` first and by itself: integration-real's failover case terminates every backend on the
  // database, and run beside the others it reached their open pools (4 uncaught 57P01 errors, a red
  // caused by the schedule, not by any store). --maxWorkers keeps a many-core machine under the
  // server's 100 connections — the multi-process tests open several pools per file.
  if (!named.length || only(true).length) {
    step(`${leg.label}: the tests that terminate backends, alone`, () =>
      run('node', ['scripts/real-backend-tests.mjs', '--run', 'alone', ...only(true)], { env }).status === 0);
  }
  if (!named.length || only(false).length) {
    step(`${leg.label} + pgvector + MySQL + MariaDB + MongoDB: ${named.length ? 'the named files' : 'every other real-backend test'}`, () =>
      run('node', ['scripts/real-backend-tests.mjs', '--run', 'shared', ...only(false), '--', `--maxWorkers=${workers}`, '--minWorkers=1'], { env }).status === 0);
  }
}

try {
  for (const leg of LEGS) runLeg(leg);
  for (const name of ['C', 'utf8']) {
    if (!LEGS.some((l) => l.name === name)) skipped.push(`the Postgres ${name} leg — left out by --pg ${pg}; CI runs both`);
  }
  if (named.length) skipped.push(`every other real-backend test — ${named.length} of ${known.size} files were named`);

  // docker-compose.yml opens none of these: the files that read them skip themselves, and only CI's
  // integration job runs them. A green run here says nothing about them (test/vector-servers-gate.test.ts).
  skipped.push('vector servers — Qdrant, Chroma, Weaviate, Elasticsearch and OpenSearch run only in CI\'s integration job');

  if (named.length) skipped.push('real model provider — a run of named files leaves it out');
  else step('real model provider', () => {
    if (!process.env.NVIDIA_API_KEY && !process.env.OPENAI_API_KEY) {
      skipped.push('real model provider — no NVIDIA_API_KEY or OPENAI_API_KEY in the environment');
      console.log('  skipped: no NVIDIA_API_KEY or OPENAI_API_KEY set');
      return 'skip';
    }
    return run('pnpm', ['exec', 'vitest', 'run', 'packages/durable/test/real-provider.test.ts']).status === 0;
  });

  if (withFailover) {
    const file = 'docker-compose.failover.yml';
    if (!existsSync(join(root, file))) {
      skipped.push(`failover — ${file} is not present`);
    } else {
      // A fresh stack every time: the scenario kills the primary and promotes the replica, so a
      // second run against the same volumes tests a promoted node pretending to be a primary.
      composeRun(file, 'down', '-v');
      step('failover: kill the primary, promote the replica', () => {
        if (composeRun(file, 'up', '-d').status !== 0) return false;
        const deadline = Date.now() + 120_000;
        for (;;) {
          const r = quiet('docker', ['exec', 'gnl-failover-primary', 'psql', '-U', 'gnl', '-d', 'gnl',
            '-tc', 'SELECT sync_state FROM pg_stat_replication']);
          if (r.status === 0 && r.stdout.includes('sync')) break;
          if (Date.now() > deadline) {
            console.error('  the replica never reached sync_state=sync — the scenario would prove nothing');
            return false;
          }
          spawnSync('sleep', ['2']);
        }
        return run('pnpm', ['exec', 'vitest', 'run', 'packages/durable/test/failover-real.test.ts'],
          { env: { ...process.env, GNL_FAILOVER: '1' } }).status === 0;
      });
      if (!keep) composeRun(file, 'down', '-v');
    }
  } else {
    skipped.push('failover — pass --failover to include it (it kills a container)');
  }
} finally {
  // -v: the images' anonymous volumes, which nothing could reach again, would pile up run after run.
  if (!keep) composeRun('docker-compose.yml', 'down', '-v');
}

console.log('');
for (const s of skipped) console.log(`\x1b[33m∼ not run:\x1b[0m ${s}`);
if (failures.length) {
  console.error(`\n\x1b[31m✗ real-backend gate failed:\x1b[0m\n${failures.map((f) => `    ${f}`).join('\n')}`);
  process.exit(1);
}
// Deliberately does not say "everything passes". What was skipped is printed above, and a run with the
// provider and failover legs skipped has not covered them — reporting a clean bill for a partial run is
// how a gate turns into decoration.
console.log('\x1b[32m✓ every real-backend leg that ran, passed.\x1b[0m'
  + (skipped.length ? ' See the not-run list above, and the skipped tests each group printed, before calling this a full pass.' : ''));
