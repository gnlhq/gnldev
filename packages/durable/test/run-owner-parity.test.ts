// PARITY: `runOwnerOf` + `decideRunAccess` replaced the definitions of "does this run exist, and whose
// is it" that the doors and the engine each carried (ADR-0002 point 7). The old definitions are kept
// here VERBATIM (as of 15e10409) and asked the same question on the same fixtures. Where the answers
// differ, the difference must be one this decision made on purpose — always toward closed — and it is
// listed below. A new divergence, or a listed one that disappears, turns this test red.
import { describe, it, expect, afterEach } from 'vitest';
import { InMemoryJournal, runKeys, runIdOfKey, type Journal } from '../src/journal.js';
import { appendLog } from '../src/durable-log.js';
import { served018 } from './store/upgrade/fixture.js';
import { isRealRun } from '../src/retention.js';
import { runOwnerOf, decideRunAccess, claimRunOwner, user, STAFF, UNKNOWN, userIdOf, type Caller } from '../src/run-identity.js';
import { stampFormat } from '../src/format.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';

/** What the replaced definitions read: the 0.18 journal's keys, held as a plain fixture (the journal has no key-value port any more). */
type Old018 = { get<T = unknown>(key: string): Promise<T | undefined> };
const old018 = (entries: Record<string, unknown>, failKey?: string): Old018 => ({
  get: async <T,>(key: string) => {
    if (key === failKey) throw new Error('EIO');
    return entries[key] as T | undefined;
  },
});

type Decision = 'allow' | 'deny' | 'missing';
type Who = 'ayse' | 'mallory' | 'staff';
const AS: Record<Who, Caller> = { ayse: user('ayse'), mallory: user('mallory'), staff: STAFF };

// ── the definitions that were replaced (15e10409) ────────────────────────────────────────────────

/** @gnldev/server `ownershipDenied` + `workflowTraceOf`: its reading, mapped to a decision. */
async function serverGateAtBase(j: Old018, runId: string, who: Who): Promise<Decision> {
  const expected = who === 'staff' ? undefined : AS[who].kind === 'user' ? (AS[who] as { id: string }).id : undefined;
  let input: { resourceId?: string } | undefined;
  try {
    input = await j.get<{ resourceId?: string }>(`${runId}:input`);
    if (!input && ((await j.get(`wfrun:${runId}`)) !== undefined || (await j.get(`${runId}:wf:_input`)) !== undefined)) input = {};
  } catch {
    return 'allow'; // "a reader that cannot serve the entry is not evidence of a mismatch"
  }
  if (!input) return 'missing'; // "the run does not exist yet, and starting it is what this caller is here to do"
  if (!expected) return 'allow'; // staff stating nothing
  if (input.resourceId === expected) return 'allow';
  return 'deny';
}

/** The subject view's `ownerOf` (subject-view.ts): the record's `resourceId`, a failed read is nobody. */
async function viewOwnerAtBase(j: Old018, runId: string): Promise<string | undefined> {
  try { return (await j.get<{ resourceId?: string }>(`${runId}:input`))?.resourceId; } catch { return undefined; }
}

/** The engine's adoption (run.ts): the frozen record's `resourceId`; a read error propagates. */
async function engineOwnerAtBase(j: Old018, runId: string): Promise<string | undefined | 'threw'> {
  try { return (await j.get<{ resourceId?: string }>(runKeys.input(runId)))?.resourceId; } catch { return 'threw'; }
}

// ── fixtures: the four record states ────────────────────────────────────────────────────────────

// PL135. The OLD definitions above read `<runId>:input` and the rows of the run's prefix, so each fixture keeps both
// the state of the run NOW (what `runOwnerOf` reads: the store's `runs` row, B3) and, beside it, the 0.18 shape the
// old definitions read (`old`: the same journal, plus the old key written by hand as a fixture). The old definitions
// stay verbatim; only what they are asked about is built the way each world keeps it.
type Fixture = { now: InMemoryJournal; old: Old018 };

