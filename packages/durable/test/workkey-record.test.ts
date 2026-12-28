// Package #2 of `docs/RUNID-WORKKEY-HEYET-KARARI.md`: the journal learns to CARRY a workKey.
//
// Package #1 minted the identity (`workDigest`/`derivedRunId`) and reserved the `run1_`/`#` space.
// Nothing derived a runId from a workKey then and nothing does now — no call path ACCEPTS one yet
// (that is package #3, the registry gate). What this package buys is the storage side of §1: the
// declared name is "a first-class, queryable field in the `:input` record", so the moment the gate
// opens there is already somewhere to put the answer and a way to ask for it back.
//
// Three properties are pinned here, and each one is a promise the later packages will lean on:
//
//   (a) THE FIELD SURVIVES THE ROUND TRIP, on every adapter. `RunSummary.workKey` is derived the same
//       way `agent`/`resourceId` are — out of the invisible `:input` entry, inside the read the
//       adapter already does — and the in-memory, SQLite and Postgres paths derive it by three
//       genuinely different mechanisms. Only a shared test proves they agree (the resourceId
//       conformance case says the same thing, for the same reason).
//
//   (b) FIRST WRITER WINS. `:input` is claim-shaped: the run's name is fixed by whoever started it.
//       A second call cannot rename the work under an id that already exists — that is the same
//       first-wins rule threadId/agent/resourceId/actor already live under, and package #3's
//       conflict axes are only meaningful if the recorded name is stable.
//
//   (c) THE TOMBSTONE KEEPS A HASH, NEVER THE TEXT (§10.3). A swept run leaves the store's `run_tombstones` row (keyed by a digest of the run id)
//       behind, and that marker outlives the erasure — it is kept indefinitely unless the sweep is
//       given a `tombstoneTtlMs`. Writing the workKey into it would mean a deletion that keeps the
//       caller's business string forever, which is the one thing a deletion may not do. The hash is
//       enough for the diagnosis it exists for, and `run_swept` reflects the workKey from the
//       REQUEST rather than from storage (packages #3/#5 — not this file).
import { describe, it, expect, afterAll } from 'vitest';
import { createHash } from 'node:crypto';
import {
  InMemoryJournal, InMemoryStorage, sweepRuns, purgeRun, purgeResource,
  toJournal, workKeyHash,
} from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { seedModelStep, readTombstoneOnStore } from './store-seed.js';
import { age } from './store/cancel/fixture.js';
import { rowOf } from './store/admission/fixture.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { claimRunOwner, user } from '../src/run-identity.js';
import { runDurable } from '../src/run.js';
import { freshPostgresDatabase } from './real-backends.js';
import { createMockModel, finalTextResult } from './mock.js';
import type { Storage } from '../src/index.js';

const HOUR = 60 * 60 * 1000;
const model = () => createMockModel(async () => finalTextResult('bitti'));

/** The work key and scope a run was admitted with, as the store keeps them (the run's `run_details` row), or undefined when the run has no row. */
async function workOf(journal: object, runId: string) {
  const s = await scopeOf(journal, 'workkey-record.test');
  return rowOf(s.store, 'run_details', { org_id: s.at.orgId ?? '', run_id: runId }, { work_key: 'text', work_scope: 'text', work_scope_kind: 'text' });
}
/** What a caller declares: a work key with its hash and scope, as admission's details carry them. */
const declared = (key: string, scope: { kind: 'resource' | 'org'; value: string }) => ({
  workKey: key, workKeyHash: createHash('sha256').update(key).digest('hex'), workScope: scope.value, workScopeKind: scope.kind,
});

