// The servers `pnpm check:real` starts are the ones CI's integration job starts, and a run says what it skipped.
//
// Before 0.19.0 the server runs were green and CI was red: the runs used MariaDB 11.4 where CI pulls
// `mariadb:11` (11.8, which reserves a word 11.4 does not), and a filter left out MongoDB tests without a
// word. The gate itself had parted from CI too: one Postgres leg of two, no PgBouncer, no collation check.
// So the images, the Postgres settings and the variables of the two are held together here, and what a
// run did not run is counted by file.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error — a plain .mjs script, no declarations.
import { summarize, describeSummary } from '../scripts/real-backend-tests.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8').replace(/^\s*#.*\n/gm, '');

/** The named block of a YAML text at `indent` spaces, up to the next line indented as little. */
function block(yml: string, name: string, indent: number): string {
  const lines = yml.split('\n');
  const start = lines.findIndex((l) => l === `${' '.repeat(indent)}${name}:`);
  expect(start, `a ${name} block`).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((l, i) => i > start && l.trim() !== '' && l.search(/\S/) <= indent);
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n');
}
/** The names of the blocks directly under a block whose children are at `indent` spaces. */
const childrenOf = (body: string, indent: number) =>
  [...body.matchAll(new RegExp(`^ {${indent}}([\\w-]+):\\s*$`, 'gm'))].map((m) => m[1]!);
const valueOf = (body: string, key: string) =>
  body.match(new RegExp(`^\\s*(?:- )?${key}:\\s*(.+?)\\s*$`, 'm'))?.[1]?.replace(/^'(.*)'$/, '$1');

const job = block(read('.github/workflows/ci.yml'), 'integration', 2);
const ciServices = block(job, 'services', 4);
const compose = block(read('docker-compose.yml'), 'services', 0);
const gate = readFileSync(join(root, 'scripts/check-real-backends.mjs'), 'utf8');

/** CI's service name → the compose service that stands for it. The matrixed `postgres` is compared leg by leg. */
const SAME: Record<string, string[]> = {
  pgvector: ['pgvector'],
  mysql: ['mysql'],
  mariadb: ['mariadb'],
  mongostandalone: ['mongo-standalone'],
  pgbouncer: ['pgbouncer', 'pgbouncer-utf8'],
};
// Only CI runs these; the gate lists them as not run (test/vector-servers-gate.test.ts).
const CI_ONLY = ['qdrant', 'chroma', 'weaviate', 'elasticsearch', 'opensearch'];

describe('docker-compose.yml starts the servers CI starts', () => {
  it('every service of the CI job is either compared here or known to be CI-only', () => {
    expect(childrenOf(ciServices, 6).sort()).toEqual(['postgres', ...Object.keys(SAME), ...CI_ONLY].sort());
  });

  it.each(Object.entries(SAME))('%s: the same image', (ci, locals) => {
    const image = valueOf(block(ciServices, ci, 6), 'image');
    expect(image).toBeTruthy();
    for (const l of locals) expect(valueOf(block(compose, l, 2), 'image'), l).toBe(image);
  });

  it('mongo: the image of the replica set the job starts in a step', () => {
    const image = job.match(/--entrypoint sh (mongo:\S+)/)?.[1];
    expect(image).toBeTruthy();
    expect(valueOf(block(compose, 'mongo', 2), 'image')).toBe(image);
  });

  it('postgres: each leg of the matrix, with its image, its initdb arguments and the collation the gate asserts', () => {
    const legs = block(job, 'pg', 8).split(/^ {10}- /m).slice(1);
    const ci = legs.map((l) => ({ image: valueOf(l, 'image'), initdb: valueOf(l, 'initdb'), collation: valueOf(l, 'collation') }));
    const local = [...gate.matchAll(/service: '([\w-]+)', pooler: '([\w-]+)', collation: '([^']+)'/g)].map((m) => {
      const s = block(compose, m[1]!, 2);
      return { image: valueOf(s, 'image'), initdb: valueOf(s, 'POSTGRES_INITDB_ARGS'), collation: m[3] };
    });
    const byImage = (a: { image?: string }, b: { image?: string }) => (a.image! < b.image! ? -1 : 1);
    expect(ci.length).toBeGreaterThan(1);
    expect(local.sort(byImage)).toEqual(ci.sort(byImage));
  });

  it('each leg has its own pooler, in front of its own Postgres', () => {
    for (const [, service, pooler] of gate.matchAll(/service: '([\w-]+)', pooler: '([\w-]+)'/g)) {
      expect(valueOf(block(compose, pooler!, 2), 'DB_HOST')).toBe(service);
    }
  });

  it('postgres: pg_stat_statements is preloaded on both sides', () => {
    expect(job).toContain("ALTER SYSTEM SET shared_preload_libraries = 'pg_stat_statements'");
    for (const [, service] of gate.matchAll(/service: '([\w-]+)', pooler:/g)) {
      expect(valueOf(block(compose, service!, 2), 'command'), service).toContain('shared_preload_libraries=pg_stat_statements');
    }
  });

  it('pgbouncer: the settings of the CI pooler, on the anchor both local poolers share', () => {
    const settings = (body: string) => Object.fromEntries(['DB_PORT', 'POOL_MODE', 'AUTH_TYPE', 'LISTEN_PORT', 'MAX_CLIENT_CONN'].map((k) => [k, valueOf(body, k)]));
    const ci = settings(block(ciServices, 'pgbouncer', 6));
    expect(ci.POOL_MODE).toBe('transaction');
    expect(settings(block(compose, 'pgbouncer', 2))).toEqual(ci);
    const second = block(compose, 'pgbouncer-utf8', 2);
    expect(second).toContain('<<: *pgbouncer');
    expect(Object.values(settings(second)).filter(Boolean), 'the second pooler overrides nothing but DB_HOST').toEqual([]);
  });

  it('MySQL, MariaDB and the MongoDB replica set: the keepalives, the file limit and the rseq setting of CI', () => {
    const KEEPALIVE = /net\.ipv4\.tcp_keepalive_(time|intvl|probes)(?:=|: )(\d+)/g;
    const keepalives = (text: string) => Object.fromEntries([...text.matchAll(KEEPALIVE)].map((m) => [m[1]!, m[2]!]));
    const mongoRun = job.slice(job.indexOf('docker run -d --name gnl-mongo'), job.indexOf('--entrypoint sh mongo:'));
    for (const [ci, local] of [[block(ciServices, 'mysql', 6), 'mysql'], [block(ciServices, 'mariadb', 6), 'mariadb'], [mongoRun, 'mongo']] as const) {
      expect(Object.keys(keepalives(ci)).length, local).toBe(3);
      expect(keepalives(block(compose, local, 2)), local).toEqual(keepalives(ci));
    }
    const mongo = block(compose, 'mongo', 2);
    expect(valueOf(mongo, 'nofile')).toBe(mongoRun.match(/--ulimit nofile=(\d+):/)?.[1]);
    expect(valueOf(mongo, 'GLIBC_TUNABLES')).toBe(mongoRun.match(/GLIBC_TUNABLES=(\S+)/)?.[1]);
  });

  it('no port is published beyond this machine: the servers have a known password', () => {
    const published = [...compose.matchAll(/^\s+- '([\d.:]+:\d+)'$/gm)].map((m) => m[1]!);
    expect(published.length).toBe(childrenOf(compose, 2).length);
    expect(published.filter((p) => !p.startsWith('127.0.0.1:'))).toEqual([]);
  });

  it('the gate hands over every variable the CI job does, but for the CI-only servers', () => {
    const ci = new Set([...job.matchAll(/\b(GNL_[A-Z_]+)(?=:|=)/g)].map((m) => m[1]!));
    expect(ci.size).toBeGreaterThan(8);
    const missing = [...ci].filter((v) => !CI_ONLY.some((s) => v === `GNL_${s.toUpperCase()}_URL`) && !new RegExp(`^\\s+${v}:`, 'm').test(gate));
    expect(missing, 'variables CI sets and the gate does not').toEqual([]);
  });
});

