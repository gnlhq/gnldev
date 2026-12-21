// S-3 helper: a real store (SQLite file always; Postgres, a database of its own, when GNL_PG_URL is set) (its own database).
import { tmpDir, removeNow } from '../../durable/test/k7a/tmp.js';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { vi } from 'vitest';
import { type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';

const req = createRequire(import.meta.url);
const PG_URL = process.env.GNL_PG_URL;
let adminClient: any;
export async function closePlaces() { await adminClient?.end().catch(() => undefined); adminClient = undefined; }
// Real timers, captured at module load: before any test calls vi.useFakeTimers, so they keep yielding real turns while fake time is on.
const realSetImmediate = globalThis.setImmediate;
const realSetTimeout = globalThis.setTimeout;
const realNow = () => performance.now();
/** Hard real-time ceiling for ONE advance step to see the store go quiet; past it the test FAILS (never continues silently). */
const STEP_CEILING_MS = 20_000;
/** Hard real-time ceiling for `settled` (a cell waiting for an event it started) and for `drop` (backends of the test database to exit). */
const SETTLE_CEILING_MS = 30_000;
const DROP_CEILING_MS = 15_000;

/**
 * Real turns until every condition holds; past the ceiling it FAILS naming each one that does not (never continues silently).
 * No fake time passes while it waits: what it waits for must not need a timer.
 */
export async function settled(conds: Record<string, () => boolean>, ceilingMs = SETTLE_CEILING_MS): Promise<void> {
  const t0 = realNow();
  for (;;) {
    const open = Object.keys(conds).filter((k) => !conds[k]!());
    if (!open.length) return;
    if (realNow() - t0 > ceilingMs) throw new Error(`not settled after ${ceilingMs} ms of real time: ${open.map((k) => `"${k}"`).join(', ')} did not happen; the test cannot tell what the scheduler did`);
    await new Promise<void>((r) => realSetTimeout(r, 5));
  }
}

/** Counts the store calls in flight. Every function of a port (string and symbol keyed, own and inherited) is wrapped on the instance. */
class InFlight {
  n = 0;
  track<T extends object>(port: T): T {
    const seen = new Set<string | symbol>();
    for (let o: any = port; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
      for (const k of Reflect.ownKeys(o)) {
        if (k === 'constructor' || seen.has(k)) continue; seen.add(k);
        const d = Object.getOwnPropertyDescriptor(o, k);
        if (!d || typeof d.value !== 'function' || (o === port && d.writable === false && !d.configurable)) continue;
        const real = d.value as (...a: unknown[]) => unknown;
        const self = this;
        const wrapped = function (this: unknown, ...a: unknown[]) {
          self.n++;
          let r: unknown;
          try { r = real.apply(port, a); } catch (e) { self.n--; throw e; }
          if (r && typeof (r as any).then === 'function') return Promise.resolve(r as Promise<unknown>).then((v) => { self.n--; return v; }, (e) => { self.n--; throw e; });
          self.n--; return r;
        };
        Object.defineProperty(port, k, { value: wrapped, configurable: true, enumerable: d.enumerable ?? false, writable: true });
      }
    }
    return port;
  }
  /** Counts the whole of `fn` as ONE call in flight, however many store calls (or gaps between them) it makes. */
  async during<T>(fn: () => Promise<T>): Promise<T> {
    this.n++;
    try { return await fn(); } finally { this.n--; }
  }
  /** Wrap `runs` and every other named port of a storage (work, vectors, memory, liveness), so calls made by the scheduler's journal AND by the runner are counted. */
  trackStorage(s: any) {
    for (const k of ['runs', 'work', 'vectors', 'memory', 'liveness']) { const v = s[k]; if (v && typeof v === 'object') this.track(v); }
  }
  /** Real turns until no store call is in flight (twice in a row, so a chained next call is seen); fails loudly past the ceiling. */
  async quiet(what: string) {
    const t0 = realNow(); let calm = 0;
    while (calm < 2) {
      await new Promise<void>((r) => (this.n === 0 ? realSetImmediate(r) : realSetTimeout(r, 1)));
      calm = this.n === 0 ? calm + 1 : 0;
      if (calm < 2 && realNow() - t0 > STEP_CEILING_MS) throw new Error(`store calls still in flight (${this.n}) after ${STEP_CEILING_MS} ms of real time while ${what}: the store did not answer, the test cannot tell what the scheduler did`);
    }
  }
}
function advancer(f: InFlight) {
  return async (ms: number, step = 1000) => {
    for (let done = 0; done < ms; done += step) {
      const d = Math.min(step, ms - done);
      await vi.advanceTimersByTimeAsync(d);
      await f.quiet(`fake time moved ${done + d} of ${ms} ms`);
    }
  };
}
export interface Place {
  open(): Storage; release(): Promise<void>; drop(): Promise<void>;
  /** Move fake time by `ms` in steps of `step` (the poll interval); after each step wait, in real time, until no store call is in flight. */
  advance(ms: number, step?: number): Promise<void>;
  /**
   * Run `fn` as ONE operation in flight for `advance`: no fake time passes until it returns. For work a test runs INSIDE a
   * store call of the code under test (an erasure landing in a CAS): its own store calls come one after another, and
   * between two of them `advance` would otherwise see the store quiet and step fake time on.
   */
  busy<T>(fn: () => Promise<T>): Promise<T>;
}
export const places: Array<[string, () => Promise<Place>]> = [
  ['sqlite', async () => {
    const dir = tmpDir('s3s'); const file = join(dir, 's.db');
    const opened: any[] = []; const f = new InFlight();
    const release = async () => { for (const s of opened.splice(0)) await (s as any).close?.().catch(() => undefined); };
    return {
      open: () => { const s = new SqliteStorage(file) as unknown as Storage; f.trackStorage(s); opened.push(s); return s; }, release, advance: advancer(f), busy: (fn) => f.during(fn),

      dump: async () => { const { DatabaseSync } = req('node:sqlite'); const db = new DatabaseSync(file); try { const out: string[] = []; for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[]) { for (const r of db.prepare(`SELECT * FROM "${t.name}"`).all()) out.push(`${t.name}|${JSON.stringify(r)}`); } return out; } finally { db.close(); } },
      drop: async () => { await release(); removeNow(dir); },
    };
  }],
];
if (PG_URL) places.push(['pg', async () => {
  const pg = req('pg');
  if (!adminClient) { adminClient = new pg.Client({ connectionString: PG_URL }); await adminClient.connect(); }
  const name = `s3_sched_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  await adminClient.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL); u.pathname = `/${name}`;
  const opened: any[] = []; const f = new InFlight();
  const release = async () => { for (const s of opened.splice(0)) await (s as any).close?.().catch(() => undefined); };
  return {
    open: () => { const s = new PostgresStorage({ connectionString: u.toString() }) as unknown as Storage; f.trackStorage(s); opened.push(s); return s; }, release, advance: advancer(f), busy: (fn) => f.during(fn),

    dump: async () => { const c = new pg.Client({ connectionString: u.toString() }); await c.connect(); try { const out: string[] = []; const ts = await c.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public'"); for (const t of ts.rows) { const rs = await c.query(`SELECT * FROM "${t.table_name}"`); for (const r of rs.rows) out.push(`${t.table_name}|${JSON.stringify(r)}`); } return out; } finally { await c.end(); } },
    // A client's `end()` (and a storage's `close()`) can resolve before the server backend behind it has exited. A FORCE drop
    // then terminates that backend, and a client still listening raises an unhandled 57P01 that fails the file with every test
    // green. So the drop waits (real time, bounded) until no backend of the test database is left; past the bound it still
    // drops (no litter) and FAILS with the count left. The admin session is on another database and is excluded anyway.
    drop: async () => {
      await release();
      const t0 = realNow(); let left = 0;
      for (;;) {
        left = (await adminClient.query('SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [name])).rows[0].n;
        if (left === 0 || realNow() - t0 > DROP_CEILING_MS) break;
        await new Promise<void>((r) => realSetTimeout(r, 20));
      }
      await adminClient.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined);
      if (left !== 0) throw new Error(`${left} backend(s) of the test database ${name} were still connected ${DROP_CEILING_MS} ms (real time) after every storage was closed: something the test opened was not closed`);
    },
  };
}]);