describe('workKey — the record (package #2)', () => {
  it('persistInput freezes workKey + workScope into `:input`, and listRunsPaged finds the run by it', async () => {
    const journal = new InMemoryJournal();
    await runDurable({
      journal, runId: 'wk-1', model: model(), prompt: 'fatura kes',
      agentName: 'muhasebe', workKey: 'invoice-4471', workScope: { kind: 'resource', value: 'u-ayse' },
      resourceId: 'u-ayse',
    } as never);
    // The declaration is frozen with the run, on the store: the key, and the scope's value and kind.
    expect(await workOf(journal, 'wk-1')).toMatchObject({ work_key: 'invoice-4471', work_scope: 'u-ayse', work_scope_kind: 'resource' });

    const page = await journal.listRunsPaged({ workKey: 'invoice-4471' });
    expect(page.items.map((r) => r.runId)).toEqual(['wk-1']);
    expect(page.items[0]!.workKey).toBe('invoice-4471');
    // …and the filter is an EXACT match, not a prefix (`invoice-4` must not answer for `invoice-4471`).
    expect((await journal.listRunsPaged({ workKey: 'invoice-4' })).items).toEqual([]);
  });

  it('a run started without a workKey has NO such field — absent, not empty', async () => {
    // The `...(x ? {x} : {})` spelling matters to every reader that asks `'workKey' in record`:
    // an explicit `undefined` would answer yes and turn "this caller never declared a name" into
    // "this caller declared nothing", which are different facts about the same run.
    const journal = new InMemoryJournal();
    await runDurable({ journal, runId: 'wk-plain', model: model(), prompt: 'selam' } as never);
    // Absent on the store: the run's details carry NULL, never an empty string.
    expect(await workOf(journal, 'wk-plain')).toMatchObject({ work_key: null, work_scope: null, work_scope_kind: null });
    const page = await journal.listRunsPaged();
    expect(page.items.find((r) => r.runId === 'wk-plain')!.workKey).toBeUndefined();
  });

  it('FIRST WRITER WINS: a second call cannot rename the work under an existing runId', async () => {
    const journal = new InMemoryJournal();
    const base = { journal, runId: 'wk-first', model: model(), prompt: 'aynı iş', agentName: 'muhasebe' };
    await runDurable({ ...base, workKey: 'invoice-4471' } as never);
    await runDurable({ ...base, workKey: 'invoice-9999' } as never);
    expect((await workOf(journal, 'wk-first'))?.work_key).toBe('invoice-4471');
    expect((await journal.listRunsPaged({ workKey: 'invoice-9999' })).items).toEqual([]);
  });

  it('claimRunOwner carries it too — the workflow/batch/network doors are not second-class', async () => {
    // Those three paths never call `run()`, so `claimRunOwner` is the only writer of their
    // `:input`. A workKey that only the agent door could record would make "the same job" a concept
    // half the engine cannot express.
    const journal = new InMemoryJournal();
    await claimRunOwner(journal, 'wf-mutabakat', user('u-ayse'), {
      at: Date.now(), workflow: 'gece-mutabakati',
      workKey: 'recon-2026-09-12', workScope: { kind: 'org', value: '~deployment' },
    });
    expect(await workOf(journal, 'wf-mutabakat')).toMatchObject({ work_key: 'recon-2026-09-12', work_scope: '~deployment', work_scope_kind: 'org' });
    expect((await journal.listRunsPaged({ workKey: 'recon-2026-09-12' })).items.map((r) => r.runId))
      .toEqual(['wf-mutabakat']);
  });
});

// The three adapters derive `RunSummary` fields by three different mechanisms (in-memory point read,
// SQLite correlated subquery, Postgres LEFT JOIN). A field that surfaces on one
// and not another is how an operator's filter silently answers "no such run".
// With GNL_PG_URL the Postgres cell is a real server (pg-mem cannot hold the store), one fresh database per store;
// it walks the run list's second page as the others do.
const PG_URL = process.env.GNL_PG_URL;
const ends: Array<() => Promise<void> | void> = [];
afterAll(async () => { for (const e of ends.reverse()) await e(); });
const backends: Array<[string, () => Promise<Storage>]> = [
  ['in-memory', async () => new InMemoryStorage()],
  ['sqlite', async () => new SqliteStorage(':memory:')],
];
if (PG_URL) {
  backends.push(['postgres', async () => {
    const s = new PostgresStorage({ connectionString: await freshPostgresDatabase(PG_URL) });
    // The cells close the store themselves, and the end hook closes what is left: a pool is ended once.
    const close = s.close.bind(s);
    let closed = false;
    s.close = async () => { if (closed) return; closed = true; await close(); };
    ends.push(() => s.close());
    return s;
  }]);
}

for (const [name, make] of backends) {
  describe(`workKey on RunSummary — ${name}`, () => {
    it('surfaces workKey from the `:input` entry and filters by it BEFORE slicing', async () => {
      const s = await make();
      await (s as { init?: () => Promise<void> }).init?.();
      const runs = s.runs;
      const j = toJournal(runs);
      for (const [id, key] of [['wa', 'job-A'], ['wb', 'job-B'], ['wc', 'job-A'], ['wd', 'job-A']] as const) {
        await seedModelStep(j, id, { ok: true }, { details: declared(key, { kind: 'resource', value: 'u-a' }) });
      }
      await seedModelStep(j, 'wnone', { ok: true }); // admitted without a workKey → none, matches no filter

      const all = await runs.listRuns();
      expect(all.items.find((r) => r.runId === 'wa')!.workKey).toBe('job-A');
      expect(all.items.find((r) => r.runId === 'wnone')!.workKey).toBeUndefined();

      const a = await runs.listRuns({ workKey: 'job-A' });
      expect(a.items.map((r) => r.runId).sort()).toEqual(['wa', 'wc', 'wd']);

      // Filter-before-slice: walking job-A at limit 2 must yield exactly those three, never a short
      // page whose cursor has already stepped past a match.
      {
        const seen: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await runs.listRuns({ workKey: 'job-A', limit: 2, ...(cursor ? { cursor } : {}) });
          seen.push(...page.items.map((r) => r.runId));
          cursor = page.nextCursor;
        } while (cursor);
        expect(seen.sort()).toEqual(['wa', 'wc', 'wd']);
      }
      await (s as { close?: () => void }).close?.();
    });

    it('the same filter reaches through `toJournal` (the JournalReader.listRunsPaged bridge)', async () => {
      const s = await make();
      await (s as { init?: () => Promise<void> }).init?.();
      const j = toJournal(s.runs);
      await seedModelStep(j, 'tj-1', { ok: true }, { details: declared('job-Z', { kind: 'resource', value: 'u-a' }) });
      await seedModelStep(j, 'tj-2', { ok: true });
      const page = await j.listRunsPaged!({ workKey: 'job-Z' });
      expect(page.items.map((r) => r.runId)).toEqual(['tj-1']);
      await (s as { close?: () => void }).close?.();
    });
  });
}

