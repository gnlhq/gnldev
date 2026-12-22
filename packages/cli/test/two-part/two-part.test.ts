// TWO PARTS, ONE ORGANIZATION ID: nothing crosses.
//
// A part is a complete installation: one database with all its tables, its own queue, workers and scheduler, its own
// budget and "done once" records. Nothing crosses two parts — no shared record, claim, lock, transaction or lookup;
// which person goes to which part is the application's routing, above the engine. Here both parts serve the SAME
// organization id (that is what makes this different from two customers) and run their whole workload at the same
// time (workload.ts). Then each database is read back with the driver (stores.ts) and the checks (checks.ts) look for
// the other part's canary or ids in it, for counts that are not the part's own, and for P2 rows changed by P1's
// erasure of a person who, under Run A, has the same id in P2.
//
// Layouts:
//   L1 separate processes — P1 and P2 are child processes, each given only its own location;
//   L2 one process, two parts — one app process opens both stores side by side (process globals, caches by org id);
//   L3 one server, two databases — server stores only: both parts' databases on the same server (server-wide lock
//      names, notification channels), each part its own process.
// Run A: identical ids in both parts on purpose. Run B: ids differ per part (`xp1-` / `xp2-`).
// Server cells read GNL_2P_<PG|MYSQL|MARIADB|MONGO>_P1/_P2 (two servers) and _SAME_P1/_SAME_P2 (one server); unset: skipped.
import { describe, it, expect, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { user } from '@gnldev/durable';
import { enqueue } from '@gnldev/queue';
import { runPart, ORG, idsOf, type Mode, type Part, type PartResult } from './workload.js';
import { openStore, freshDatabase, serverPair, dumpSqliteDir, dumpInMemory, dumpServer, type Location, type Row, type ServerKind } from './stores.js';
import { crossings, blindness, perPartProblems, changedRows } from './checks.js';

const here = dirname(fileURLToPath(import.meta.url));
const tsxBin = join(here, '..', '..', '..', '..', 'node_modules', '.bin', 'tsx');
const CHILD = join(here, 'part-child.ts');
const PARTS = ['P1', 'P2'] as const;

const dirs: string[] = [];
afterAll(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
/** A SQLite part: a database file in a directory of its own. */
const sqlitePart = (p: Part): Location => { const d = mkdtempSync(join(tmpdir(), `gnl-2p-${p}-`)); dirs.push(d); return { kind: 'sqlite', at: join(d, 'part.db') }; };

/** A part's database, read back without its store. */
const dumpOf = async (loc: Location, storage?: unknown): Promise<Row[]> =>
  loc.kind === 'sqlite' ? dumpSqliteDir(dirname(loc.at))
    : loc.kind === 'in-memory' ? dumpInMemory(storage)
    : dumpServer(loc.kind as ServerKind, loc.at);

interface World {
  results: Record<Part, PartResult>;
  dumps: Record<Part, Row[]>;
  /** P2's rows just before P1's erasure and just after it. */
  p2AroundErasure: { before: Row[]; after: Row[] };
}

/** Asserts every check on a finished world. */
function assertNothingCrosses(w: World, mode: Mode): void {
  expect(blindness(w.dumps, mode), 'each database holds its own canary (and ids): the search for the other\'s is not blind').toEqual([]);
  expect(crossings(w.dumps, mode), 'no row of one part is in the other part\'s database').toEqual([]);
  expect(perPartProblems(w.results), 'every count of a part is its own').toEqual([]);
  expect(w.results.P1.erased!.journalRows, 'P1\'s erasure deleted rows (a person was there to erase)').toBeGreaterThan(0);
  expect(changedRows(w.p2AroundErasure.before, w.p2AroundErasure.after), 'P1\'s erasure changed nothing in P2').toEqual([]);
  // P1's erased person is in no table of P1 any more (her id is stored readable: P2's copy of it is found below).
  const p1Alice = idsOf('P1', mode).alice;
  expect(w.dumps.P1.filter(([, t]) => t.includes(`"${p1Alice}"`) || t.includes(`:${p1Alice}:`)).map(([where, t]) => `${where} ${t.slice(0, 200)}`), `P1 holds no row naming ${p1Alice} after her erasure`).toEqual([]);
  // The same person id (Run A) or P2's own person (Run B) is still in P2 after P1 erased its person.
  const p2Alice = idsOf('P2', mode).alice;
  expect(w.dumps.P2.filter(([, t]) => t.includes(p2Alice)).length, `P2 still holds ${p2Alice}'s rows`).toBeGreaterThan(0);
}

// ── L2: one process, both stores side by side ─────────────────────────────────────────────────
async function oneProcess(locs: Record<Part, Location>, mode: Mode, cross?: (s: Record<Part, any>) => Promise<void>): Promise<World> {
  const stores = { P1: await openStore(locs.P1), P2: await openStore(locs.P2) };
  try {
    const tick = () => new Promise<void>((r) => setImmediate(r));
    const [a, b] = await Promise.all([runPart(stores.P1, 'P1', mode, tick), runPart(stores.P2, 'P2', mode, tick)]);
    if (cross) await cross(stores);
    const before = await dumpOf(locs.P2, stores.P2);
    a.result.erased = await a.erase();
    const after = await dumpOf(locs.P2, stores.P2);
    return { results: { P1: a.result, P2: b.result }, dumps: { P1: await dumpOf(locs.P1, stores.P1), P2: after }, p2AroundErasure: { before, after } };
  } finally {
    for (const s of Object.values(stores)) await s.close?.();
  }
}

// ── L1 / L3: each part its own process ─────────────────────────────────────────────────────────
interface Child { send(cmd: string): void; next(): Promise<any>; done: Promise<number | null>; stderr: () => string }
function startChild(loc: Location, part: Part, mode: Mode, otherLoc: Location): Child {
  // Only this part's location: every GNL_2P_* variable is stripped, and the other part's location appears nowhere.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GNL_2P_'))) as NodeJS.ProcessEnv;
  const args = [CHILD, JSON.stringify({ ...loc, part, mode })];
  const given = JSON.stringify({ args, env });
  expect(given.includes(otherLoc.at), `${part}'s process is not given ${otherLoc.at}`).toBe(false);
  expect(given.includes(loc.at), `${part}'s process is given its own location`).toBe(true);
  const c = spawn(tsxBin, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  c.stderr.on('data', (d) => { err += String(d); });
  const lines = createInterface({ input: c.stdout })[Symbol.asyncIterator]();
  const done = new Promise<number | null>((r) => c.on('exit', (code) => r(code)));
  return {
    send: (cmd) => c.stdin.write(`${cmd}\n`),
    next: async () => {
      for (;;) {
        const l = await lines.next();
        if (l.done) throw new Error(`${part}'s process ended without an answer: ${err.slice(-2000)}`);
        const t = String(l.value).trim();
        if (!t.startsWith('{')) continue; // a library's log line
        const o = JSON.parse(t);
        if (o.error) throw new Error(`${part}'s process failed: ${o.error}`);
        return o;
      }
    },
    done,
    stderr: () => err,
  };
}

async function twoProcesses(locs: Record<Part, Location>, mode: Mode): Promise<World> {
  const kids = { P1: startChild(locs.P1, 'P1', mode, locs.P2), P2: startChild(locs.P2, 'P2', mode, locs.P1) };
  try {
    const [r1, r2] = await Promise.all([kids.P1.next(), kids.P2.next()]);
    const before = await dumpOf(locs.P2);
    kids.P1.send('erase');
    const erased = (await kids.P1.next()).erased;
    const after = await dumpOf(locs.P2);
    kids.P1.send('exit'); kids.P2.send('exit');
    expect(await kids.P1.done, kids.P1.stderr()).toBe(0);
    expect(await kids.P2.done, kids.P2.stderr()).toBe(0);
    return { results: { P1: { ...r1.ready, erased }, P2: r2.ready }, dumps: { P1: await dumpOf(locs.P1), P2: after }, p2AroundErasure: { before, after } };
  } finally {
    kids.P1.send('exit'); kids.P2.send('exit');
  }
}

const MODES: Mode[] = ['A', 'B'];
const SERVERS: ServerKind[] = ['postgres', 'mysql', 'mariadb', 'mongodb'];
const serverLocs = async (kind: ServerKind, pair: { p1: string; p2: string }): Promise<Record<Part, Location>> => ({
  P1: { kind, at: await freshDatabase(kind, pair.p1) },
  P2: { kind, at: await freshDatabase(kind, pair.p2) },
});

describe.each(MODES)('two parts, one organization id (%s): nothing crosses', (mode) => {
  describe('L1 separate processes', () => {
    it('sqlite: two files in two directories', async () => {
      assertNothingCrosses(await twoProcesses({ P1: sqlitePart('P1'), P2: sqlitePart('P2') }, mode), mode);
    }, 120_000);
    for (const kind of SERVERS) {
      const pair = serverPair(kind, false);
      it.skipIf(!pair)(`${kind}: two servers`, async () => {
        assertNothingCrosses(await twoProcesses(await serverLocs(kind, pair!), mode), mode);
      }, 180_000);
    }
  });

  describe('L2 one process, two parts', () => {
    it('in-memory: two stores in one process', async () => {
      assertNothingCrosses(await oneProcess({ P1: { kind: 'in-memory', at: '' }, P2: { kind: 'in-memory', at: '' } }, mode), mode);
    });
    it('sqlite: two files in two directories', async () => {
      assertNothingCrosses(await oneProcess({ P1: sqlitePart('P1'), P2: sqlitePart('P2') }, mode), mode);
    });
    for (const kind of SERVERS) {
      const pair = serverPair(kind, false);
      it.skipIf(!pair)(`${kind}: two servers`, async () => {
        assertNothingCrosses(await oneProcess(await serverLocs(kind, pair!), mode), mode);
      }, 180_000);
    }
  });

  describe('L3 one server, two databases', () => {
    for (const kind of SERVERS) {
      const pair = serverPair(kind, true);
      it.skipIf(!pair)(`${kind}: each part its own process`, async () => {
        assertNothingCrosses(await twoProcesses(await serverLocs(kind, pair!), mode), mode);
      }, 180_000);
      it.skipIf(!pair)(`${kind}: one process`, async () => {
        assertNothingCrosses(await oneProcess(await serverLocs(kind, pair!), mode), mode);
      }, 180_000);
    }
  });
});

// The checks are not blind: P1's row written through P2's store (a deliberate, test-only crossing) turns them red,
// naming the table and the row.
describe('negative control: a crossing write is caught', () => {
  for (const [name, locs] of [
    ['in-memory', () => ({ P1: { kind: 'in-memory', at: '' }, P2: { kind: 'in-memory', at: '' } })],
    ['sqlite', () => ({ P1: sqlitePart('P1'), P2: sqlitePart('P2') })],
  ] as Array<[string, () => Record<Part, Location>]>) {
    it(`${name}: P1's job enqueued through P2's store is found in P2's database`, async () => {
      const ids = idsOf('P1', 'B');
      const w = await oneProcess(locs(), 'B', async (s) => {
        await enqueue(s.P2.work, 'export', { canary: 'CANARY-P1', part: 'P1' }, { id: `${ids.jobAlice}-crossed`, caller: user(ids.bob, ORG) });
      });
      expect(blindness(w.dumps, 'B')).toEqual([]);
      const found = crossings(w.dumps, 'B');
      expect(found.length, 'the crossing is found').toBeGreaterThan(0);
      expect(found.every((f) => f.startsWith('P2 database: ')), found.join('\n')).toBe(true);
      expect(found.some((f) => /^P2 database: \S+#\d+ holds CANARY-P1: /.test(f)), found.join('\n')).toBe(true);
      expect(found.some((f) => /^P2 database: \S+#\d+ holds xp1-: /.test(f)), found.join('\n')).toBe(true);
    });
  }
});
