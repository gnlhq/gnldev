// A turn a worker appends to its thread in the moment its run is being erased is taken back by the worker.
//
// The fence (durable's erasure-fence.ts) is read before the turn's messages go into the thread. An erasure
// that lands after that read and before the append — the person's thread deleted, the run fenced — used to
// find the messages written back afterwards: the user's prompt and the answer, with the IBAN, under the
// deleted thread's id. The worker settled its own run away, so `subjectRuns` answered `[]` and a second
// `eraseSubject` deleted 0 rows: nothing named the turn any more (measured on InMemory, Sqlite and Postgres,
// BasicMemory and AgentMemory — c-erasure CE-2).
//
// The rule: a write of a deleted run's worker is the worker's to take back. Every append is named by the
// run's marker (`mem-appended:<runId>`, `mem-user-appended:<runId>`), and the settle that reads the fence
// after the worker's last write retracts those batches (`Memory.retract`).
//
// Siblings: the write-ahead of the user's message (erased before the model is even called), and an
// organization's deletion in the same window (the next tenant of the id reads nothing).
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import {
  InMemoryStorage, BasicMemory, runDurable, eraseSubject, subjectRuns, toJournal, withOrg, withOrgStorage, purgeOrganization, type Storage,
} from '@gnldev/durable';
// The same copy of durable the engine functions above come from: an organization's deletion clears its budget limits through the store's port.
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { memoryPreset } from '../src/index.js';
import { registerOrganizationOnStore } from '@gnldev/durable';
import { dumpStoreTables } from './store-rows.js';

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;
const PG_URL = process.env.GNL_PG_URL;
const ends: Array<() => Promise<unknown> | unknown> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });
let admin: pg.Client | undefined;
let seq = 0;