describe('workKey and the tombstone (§10.3 — deletion stays deleted)', () => {
  it('the swept marker keeps the workKey HASH and the scope KIND — never the text (fast path)', async () => {
    const journal = new InMemoryJournal();
    await runDurable({
      journal, runId: 'tomb-1', model: model(), prompt: 'fatura kes',
      agentName: 'muhasebe', workKey: 'invoice-4471', workScope: { kind: 'resource', value: 'u-ayse' },
    } as never);

    const res = await sweepRuns(journal, { olderThanMs: HOUR, now: Date.now() + 3 * HOUR });
    expect(res.purged).toContain('tomb-1');

    const tomb = await readTombstoneOnStore(journal, 'tomb-1');
    expect(tomb?.workKeyHash).toBe(workKeyHash('invoice-4471'));
    expect(tomb?.workScope).toBe('resource');
    // The text itself is gone, and the assertion is on the SERIALIZED marker rather than on the
    // fields we happen to know about: a future field that quietly re-embeds the string would pass a
    // per-field check and fail this one.
    expect(JSON.stringify(tomb)).not.toContain('invoice-4471');
    // And the run is genuinely gone — the tombstone is a refusal, not a copy.
    expect(await journal.readRun('tomb-1')).toEqual([]);
    expect(await workOf(journal, 'tomb-1')).toBeUndefined();
  });

  it('the same, for a run that only has its identity record (a workflow door: no model step)', async () => {
    // The store judges a run's age by its row's time columns on its own clock; the run is aged there, as the store's tests do.
    const journal = new InMemoryJournal();
    await claimRunOwner(journal, 'wf-tomb', user('u-ayse'), {
      at: Date.now(), workflow: 'gece-mutabakati',
      workKey: 'recon-2026-09-12', workScope: { kind: 'org', value: '~deployment' },
    });
    const sc = await scopeOf(journal, 'workkey-record.test');
    await age(sc.store, sc.at.orgId ?? '', 'wf-tomb', 3 * HOUR, ['last_activity_at', 'created_at', 'ended_at']);
    const res = await sweepRuns(journal, { olderThanMs: HOUR, keepUnfinished: false }); // it has no ending of its own
    expect(res.purged).toEqual(['wf-tomb']);
    const tomb = await readTombstoneOnStore(journal, 'wf-tomb');
    expect(tomb?.workKeyHash).toBe(workKeyHash('recon-2026-09-12'));
    expect(tomb?.workScope).toBe('org');
    expect(JSON.stringify(tomb)).not.toContain('recon-2026-09-12');
  });

  it('a run swept without a workKey leaves the plain marker — no empty fields to read as facts', async () => {
    const journal = new InMemoryJournal();
    await runDurable({ journal, runId: 'tomb-plain', model: model(), prompt: 'selam' } as never);
    await sweepRuns(journal, { olderThanMs: HOUR, now: Date.now() + 3 * HOUR });
    const tomb = await readTombstoneOnStore(journal, 'tomb-plain');
    expect(tomb).toBeDefined();
    expect('workKeyHash' in (tomb ?? {})).toBe(false);
    expect('workScope' in (tomb ?? {})).toBe(false);
  });
});

describe('workKey and erasure (regression — a named run deletes like any other)', () => {
  it('purgeRun removes a workKey-carrying run whole', async () => {
    const journal = new InMemoryJournal();
    await runDurable({
      journal, runId: 'pr-1', model: model(), prompt: 'fatura kes',
      agentName: 'muhasebe', workKey: 'invoice-4471', workScope: { kind: 'resource', value: 'u-ayse' },
    } as never);
    expect(await purgeRun(journal, 'pr-1')).toBeGreaterThan(0);
    expect(await journal.readRun('pr-1')).toEqual([]);
    expect(await workOf(journal, 'pr-1')).toBeUndefined();
    expect((await journal.listRunsPaged({ workKey: 'invoice-4471' })).items).toEqual([]);
  });

  it('purgeResource still finds the person’s runs when they carry a workKey', async () => {
    const journal = new InMemoryJournal();
    await seedModelStep(journal, 'pres-1', { ok: true }, { caller: user('u-ayse'), details: declared('invoice-4471', { kind: 'resource', value: 'u-ayse' }) });
    expect((await workOf(journal, 'pres-1'))?.work_key).toBe('invoice-4471'); // precondition: the run carries its workKey
    await purgeResource(journal, 'u-ayse');
    expect(await journal.readRun('pres-1')).toEqual([]);
    expect(await workOf(journal, 'pres-1')).toBeUndefined();
  });
});