/** The journal whose owner reads fail, as a store that is down would: the store's own connection (it keeps its port); the old side fails its `:input` read. */
async function failing(j: InMemoryJournal, entries: Record<string, unknown>, key: string): Promise<Fixture> {
  const engine = engineOf((await scopeOf(j, 'test')).store) as unknown as { query: (sql: string, p?: readonly unknown[]) => Promise<unknown> };
  const send = engine.query.bind(engine);
  engine.query = async (sql, p) => {
    if (/SELECT r\.owner_kind/.test(sql)) throw new Error('EIO');
    return send(sql, p);
  };
  return { now: j, old: old018(entries, key) };
}
const same = (j: InMemoryJournal, entries: Record<string, unknown>): Fixture => ({ now: j, old: old018(entries) });

/** A 0.18 store written by `write`, upgraded and served by this version (`served018`); the old side reads the 0.18 keys `write` put. */
const served: Array<{ close(): Promise<void> }> = [];
afterEach(async () => { for (const s of served.splice(0)) await s.close().catch(() => undefined); });
async function upgraded(write: (j: Journal & Record<string, any>) => Promise<void>): Promise<Fixture> {
  const entries: Record<string, unknown> = {};
  const w = await served018(async (j) => {
    const recording = new Proxy(j, {
      get(t, p) {
        if (p === 'put') return async (k: string, v: unknown) => { entries[k] = v; return t.put(k, v); };
        const v = Reflect.get(t, p, t);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    await write(recording);
  });
  served.push(w);
  return { now: w.journal as unknown as InMemoryJournal, old: old018(entries) };
}

const FIXTURES: Record<string, () => Promise<Fixture>> = {
  normal: async () => {
    const j = new InMemoryJournal();
    await claimRunOwner(j, 'r', user('ayse'), { prompt: 'x' });
    return same(j, { 'r:input': stampFormat({ at: 1, resourceId: 'ayse', prompt: 'x' }) }); // the 0.18 record the old definitions read
  },
  ownerless: async () => {
    const j = new InMemoryJournal();
    await claimRunOwner(j, 'r', STAFF, { prompt: 'x' });
    return same(j, { 'r:input': stampFormat({ at: 1, ownerKind: 'staff', prompt: 'x' }) });
  },
  'ownerless, before owner kinds were recorded': async () => {
    const j = new InMemoryJournal();
    await claimRunOwner(j, 'r', STAFF, { prompt: 'x' }); // the run's row: staff's (the upgrade writes the same for such a record)
    return same(j, { 'r:input': { _v: 2, at: 1, prompt: 'x' } }); // what persistInput wrote for a staff run at 15e10409
  },
  // Rows with no record: rows-only ids. PL135 review finding 1: the fact kept is 0.18's — such an id is closed to an end
  // user (D2 below, and the "never toward open" check). OWNER DECISION (4 Dec 2026, kararlar-ek.md "orphan data with no
  // store row is closed to staff") and the coordinator's ruling on it: such ids exist only in an upgraded 0.18 store, so
  // the fixture is a 0.18 store written with them and upgraded (`upgraded`); the old definitions read the 0.18 journal.
  'record missing, agent rows present': () => upgraded(async (j) => {
    await j.put(runKeys.model('r', 0), { text: 'STAFF' });
  }),
  'record missing, workflow rows present': () => upgraded(async (j) => {
    await j.put('wfrun:r', { runId: 'r', status: 'suspended' });
    await j.put('r:wf:s', 'draft');
  }),
  unreadable: async () => {
    const j = new InMemoryJournal();
    await claimRunOwner(j, 'r', user('ayse'), { prompt: 'x' });
    return failing(j, { 'r:input': stampFormat({ at: 1, resourceId: 'ayse', prompt: 'x' }) }, 'r:input');
  },
};

/** Every place the new rule answers differently from the old one — each toward closed, each on purpose. */
const DIVERGENCES = new Set([
  // D2: an agent run whose record is gone read as "not started" at the server gate — any end user
  // could start it and become its owner (measured: another user read its output).
  // PL135 review finding 1: kept as the fact (EXPECTED RED until the orphan-data src rule lands, owner decision pending).
  'record missing, agent rows present | ayse | server missing -> deny',
  'record missing, agent rows present | mallory | server missing -> deny',
  // …and so did its staff "restart" answer: the run exists, staff reaches it.
  'record missing, agent rows present | staff | server missing -> allow',
  // The read-error policy: the server gate treated an unreadable owner as "no evidence" and let it through.
  'unreadable | ayse | server allow -> deny',
  'unreadable | mallory | server allow -> deny',
  'unreadable | staff | server allow -> deny',
]);

describe('runOwnerOf agrees with the definitions it replaced (or differs on purpose, toward closed)', () => {
  it('server gate: every fixture x caller', async () => {
    const seen = new Set<string>();
    for (const [name, make] of Object.entries(FIXTURES)) {
      for (const who of Object.keys(AS) as Who[]) {
        const fx = await make();
        const old = await serverGateAtBase(fx.old, 'r', who);
        const now = decideRunAccess(await runOwnerOf(fx.now, 'r'), AS[who]);
        // PL135 review finding 1: the rows-only fixtures are NOT skipped. Their D2 divergence (below) is the fact: an
        // id whose rows exist with no `runs` row must stay closed to an end user. EXPECTED RED until the src rule for
        // orphan data lands (owner decision pending, kararlar-ek.md "mixed-version writers" ruling's pending item:
        // orphan data with no store row is closed to staff, as in 0.18 D-3).
        if (old !== now) {
          seen.add(`${name} | ${who} | server ${old} -> ${now}`);
          // Never toward open: nothing the old rule denied is allowed now.
          expect(old === 'deny' && now !== 'deny', `${name} ${who}`).toBe(false);
        }
      }
    }
    expect([...seen].sort()).toEqual([...DIVERGENCES].sort());
  });

  it('subject view: the owner it reads is the owner runOwnerOf names, in every fixture', async () => {
    for (const [name, make] of Object.entries(FIXTURES)) {
      const fx = await make();
      const old = await viewOwnerAtBase(fx.old, 'r');
      const o = await runOwnerOf(fx.now, 'r');
      const now = o.state === 'owned' ? userIdOf(o.owner) : undefined;
      expect(now, name).toBe(old);
    }
  });

  it('engine adoption: the same owner, and a read error still refuses', async () => {
    for (const [name, make] of Object.entries(FIXTURES)) {
      const fx = await make();
      const old = await engineOwnerAtBase(fx.old, 'r');
      const o = await runOwnerOf(fx.now, 'r');
      if (old === 'threw') expect(o.state, name).toBe('unreadable');
      else expect(o.state === 'owned' ? userIdOf(o.owner) : undefined, name).toBe(old);
    }
  });

  it('isRealRun: the `_v` rule is one rule — a record isRealRun refuses names no owner here', async () => {
    const j = new InMemoryJournal();
    const planted = { resourceId: 'mallory' }; // unstamped: a caller's payload
    await appendLog(j, 'planted', planted, 'input'); // the one way a caller's payload lands under `<ns>:input` through the public API
    await claimRunOwner(j, 'real', user('ayse'), { prompt: 'x' });
    expect(await isRealRun(j, 'planted')).toBe(false);
    expect(runIdOfKey('planted:input', planted)).toBeNull();
    expect(userIdOf(((await runOwnerOf(j, 'planted')) as { owner: Caller }).owner)).toBeUndefined();
    expect(await isRealRun(j, 'real')).toBe(true);
    expect(userIdOf(((await runOwnerOf(j, 'real')) as { owner: Caller }).owner)).toBe('ayse');
    // Both ask the journal for the same key, once; neither needs the other.
    // RULED (kararlar-ek.md PL98c: `_v` is dropped; B3 closing difference (1)): the planted payload is no `runs` row, so
    // the id is no run: `missing` (it read as staff's, so `deny`, while the record was the owner).
    expect(decideRunAccess(await runOwnerOf(j, 'planted'), UNKNOWN)).toBe('missing');
  });
});
