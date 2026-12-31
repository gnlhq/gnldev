// mod3 k1 — "a process bound to a store runs one recovery loop over every organization, whether or not a
// request ever reached it". Two real processes on one real database (a schema / database / file per scenario):
//   T1 (A6)        A executes a run and is SIGKILLed; B was built and served nothing.   [every store]
//   T2 (A6 org)    A executes a run in org Y and is SIGKILLed; B serves one request in org X only.
//   T3 (drain)     A executes a run and drains (releases it); B was built and served nothing.
//   T4 (door)      B is a createRestApi server, built and never called.
// T0, T2, T3, T4 run on Postgres; T1 runs on Sqlite, libSQL, Postgres, MySQL and MongoDB.
//   T1d (MongoDB)  A is killed inside the transaction of its tool call's claim.
// Where A dies is controlled: the test kills A once its tool call's claim is `running` and names A (inside the
// tool), except for the drain scenario (A leaves by itself) and T1d (A dies in the claim's own transaction).
// Pass: B continues the run — its execution record is held by someone other than A (running) or has been
// given back by B (parked) — within 15 s, and B reaches the ending that is right for where A died
// (`expectRightEnding`): the tool's body ran exactly once, or nobody can tell and a human is asked.
// K1_START=1: the B process calls `start()` on its root registry when the registry has one.
import { describe, it, expect, afterAll } from 'vitest';
import { scopeOf } from '../../dist/store-scope.js';

/** The executor's records on the store (the dist build the child processes use), as plain objects. */
const execRecordsOf = async (journal: object) => {
  const sc = await scopeOf(journal, 'k1-takeover');
  return (await sc.store.reads.readExecutions({ via: sc.at.via })).map((r) => ({ runId: r.runId, status: r.execStatus as string, owner: (r.holderProcessId ?? r.lastHolder) ?? undefined }));
};
import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { kinds, freshDatabase, openStore, type Conn, type Kind } from './stores.js';
import { distMods } from './dist-mods.js';
import { createGnl, readRunOutcome, readRunEvents, withOrg } from '@gnldev/durable';
import { streamingModel } from '../detached/models.js';
import { tool } from 'ai';
import { z } from 'zod';

const here = dirname(fileURLToPath(import.meta.url));
const require_ = createRequire(import.meta.url);
const tsxLoader = join(dirname(require_.resolve('tsx/package.json')), 'dist', 'loader.mjs');
const START = process.env.K1_START === '1';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ends: Array<() => unknown> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); }, 120_000);