/** A store, and every row it holds as text — every table, every value — to look for what must be gone. */
async function make(kind: string): Promise<{ s: Storage; rows: () => Promise<string[]> }> {
  if (kind === 'InMemory') {
    const s = new InMemoryStorage();
    return { s, rows: async () => (await dumpStoreTables(s)).map(([t, r]) => `${t} :: ${r}`) };
  }
  if (kind === 'Sqlite') {
    const dir = mkdtempSync(join(tmpdir(), 'gnl-turn-taken-back-'));
    const s = new SqliteStorage(join(dir, 'w.db'));
    ends.push(() => { s.close?.(); rmSync(dir, { recursive: true, force: true }); });
    return { s: s as unknown as Storage, rows: async () => (await dumpStoreTables(s)).map(([t, r]) => `${t} :: ${r}`) };
  }
  if (!admin) { admin = new pg.Client({ connectionString: PG_URL }); await admin.connect(); ends.unshift(() => admin!.end()); }
  const name = `cpc_turn_back_${process.pid}_${Date.now().toString(36)}_${seq++}`;
  await admin.query(`CREATE DATABASE ${name}`);
  const u = new URL(PG_URL!); u.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: u.toString(), max: 4 });
  pool.on('error', () => {});
  const s = new PostgresStorage({ pool });
  await s.init();
  ends.push(async () => { await s.close?.().catch(() => {}); await admin!.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); });
  return {
    s: s as unknown as Storage,
    rows: async () => {
      const out: string[] = [];
      for (const t of (await pool.query('SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()')).rows) {
        for (const r of (await pool.query(`SELECT * FROM ${t.table_name}`)).rows) out.push(`${t.table_name} :: ${JSON.stringify(r)}`);
      }
      return out;
    },
  };
}

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
const textModel = (txt: string, onReturn?: () => void | Promise<void>): any => ({
  specificationVersion: 'v4', provider: 'mock', modelId: 'm', supportedUrls: {},
  doGenerate: async () => { const r = { content: [{ type: 'text', text: txt }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }; await onReturn?.(); return r; },
});

/**
 * The worker between its last read and the write of its turn: the MODEL's reply is held at its return. A store-kept
 * memory's turn is written by the run in the store's own transaction (the fence read and the rows are one transaction,
 * so there is no memory call to hold between them); what an erasure racing it must find is the same: the worker has read
 * everything and not yet written, and its write is refused or taken back.
 */
function holdingModel() {
  const reached = gate();
  const release = gate();
  return { hold: async () => { reached.open(); await release.p; }, reached: reached.p, release: release.open };
}

/**
 * A memory whose next read of the thread's history (once armed) returns late — the worker is past its admission and before its
 * write-ahead of the user's message (a store-kept memory's write-ahead is the store's transaction, not a memory call).
 */
function holdingMemory<M extends object>(inner: M) {
  let armed = false;
  const reached = gate();
  const release = gate();
  const m = new Proxy(inner, {
    get(t, p) {
      const v = (t as any)[p];
      if ((p === 'loadContext' || p === 'getMessages') && typeof v === 'function') {
        return async (...a: unknown[]) => {
          const out = await v.apply(t, a);
          // Held AFTER the read: the memory has done what it does on a turn's arrival (a thread row, its title); the
          // erasure lands between that and the write-ahead.
          if (armed) { armed = false; reached.open(); await release.p; }
          return out;
        };
      }
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  return { m, arm: () => { armed = true; }, reached: reached.p, release: release.open };
}

const KINDS = ['InMemory', 'Sqlite', ...(PG_URL ? ['Postgres'] : [])];
const MEMS = ['BasicMemory', 'AgentMemory'] as const;
const memoryOf = (kind: (typeof MEMS)[number], s: Storage) => (kind === 'BasicMemory' ? new BasicMemory(toJournal(s.runs)) : memoryPreset(s as any, 'chat'));

describe.each(KINDS)('a turn appended as its run is erased — %s', (kind) => {
  for (const memKind of MEMS) {
    it(`${memKind}: erased after the worker's last read and before its turn is written — the worker takes the turn back; nothing of her stays`, async () => {
      const { s, rows } = await make(kind);
      const J = toJournal(s.runs);
      const id = Math.random().toString(36).slice(2, 8);
      const who = `ayse-${id}`, thread = `T-${id}`, secret = `IBAN-SECRET-${id}`;
      const inner: any = memoryOf(memKind, s);
      await runDurable({ runId: `r1-${id}`, journal: J, model: textModel('hello'), memory: inner, prompt: 'first turn', threadId: thread, resourceId: who } as any);
      const h = holdingModel();
      const run = runDurable({ runId: `r2-${id}`, journal: J, model: textModel(`your IBAN is ${secret}`, h.hold), memory: inner, prompt: `mine is ${secret}`, threadId: thread, resourceId: who } as any)
        .then((v) => ({ ok: v }), (e: unknown) => ({ err: e }));
      await h.reached;
      expect((await rows()).filter((x) => x.includes(who)).length, 'her rows existed before the erasure').toBeGreaterThan(0);
      await eraseSubject(s, who);
      h.release();
      const out: any = await run;
      expect(out.err?.name).toBe('RunErasedError');
      expect((await rows()).filter((x) => x.includes(secret) || x.includes(who))).toEqual([]);
      expect(await subjectRuns(s, who)).toEqual([]);
      expect((await inner.getMessages(thread)).length).toBe(0);
    }, 120_000);

    it(`${memKind} sibling: erased while the user's message is being written ahead — taken back before the model is called`, async () => {
      const { s, rows } = await make(kind);
      const J = toJournal(s.runs);
      const id = Math.random().toString(36).slice(2, 8);
      const who = `ayse-${id}`, thread = `T-${id}`, secret = `IBAN-SECRET-${id}`;
      const inner: any = memoryOf(memKind, s);
      await runDurable({ runId: `r1-${id}`, journal: J, model: textModel('hello'), memory: inner, prompt: 'first turn', threadId: thread, resourceId: who } as any);
      const h = holdingMemory(inner);
      h.arm(); // the first read of the next turn: the worker is before its write-ahead of the prompt
      let modelCalls = 0;
      const model = textModel(`your IBAN is ${secret}`, () => { modelCalls++; });
      const run = runDurable({ runId: `r2-${id}`, journal: J, model, memory: h.m, prompt: `mine is ${secret}`, threadId: thread, resourceId: who } as any)
        .then((v) => ({ ok: v }), (e: unknown) => ({ err: e }));
      await h.reached;
      await eraseSubject(s, who);
      h.release();
      const out: any = await run;
      expect(out.err?.name).toBe('RunErasedError');
      if (memKind === 'BasicMemory') expect(modelCalls).toBe(0);
      expect((await rows()).filter((x) => x.includes(secret) || x.includes(who))).toEqual([]);
    }, 120_000);

    it(`${memKind} sibling: the organization is deleted in that window — the next tenant of the id reads nothing`, async () => {
      const { s, rows } = await make(kind);
      const id = Math.random().toString(36).slice(2, 8);
      const who = `ayse-${id}`, thread = `T-${id}`, secret = `IBAN-SECRET-${id}`;
      const org = `acme${id}`;
      await registerOrganizationOnStore(toJournal(s.runs), org);
      const view = withOrgStorage(s, org);
      // The run's journal through `withOrg`, which says which organization it is in: the worker reads its
      // organization's purge marker through it. (`toJournal(withOrgStorage(…).runs)` does not say so —
      // reported separately, not this file's to change.)
      const J = withOrg(toJournal(s.runs), org);
      const inner: any = memKind === 'BasicMemory' ? new BasicMemory(J) : memoryPreset(view as any, 'chat');
      const h = holdingModel();
      const run = runDurable({ runId: `r-${id}`, journal: J, model: textModel(`your IBAN is ${secret}`, h.hold), memory: inner, prompt: `mine is ${secret}`, threadId: thread, resourceId: who } as any)
        .then((v) => ({ ok: v }), (e: unknown) => ({ err: e }));
      await h.reached;
      expect((await rows()).filter((x) => x.includes(org)).length, 'the organization had rows before its deletion').toBeGreaterThan(0);
      await purgeOrganization(s, org);
      h.release();
      const out: any = await run;
      expect(out.err?.name).toBe('RunErasedError');
      expect((await rows()).filter((x) => x.includes(secret) || x.includes(who))).toEqual([]);
      // Nothing of the run in the purged partition — no fence either (the counters/aggregates carry no content and no org id).
      // The organization registry row (status 'purged') is the purge's own marker, not content.
      expect((await rows()).filter((x) => x.includes(org) && !/^gnl_organizations(#\d+)? :: /.test(x)), 'no row but the purge marker names the deleted organization').toEqual([]);
      await registerOrganizationOnStore(toJournal(s.runs), org);
      const next: any = memKind === 'BasicMemory' ? new BasicMemory(withOrg(toJournal(s.runs), org)) : memoryPreset(withOrgStorage(s, org) as any, 'chat');
      expect((await next.getMessages(thread)).length).toBe(0);
    }, 120_000);
  }
});
