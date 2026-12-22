// THE KEY on a FRESH store opened by several openers at once (a multi-worker deployment starting on an empty
// database): every opener succeeds, and all of them use the one key the store generated (one key per store,
// never two in use). The openers run for real in parallel: on a server, each is its own store with its own
// connection pool; on SQLite, each is its own OS process on the same file. Many rounds, each a fresh database.
import { describe, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEGS, legIt } from './harness.js';
import { openStore } from '../../src/store/open.js';
import { spawnFixtureEnv } from '../fixtures/watchdog.js';

const OPENERS = 6;
const SQLITE_ROUNDS = 6;
// MongoDB: each opener of a fresh database creates its 65 collections (measured on the test server: ~20-25 s a round).
const roundsOf = (leg: string): number => (leg === 'sqlite-file' ? SQLITE_ROUNDS : leg === 'mongodb' ? 6 : 12);

type Opened = { ok: true; currentKeyId: string; claimKeyId: string } | { ok: false; name: string; message: string };

const here = dirname(fileURLToPath(import.meta.url));
const tsxBin = join(here, '..', '..', '..', '..', 'node_modules', '.bin', 'tsx');
const opener = join(here, '..', 'fixtures', 'fresh-store-key-opener.ts');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** OPENERS processes open one fresh SQLite file together, released by a file barrier once all are ready. */
async function sqliteRound(): Promise<{ results: Opened[]; stored: number }> {
  const dir = mkdtempSync(join(tmpdir(), 'gnl-key-race-'));
  try {
    const dbPath = join(dir, 'store.db');
    const ids = Array.from({ length: OPENERS }, (_, i) => `w${i}`);
    const children = Promise.all(ids.map((id) => new Promise<void>((resolve, reject) => {
      const p = spawn(tsxBin, [opener, dbPath, dir, id], { stdio: ['ignore', 'ignore', 'pipe'], env: spawnFixtureEnv() });
      let err = '';
      p.stderr.on('data', (d) => (err += d));
      p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`opener ${id} exited ${code}: ${err}`))));
    })));
    const deadline = Date.now() + 30_000;
    while (!ids.every((id) => existsSync(join(dir, `ready-${id}`)))) {
      if (Date.now() > deadline) throw new Error('openers never reached the barrier');
      await sleep(10);
    }
    writeFileSync(join(dir, 'go'), '1');
    await children;
    const results = ids.map((id) => JSON.parse(readFileSync(join(dir, `out-${id}.json`), 'utf8')) as Opened);
    const s = await openStore({ kind: 'sqlite', path: dbPath, hmacKey: null, warn: () => undefined });
    try { return { results, stored: (await s.schema.readFactsWithPrefix('hmac_key:')).length }; } finally { await s.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function expectOneKey(rounds: Array<{ results: Opened[]; stored: number }>): void {
  const failures = rounds.flatMap((r) => r.results.filter((x) => !x.ok));
  // Every opener of every round succeeded (the failures are listed, so a red names what went wrong).
  expect(failures).toEqual([]);
  for (const r of rounds) {
    const ids = new Set(r.results.map((x) => (x.ok ? `${x.currentKeyId}/${x.claimKeyId}` : '')));
    expect(ids.size).toBe(1); // all openers use the same key, and it is the claim key's source
    const [only] = r.results as Array<Opened & { ok: true }>;
    expect(only.claimKeyId).toBe(only.currentKeyId);
    expect(r.stored).toBe(1); // one key per store
  }
}

for (const leg of LEGS) {
  describe(`THE KEY, a fresh store opened by ${OPENERS} openers at once, on ${leg.name}`, () => {
    // THE INTERLEAVING, stepped: opener B lists the stored keys of the fresh store (none yet), and is held there while
    // opener A opens whole (generates the key, records it as the claim key's source). B then goes on: it is not
    // refused for the key the store holds, and it uses A's key.
    legIt(leg, 'an opener that listed the stored keys before another opener\'s whole open is not refused, and uses that key', async () => {
      const t = await leg.fresh();
      let reached!: () => void;
      let release!: () => void;
      const atHold = new Promise<void>((r) => { reached = r; });
      const gate = new Promise<void>((r) => { release = r; });
      let held = false;
      const seams = {
        engine: (e: never) => e,
        domain: <T extends object>(name: string, ops: T): T => {
          if (name !== 'schema') return ops;
          const o = ops as unknown as { readFactsWithPrefix(p: string): Promise<unknown[]> };
          return { ...ops, readFactsWithPrefix: async (p: string) => {
            const r = await o.readFactsWithPrefix(p);
            if (p === 'hmac_key:' && !held) { held = true; reached(); await gate; }
            return r;
          } } as T;
        },
      };
      const b = t.open({ hmacKey: null, seams: { faults: seams } });
      await atHold;
      const a = await t.open({ hmacKey: null });
      release();
      const bs = await b;
      expect(bs.keys.currentKeyId).toBe(a.keys.currentKeyId);
      expect(bs.keys.claimKeyId).toBe(a.keys.claimKeyId);
      expect(a.keys.claimKeyId).toBe(a.keys.currentKeyId);
      expect((await a.schema.readFactsWithPrefix('hmac_key:')).length).toBe(1);
      await a.close();
      await bs.close();
    }, leg.memory ? 'an in-memory database is one connection' : false);

    legIt(leg, `every opener succeeds and all use the one generated key (${roundsOf(leg.name)} rounds)`, async () => {
      const rounds: Array<{ results: Opened[]; stored: number }> = [];
      if (leg.name === 'sqlite-file') {
        for (let i = 0; i < SQLITE_ROUNDS; i++) rounds.push(await sqliteRound());
      } else {
        for (let i = 0; i < roundsOf(leg.name); i++) {
          const t = await leg.fresh();
          const settled = await Promise.allSettled(Array.from({ length: OPENERS }, () => t.open({ hmacKey: null })));
          const results: Opened[] = [];
          let stored = -1;
          for (const x of settled) {
            if (x.status === 'fulfilled') {
              results.push({ ok: true, currentKeyId: x.value.keys.currentKeyId, claimKeyId: x.value.keys.claimKeyId });
              if (stored < 0) stored = (await x.value.schema.readFactsWithPrefix('hmac_key:')).length;
            } else {
              results.push({ ok: false, name: (x.reason as Error).name, message: (x.reason as Error).message });
            }
          }
          for (const x of settled) if (x.status === 'fulfilled') await x.value.close();
          rounds.push({ results, stored });
        }
      }
      expectOneKey(rounds);
    }, leg.memory ? 'an in-memory database is one connection' : false, 480_000);
  });
}