function proc(cfg: object): ChildProcess {
  const file = (cfg as any).server ? join(here, '..', '..', '..', 'server', 'test', 'mod3-k1', 'k1-server-node.ts') : join(here, 'fixtures', 'k1-node.ts');
  const p = spawn(process.execPath, ['--import', tsxLoader, file, JSON.stringify(cfg)], { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  p.stderr!.on('data', (d) => { err += String(d); });
  ends.push(() => { try { p.kill('SIGKILL'); } catch { /* gone */ } });
  (p as any).err = () => err;
  return p;
}
const read = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8') : '');
async function waitFile(f: string, ms = 20_000) {
  for (let i = 0; i < ms / 50; i++) { if (existsSync(f)) return; await sleep(50); }
  throw new Error(`timeout waiting for ${f}`);
}

/** Ms from `t0` until B's log shows the run's record held by someone other than A, or given back by B (parked); -1: never. */
async function takenOverWithin(dir: string, runId: string, aOwner: string, t0: number, ms: number): Promise<number> {
  for (let i = 0; i < ms / 100; i++) {
    const lines = read(join(dir, 'B.log')).trim().split('\n').filter((l) => l.includes(' exec ') && l.includes(runId));
    for (const l of lines) {
      const [at, , , status, owner] = l.split(' ');
      if (Number(at) >= t0 && owner !== aOwner && (status === 'running' || status === 'parked')) return Number(at) - t0;
    }
    await sleep(100);
  }
  return -1;
}

const SCENARIOS = [
  { name: 'T0 control: B served one root request', kinds: ['postgres'], a: {}, b: { trigger: true } },
  { name: 'T1 A6: B served nothing', kinds: ['sqlite', 'libsql', 'postgres', 'mysql', 'mongo'], a: {}, b: {} },
  { name: 'T2 A6-org: run in org Y, B served one request in org X', kinds: ['postgres'], a: { org: 'orgY' }, b: { orgReq: 'orgX', trigger: true } },
  { name: 'T3 drain: A drains, B served nothing', kinds: ['postgres'], a: { drain: true }, b: {} },
  { name: 'T4 door: B is a createRestApi server that served nothing', kinds: ['postgres'], a: {}, b: { server: true } },
] as const;

/** The journal a run is read through: the organization's own view for a run that lives in one, the root's otherwise. */
const viewOf = (storage: any, org?: string): any => (org ? withOrg(storage.runs, org) : storage.runs);

/** The run's ending as the store holds it (one row per run), read in `org`'s view or the root's; undefined while it has none. */
async function outcomeOf(conn: Conn, runId: string, org?: string): Promise<any> {
  const storage = openStore(distMods, conn);
  try { return await readRunOutcome(viewOf(storage, org) as never, runId).catch(() => undefined); } finally { await storage.close(); }
}

/** The run's one tool call as the store's row holds it (its state and the process that holds it), or undefined. */
async function claimOf(storage: any, runId: string, org?: string): Promise<any> {
  const sc = await scopeOf(viewOf(storage, org), 'k1-takeover');
  return (await sc.store.toolCalls.listRunCalls({ ...sc.at, runId } as never))[0];
}

/** B's decision: the run's `outcome` row once it says `completed` or B has parked the run; 20 s to reach either. */
async function bDecided(conn: Conn, dir: string, runId: string, org?: string): Promise<any> {
  let outcome: any;
  for (let i = 0; i < 200; i++) {
    outcome = await outcomeOf(conn, runId, org);
    if (outcome?.status === 'completed' || lastExec(dir, runId) === 'parked') break;
    await sleep(100);
  }
  return outcome;
}
const lastExec = (dir: string, runId: string) => read(join(dir, 'B.log')).trim().split('\n').filter((l) => l.includes(' exec ') && l.includes(runId)).pop()?.split(' ')[3];

/** Waits (20 s) until A's tool call's claim is `running` and names A: A is inside the tool, its effect may have landed. */
async function waitClaimedByA(storage: any, runId: string, aOwner: string, org?: string): Promise<void> {
  for (let i = 0; i < 400; i++) {
    const c = await claimOf(storage, runId, org);
    if (c?.state === 'running' && c?.processId === aOwner) return;
    await sleep(50);
  }
  throw new Error(`timeout waiting for A's claim on ${runId}`);
}

/** Waits (10 s) until A's tool body has appended `effect A`: the claim turns `running` a moment before the body starts. */
async function waitEffectA(dir: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (read(join(dir, 'effects')).split('\n').includes('effect A')) return;
    await sleep(20);
  }
  throw new Error(`timeout waiting for \`effect A\` in ${dir}/effects`);
}

/**
 * THE ENDING THAT IS RIGHT FOR WHERE A DIED, read from what the run left. `effects` is every body that
 * started, in either process. `arm` is the arm the scenario's kill places the run in; `undefined` accepts either:
 *   - 'completed': the body ran exactly once — B's, or A's when A settled the call before it died;
 *   - 'in-doubt': A died inside the tool, so B gave the record back because nobody can tell whether the effect
 *     happened — the claim is A's and still `running`, the run waits on the outcome question (`waiting-outcome`,
 *     outcome_unknown), and B ran no body (the only effect is A's).
 * Nothing else passes: a record B holds and never moves, a failure, a body run twice.
 */
async function expectRightEnding(conn: Conn, dir: string, runId: string, aOwner: string, name: string, outcome: any, arm?: 'completed' | 'in-doubt', org?: string) {
  const storage = openStore(distMods, conn);
  try {
    const claim: any = await claimOf(storage, runId, org);
    expect(claim, 'the run has its tool call row').toBeDefined();
    const completed = outcome?.status === 'completed';
    // The outcome row is written a moment before the run's last status event.
    let ending = await lastStatus(viewOf(storage, org), runId);
    for (let i = 0; completed && ending?.state !== 'completed' && i < 50; i++) { await sleep(100); ending = await lastStatus(viewOf(storage, org), runId); }
    const effects = read(join(dir, 'effects')).trim().split('\n').filter(Boolean);
    console.log(`[k1] ${name}: completed=${completed} last exec=${lastExec(dir, runId)} claim=${claim?.state} ending=${ending?.state} code=${ending?.error?.code} effects=${JSON.stringify(effects)}`);
    if (arm) expect(completed ? 'completed' : 'in-doubt').toBe(arm);
    if (completed) {
      expect(claim?.state).toBe('succeeded');
      expect(ending?.state).toBe('completed');
      expect(effects.length).toBe(1);
    } else {
      expect(lastExec(dir, runId)).toBe('parked');
      expect(claim?.state).toBe('running');
      expect(claim?.processId).toBe(aOwner);
      expect(ending?.state).toBe('waiting-outcome');
      expect(ending?.error?.code).toBe('outcome_unknown');
      expect(effects).toEqual(['effect A']);
    }
  } finally { await storage.close(); }
}

for (const kind of kinds()) {
  describe(`k1 takeover by a process no request reached — ${kind}`, () => {
    for (const sc of SCENARIOS.filter((x) => (x.kinds as readonly Kind[]).includes(kind))) {
      it(sc.name, async () => {
        const fresh = await freshDatabase(kind, 'takeover');
        ends.push(() => fresh.dispose());
        const conn = fresh.conn;
        const dir = mkdtempSync(join(tmpdir(), 'k1t-'));
        ends.push(() => rmSync(dir, { recursive: true, force: true })); // runs after the processes' kills (ends run in reverse)
        const runId = `k1-${Math.random().toString(36).slice(2, 8)}`;
        // B first (built, idle), so the A run is born while B already exists.
        const B = proc({ role: 'B', conn, runId, dir, start: START, ...sc.b });
        await waitFile(join(dir, 'B.pid'));
        await sleep(1500);
        // The watcher's own connection, opened and read once BEFORE A starts: its first read takes seconds (the store's lazy open),
        // longer than A's tool call stays `running`.
        const watch = openStore(distMods, conn);
        ends.push(() => watch.close());
        await claimOf(watch, runId, (sc.a as any).org);
        const A = proc({ role: 'A', conn, runId, dir, holdTool: !(sc.a as any).drain, ...sc.a });
        await waitFile(join(dir, 'a.owner'));
        const aOwner = read(join(dir, 'a.owner'));
        if ((sc.b as any).trigger) writeFileSync(join(dir, 'trigger'), '1');
        const t0 = Date.now();
        if ((sc.a as any).drain) writeFileSync(join(dir, 'drain'), '1');
        else {
          await waitClaimedByA(watch, runId, aOwner, (sc.a as any).org);
          await waitEffectA(dir); // the claim shows before the body appends its effect; killing earlier leaves effects=[]
          A.kill('SIGKILL');
        }
        const ms = await takenOverWithin(dir, runId, aOwner, t0, 15_000);
        console.log(`[k1] ${kind} ${sc.name}: taken over after ${ms} ms (start=${START}) dir=${dir}\n  B.err=${(B as any).err().slice(0, 300)}\n  A.err=${(A as any).err().slice(0, 300)}`);
        expect(ms).toBeGreaterThanOrEqual(0);
        // The run is continued by B: to its end, in its own organization's keys (never the root's) — or, when A
        // died inside a tool call whose result nobody can tell, given back by B (parked: the call is in doubt,
        // and only an answer can move it). Either way B decided; a record B holds and never moves fails here.
        const org = (sc.a as any).org as string | undefined;
        const outcome = await bDecided(conn, dir, runId, org);
        expect(outcome, 'the run has its ending row').toBeDefined();
        await expectRightEnding(conn, dir, runId, aOwner, `${kind} ${sc.name}`, outcome, (sc.a as any).drain ? undefined : 'in-doubt', org);
        // ... in its own organization's rows, never the root's.
        if (org) expect(await outcomeOf(conn, runId, undefined)).toBeUndefined();
      }, 90_000);
    }
  });
}

// T1d: A's kill is placed. A is killed inside the transaction of its claim, the run's document written and
// nothing committed. The server keeps that transaction open with no connection under it, up to its lifetime
// (60 s, measured 72–84 s until a write got through), and every write on those documents conflicts with it:
// B took the run over and stood at its tool call, then failed the claim at the store's 60 s budget.
// The claim was never committed, so nothing ran: B runs the body, once, and completes — within the window.
describe.skipIf(!kinds().includes('mongo'))('k1 takeover of a process killed inside a transaction — mongo', () => {
  it('T1d: B is not held by the transaction A left open', async () => {
    // A database of its own: T1's B, alive to the end of this file, sweeps the one T1 ran on.
    const fresh = await freshDatabase('mongo', 'takeoverTx');
    ends.push(() => fresh.dispose());
    const conn = fresh.conn;
    const dir = mkdtempSync(join(tmpdir(), 'k1t-'));
    ends.push(() => rmSync(dir, { recursive: true, force: true })); // runs after the processes' kills (ends run in reverse)
    const runId = `k1-${Math.random().toString(36).slice(2, 8)}`;
    const B = proc({ role: 'B', conn, runId, dir });
    await waitFile(join(dir, 'B.pid'));
    await sleep(1500);
    const A = proc({ role: 'A', conn, runId, dir, dieInClaim: true });
    await waitFile(join(dir, 'a.owner'));
    const aOwner = read(join(dir, 'a.owner'));
    for (let i = 0; i < 400 && A.exitCode === null && A.signalCode === null; i++) await sleep(50);
    expect(A.signalCode).toBe('SIGKILL');
    const outcome = await bDecided(conn, dir, runId);
    console.log(`[k1] T1d: outcome ${JSON.stringify(outcome)} B.err=${(B as any).err().slice(-300)}`);
    expect(outcome, 'the run has its ending row').toBeDefined();
    expect(outcome.status).toBe('completed');
    await expectRightEnding(conn, dir, runId, aOwner, 'mongo T1d', outcome, 'completed');
    expect(read(join(dir, 'effects')).trim()).toBe('effect B');
  }, 120_000);
});

// T1 in one process (Sqlite): B is THIS process — a registry built on the file and never called, in the test's
// own process — and A, the only child, is killed mid-run.
//
// WHERE A DIES DECIDES WHICH ENDING IS RIGHT, and the kill moment is not controlled: A reports its owner as soon
// as its execution record is `running`, and its tool (1.5 s in A) may or may not have claimed its call by then.
//   - killed before the tool's claim → B runs the whole run itself → `completed`.
//   - killed inside the tool (its claim `running`, naming A) → nobody can tell whether the side effect happened;
//     B, the crash ladder's reader, must NOT run it again: it parks the run on the outcome question
//     (`waiting-outcome`, outcome_unknown on that call). Expecting `completed` there would be
//     expecting the tool to run twice.
// Measured before this predicate (10 runs, Sqlite): 5 red, every red the second case — record parked by B,
// ending side_effect_retry_blocked on call-1 whose claim named A. T1c pins the second case deterministically.
/** The data of the run's last `status` event, read through the store's event log. */
async function lastStatus(journal: any, runId: string): Promise<any> {
  const events = await readRunEvents(journal, runId, 0, 100_000);
  for (let i = events.length - 1; i >= 0; i--) if (events[i]!.kind === 'status') return events[i]!.data;
  return undefined;
}

/**
 * A in a child, B = a registry in this process. `insideTool`: A's tool stays in its body until killed, and the kill waits
 * (20 s, else the setup failed) for A's claim to be `running` and name A. Otherwise A is killed at once, wherever it is.
 * What B decided.
 */
async function oneProcessTakeover(insideTool: boolean) {
  const fresh = await freshDatabase('sqlite', 'takeover');
  ends.push(() => fresh.dispose());
  const conn = fresh.conn;
  const dir = mkdtempSync(join(tmpdir(), 'k1t-'));
  ends.push(() => rmSync(dir, { recursive: true, force: true })); // runs after the processes' kills (ends run in reverse)
  const runId = `k1-${Math.random().toString(36).slice(2, 8)}`;
  const storage = openStore(distMods, conn);
  ends.push(() => storage.close());
  let bRan = 0;
  const slow = tool({ description: 'slow', inputSchema: z.object({ n: z.number() }), execute: async () => { bRan++; return 'ok'; } }) as any;
  const model = streamingModel({ words: Array.from({ length: 20 }, (_, i) => `w${i} `), gapMs: 50, tool: { name: 'slow', input: { n: 1 } } });
  createGnl({ storage, agents: { a: { model, tools: { slow } } }, detached: { sweepMs: 300, pollMs: 100 } } as any);
  await sleep(1500);
  const A = proc({ role: 'A', conn, runId, dir, holdTool: insideTool });
  await waitFile(join(dir, 'a.owner'));
  const aOwner = read(join(dir, 'a.owner'));
  if (insideTool) await waitClaimedByA(storage, runId, aOwner);
  const gone = new Promise<void>((r) => { if (A.exitCode !== null || A.signalCode !== null) r(); else A.once('exit', () => r()); });
  A.kill('SIGKILL');
  await gone;
  // The call's claim as A left it: `running` and naming A means A died inside the tool. B leaves such a claim as it is.
  const claim: any = await claimOf(storage, runId);
  const diedInTool = claim?.state === 'running' && claim?.processId === aOwner;
  let heldByOther = false;
  let exec: any;
  let outcome: any;
  for (let i = 0; i < 200; i++) {
    for (const rec of await execRecordsOf(storage.runs)) {
      if (rec.runId === runId) exec = rec;
      if (rec.runId === runId && rec.owner !== aOwner && (rec.status === 'running' || rec.status === 'parked')) heldByOther = true;
    }
    // The run's ending is the store's (one row per run): read through the store, not a `<run>:outcome` journal key.
    outcome = await readRunOutcome(storage.runs as never, runId).catch(() => undefined);
    if (outcome?.status === 'completed') break;
    if (exec?.status === 'parked' && exec.owner !== aOwner) break;
    await sleep(100);
  }
  // A's body counted where it ran: the claim read above may already be B's, when the read comes late.
  const aRan = read(join(dir, 'effects')).split('\n').filter(Boolean).length;
  return { aOwner, claim: claim?.state as string | undefined, diedInTool, heldByOther, exec, outcome, ending: await lastStatus(storage.runs, runId), aRan, bRan };
}

describe.skipIf(!kinds().includes('sqlite'))('k1 takeover by this very process — sqlite', () => {
  it('T1b A6: a registry built here and never called continues the run of a killed process', async () => {
    const r = await oneProcessTakeover(false);
    console.log(`[k1] T1b: claim=${r.claim} diedInTool=${r.diedInTool} exec=${r.exec?.status ?? 'gone'} outcome=${r.outcome?.status} ending=${r.ending?.state} aRan=${r.aRan} bRan=${r.bRan}`);
    expect(r.heldByOther).toBe(true);
    if (!r.diedInTool) {
      // No claim yet: B runs the tool. A claim A settled before dying: B replays it. Either way, once.
      expect(r.outcome?.status).toBe('completed');
      expect(r.aRan + r.bRan).toBe(1);
    } else {
      expect(r.exec?.status).toBe('parked');
      expect(r.exec?.owner).not.toBe(r.aOwner);
      expect(r.ending?.state).toBe('waiting-outcome');
      expect(r.ending?.error?.code).toBe('outcome_unknown');
      expect(r.bRan).toBe(0);
    }
  }, 90_000);

  it('T1c A6: A killed INSIDE its tool — B takes the run over and parks it on the outcome question, never runs the tool again', async () => {
    const r = await oneProcessTakeover(true);
    expect(r.diedInTool).toBe(true);
    expect(r.heldByOther).toBe(true);
    expect(r.exec?.status).toBe('parked');
    expect(r.exec?.owner).not.toBe(r.aOwner);
    // Parked on the outcome question (did the effect happen?), which an approval does not answer.
    expect(r.ending?.state).toBe('waiting-outcome');
    expect(r.ending?.error?.code).toBe('outcome_unknown');
    expect(r.outcome?.status).not.toBe('completed');
    expect(r.bRan).toBe(0);
  }, 90_000);
});