describe('a real-backend run says what it did not run', () => {
  const file = (path: string, ...statuses: string[]) =>
    ({ name: join(root, path), status: statuses.includes('failed') ? 'failed' : 'passed', assertionResults: statuses.map((status) => ({ status })) });
  const POOLER = 'packages/durable/test/a-transaction-pooler-is-refused-at-open.test.ts';

  it('counts the skipped tests and names the server variable the file did not get', () => {
    const sum = summarize({ testResults: [file(POOLER, 'passed', 'skipped', 'pending', 'todo')] }, { GNL_PG_URL: 'x' });
    expect(sum).toMatchObject({ passed: 1, failed: 0, skipped: 3, silentFiles: [] });
    expect(sum.skippedFiles[0].unset).toContain('GNL_PG_TXPOOL_URL');
    expect(sum.skippedFiles[0].unset).not.toContain('GNL_PG_URL');
    expect(describeSummary(sum).join('\n')).toMatch(/3 skipped: reads .*GNL_PG_TXPOOL_URL.*not set\n\s+\S+pooler\S+ \(3 of 4\)/);
  });

  it('does not invent a reason when every variable the file reads was set', () => {
    const all = new Proxy({}, { get: () => 'set' });
    const sum = summarize({ testResults: [file(POOLER, 'skipped')] }, all);
    expect(sum.skippedFiles[0].unset).toEqual([]);
    expect(describeSummary(sum).join('\n')).toContain('no unset server variable explains it');
  });

  it('names a file that leaves out the tests of a missing server without reporting a skip', () => {
    const kit = 'packages/durable/test/a-vector-store-passes-the-vector-kit.test.ts';
    const sum = summarize({ testResults: [file(kit, 'passed')] }, { GNL_PGVECTOR_URL: 'x' });
    expect(sum.skipped).toBe(0);
    expect(sum.partFiles[0]).toMatchObject({ path: kit, unset: expect.arrayContaining(['GNL_QDRANT_URL']) });
    expect(describeSummary(sum).join('\n')).toMatch(/may leave out[^\n]*\n\s+\S+vector-kit\S+ \(.*GNL_QDRANT_URL/);
  });

  it('a file asked for by name and missing from the report is silent; the admin URL falls back and is no gap', () => {
    const parity = 'packages/durable/test/run-cursor-parity.test.ts';
    const all = new Proxy({}, { get: (_, k) => (k === 'GNL_PG_ADMIN_URL' ? undefined : 'set') });
    const sum = summarize({ testResults: [file(parity, 'passed')] }, all, [parity, POOLER]);
    expect(sum.silentFiles).toEqual([POOLER]);
    expect(sum.partFiles).toEqual([]);
  });

  it('a file where nothing ran is silent, and one that did not load has failed', () => {
    const sum = summarize({ testResults: [file(POOLER, 'skipped'), { ...file('test/x.test.ts'), status: 'failed' }] }, {});
    expect(sum.silentFiles).toEqual([POOLER]);
    expect(sum.failed).toBe(1);
  });
});
