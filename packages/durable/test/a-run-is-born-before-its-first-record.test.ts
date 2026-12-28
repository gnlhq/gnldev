// A run's first record is its birth (run-identity.ts `claimRunOwner`, which holds the run-id gate). Every
// writer that could put a row under an id nobody had begun used to make that id read as a run that exists
// — staff's, `runOwnerOf` — lost to whoever could still begin it (BIRTH.md, B1–B4, red on 926aeca9).
// Each bypass below, and its siblings, now either births the run through the one birth or — when the
// operation continues a run — finds it absent and writes nothing.
import { describe, it, expect } from 'vitest';
import { tool } from 'ai';
import { z } from 'zod';
import { workflow, step, cancelWorkflowRun, forkWorkflowRun, RunNotFoundError as WorkflowRunNotFoundError } from '@gnldev/workflow';
import { InMemoryJournal } from '../src/journal.js';
import { InMemoryStorage } from '../src/in-memory-storage.js';
import { toJournal } from '../src/storage.js';
import { withOrg } from '../src/organization.js';
import { durableTool } from '../src/durable-tool.js';
import { withDurableModel } from '../src/durable-model.js';
import { cancelAgentRun } from '../src/cancel.js';
import { compensateRun } from '../src/compensation.js';
import { runDurable } from '../src/run.js';
import { createGnl } from '../src/registry.js';
import { DetachedRuns } from '../src/detached.js';
import { inMemoryLiveness } from '../src/process-liveness.js';
import { failRunOnStore } from '../src/outcome.js';
import { runOwnerOf, runIdentity, user, STAFF } from '../src/run-identity.js';
import { RunNotFoundError, RunOwnerMismatchError, RunTargetMismatchError } from '../src/errors.js';
import { drainWitness } from '../../../test/birth-witness.setup.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import { createMockModel, finalTextResult } from './mock.js';

type SqlEngine = { query(sql: string, p?: readonly unknown[]): Promise<{ rows: any[] }> };
/** Every row of every table of the journal's store, as one text (what "every journal key" was). */
const dump = async (j: object): Promise<string> => {
  const eng = engineOf((await scopeOf(j, 'a-run-is-born-before-its-first-record')).store) as unknown as SqlEngine;
  const names = (await eng.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)).rows.map((r: any) => String(r.name));
  const out: Record<string, unknown[]> = {};
  for (const name of names) out[name] = (await eng.query(`SELECT * FROM "${name}"`)).rows;
  return JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v));
};
/** Takes the store as it is; the returned check holds that nothing was written since. */
const watch = async (j: object) => { const before = await dump(j); return async () => expect(await dump(j), 'nothing was written').toBe(before); };

const text = () => createMockModel(async () => finalTextResult('ok'));
const echo = () => tool({ description: 'd', inputSchema: z.object({ x: z.string() }), execute: async (i) => i.x });
const ownerOf = async (j: InMemoryJournal, id: string) => {
  const o = await runOwnerOf(j, id);
  return o.state === 'owned' ? (o.owner.kind === 'user' ? `user:${o.owner.id}` : o.owner.kind) : o.state;
};

describe('B1 — a primitive handed any id (Studio\'s approve path: durableTool + the request\'s runId)', () => {
  it('an engine-begun id it names is refused before a row is written: the owner\'s sub-agent can still be born there', async () => {
    const j = new InMemoryJournal();
    const nothingNew = await watch(j);
    const t = durableTool(echo() as any, { journal: j, runId: 'agent:victim:c1', identity: runIdentity(STAFF, 'agent:victim:c1'), approvals: { t1: true } } as any, 'echo');
    await expect(t.execute!({ x: 'forged' } as any, { toolCallId: 't1' } as any)).rejects.toThrow(/composed by/);
    await nothingNew();
  });

  it('SIBLING — a spelling inside another run\'s records is refused the same way', async () => {
    const j = new InMemoryJournal();
    const nothingNew = await watch(j);
    const t = durableTool(echo() as any, { journal: j, runId: 'p:tool', identity: runIdentity(STAFF, 'p:tool') } as any, 'echo');
    await expect(t.execute!({ x: 'a' } as any, { toolCallId: 't1' } as any)).rejects.toThrow(/record separator/);
    await nothingNew();
  });

  it('SIBLING — a fresh id of its own is born for the identity it acts for (not left to read as staff\'s)', async () => {
    const j = new InMemoryJournal();
    const t = durableTool(echo() as any, { journal: j, runId: 'mine-1', identity: runIdentity(user('ayse'), 'mine-1') } as any, 'echo');
    expect(await t.execute!({ x: 'a' } as any, { toolCallId: 't1' } as any)).toBe('a');
    expect(await ownerOf(j, 'mine-1')).toBe('user:ayse');
  });

  it('SIBLING — the model primitive (withDurableModel) refuses an engine-begun id before its first step', async () => {
    const j = new InMemoryJournal();
    const nothingNew = await watch(j);
    const m = withDurableModel(text() as any, { journal: j, runId: 'task:victim:c', identity: runIdentity(STAFF, 'task:victim:c') } as any);
    await expect((m as any).doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })).rejects.toThrow(/composed by/);
    await nothingNew();
  });

  it('SIBLING — a run that exists is continued as it is: its recorded owner stays', async () => {
    const j = new InMemoryJournal();
    await runDurable({ runId: 'r-own', journal: j, model: text(), prompt: 'p', caller: user('ayse') } as any);
    const t = durableTool(echo() as any, { journal: j, runId: 'r-own', identity: runIdentity(STAFF, 'r-own') } as any, 'echo');
    // The run finished: its call is refused, not run (CHANGELOG: "A tool call on a run that has ended is refused, not run"); the owner stays.
    await expect(t.execute!({ x: 'a' } as any, { toolCallId: 't9' } as any)).rejects.toThrow(/has ended; 'echo' was NOT executed/);
    expect(await ownerOf(j, 'r-own')).toBe('user:ayse');
  });
});

describe('B2 — @gnldev/workflow, which cannot depend on this package, births through the journal it is handed (beginRun)', () => {
  it('an engine-begun id (Studio\'s runManaged with the request\'s runId) is refused, nothing written', async () => {
    const j = new InMemoryJournal();
    const nothingNew = await watch(j);
    const wf = workflow<any>().then(step('s', async () => 1));
    await expect((wf as any).runResumable({}, { runId: 'agent:victim:c2', journal: j })).rejects.toThrow(/composed by/);
    await nothingNew();
  });

  it('SIBLING — a fresh id is born for the identity in the ctx', async () => {
    const j = new InMemoryJournal();
    const wf = workflow<any>().then(step('s', async () => 1));
    await wf.run({}, { runId: 'w-1', journal: j, identity: { kind: 'user', id: 'ayse', runId: 'w-1' } });
    expect(await ownerOf(j, 'w-1')).toBe('user:ayse');
  });

  it('SIBLING — an agent run\'s id is not a workflow\'s to write under (target), nothing new written', async () => {
    const j = new InMemoryJournal();
    await runDurable({ runId: 'a-1', journal: j, model: text(), prompt: 'p', caller: user('ayse') } as any);
    const nothingNew = await watch(j);
    const wf = workflow<any>().then(step('s', async () => 1));
    // Asked as the run's owner: the target is what refuses. A stranger is refused as one (below) —
    // a run's target is named only to someone who may act on it (assertRunTarget).
    await expect(wf.run({}, { runId: 'a-1', journal: j, identity: { kind: 'user', id: 'ayse', runId: 'a-1' } })).rejects.toBeInstanceOf(RunTargetMismatchError);
    await nothingNew();
  });

  it('SIBLING — a stranger naming an agent run\'s id is refused as a stranger, not told its target, nothing new written', async () => {
    const j = new InMemoryJournal();
    await runDurable({ runId: 'a-2', journal: j, model: text(), prompt: 'p', caller: user('ayse') } as any);
    const nothingNew = await watch(j);
    const wf = workflow<any>().then(step('s', async () => 1));
    await expect(wf.run({}, { runId: 'a-2', journal: j })).rejects.toBeInstanceOf(RunOwnerMismatchError);
    await nothingNew();
  });

  it('SIBLING — every durable journal carries the birth: an organization view, the storage bridge', async () => {
    for (const j of [withOrg(new InMemoryJournal(), 'acme'), toJournal(new InMemoryStorage().runs)]) {
      const wf = workflow<any>().then(step('s', async () => 1));
      await expect(wf.run({}, { runId: 'task:p:c', journal: j as any })).rejects.toThrow(/composed by/);
    }
  });

  it('SIBLING — a fork is born to its source\'s owner before a row is copied', async () => {
    const j = new InMemoryJournal();
    const wf = workflow<any>().then(step('a', async () => 1)).then(step('b', async () => 2));
    await wf.run({}, { runId: 'src-w', journal: j, identity: { kind: 'user', id: 'ayse', runId: 'src-w' } });
    await forkWorkflowRun(j, wf, 'src-w', 'b', 'dst-w');
    expect(await ownerOf(j, 'dst-w')).toBe('user:ayse');
    const nothingNew = await watch(j);
    await expect(forkWorkflowRun(j, wf, 'src-w', 'b', 'task:p:c')).rejects.toThrow(/composed by/);
    await nothingNew();
  });

  it('SIBLING — a hand-made store (a plain get/put object) is refused: StorePortMissingError, nothing runs', async () => {
    const m = new Map<string, unknown>();
    const plain = { get: async (k: string) => m.get(k), put: async (k: string, v: unknown) => { m.set(k, v); } };
    let ran = 0;
    const wf = workflow<any>().then(step('s', async () => { ran++; return 1; }));
    await expect(wf.run({}, { runId: 'w-plain', journal: plain } as any)).rejects.toThrow(/hand-made journal/);
    expect(ran).toBe(0);
    expect(m.size).toBe(0);
  });

  it('the registry path is unchanged: a workflow run via createGnl is born once, for its caller', async () => {
    const j = new InMemoryJournal();
    const gnl = createGnl({ journal: j, workflows: { w: workflow<any>().then(step('s', async () => 1)) } } as any);
    await gnl.runWorkflow!('w', {}, { runId: 'w-ok', caller: user('ayse') } as any);
    expect(await ownerOf(j, 'w-ok')).toBe('user:ayse');
  });
});

describe('B3/B4 — an operation that continues a run, on a run that does not exist: not found, nothing written', () => {
  it('B3 cancelAgentRun — and the id can still be born by its user', async () => {
    const j = new InMemoryJournal();
    const nothingNew = await watch(j);
    await expect(cancelAgentRun(j, 'r-nope')).rejects.toBeInstanceOf(RunNotFoundError);
    await nothingNew();
    await runDurable({ runId: 'r-nope', journal: j, model: text(), prompt: 'p', caller: user('ayse') } as any);
    expect(await ownerOf(j, 'r-nope')).toBe('user:ayse');
  });

  it('B4 compensateRun (dry run too)', async () => {
    const j = new InMemoryJournal();
    const nothingNew = await watch(j);
    await expect(compensateRun('r-nope2', { journal: j as any })).rejects.toBeInstanceOf(RunNotFoundError);
    await expect(compensateRun('r-nope2', { journal: j as any, dryRun: true })).rejects.toBeInstanceOf(RunNotFoundError);
    await nothingNew();
  });

  it('SIBLING — cancelWorkflowRun (the workflow package\'s own answer, same name)', async () => {
    const j = new InMemoryJournal();
    const nothingNew = await watch(j);
    await expect(cancelWorkflowRun(j, 'w-nope')).rejects.toBeInstanceOf(WorkflowRunNotFoundError);
    await nothingNew();
  });

  it('SIBLING — a run that exists is still canceled', async () => {
    const j = new InMemoryJournal();
    // In flight (from inside its model's call) it is canceled; one that has ended is found too, and the answer says it ended.
    let answer: unknown;
    const model = createMockModel(async () => { answer = await cancelAgentRun(j, 'r-yes'); return finalTextResult('ok'); });
    await runDurable({ runId: 'r-yes', journal: j, model, prompt: 'p' } as any).catch(() => undefined);
    expect(answer).toEqual({ canceled: true });
    await runDurable({ runId: 'r-ended', journal: j, model: text(), prompt: 'p' } as any);
    await expect(cancelAgentRun(j, 'r-ended')).resolves.toEqual({ canceled: false, ended: 'completed' });
  });

  it('SIBLING — the executor driven without an admission writes no event log for a launch that began no run', async () => {
    const j = new InMemoryJournal();
    const nothingNew = await watch(j);
    const runs = new DetachedRuns({ journal: j as any, liveness: inMemoryLiveness(), resume: () => { throw new Error('no'); }, sweepMs: 0 });
    try {
      await runs.start({ runId: 'never-began', launch: async () => ({ fullStream: (async function* () { /* nothing */ })() }) });
      await new Promise((r) => setTimeout(r, 20));
    } finally { await runs.close(); }
    await nothingNew();
  });
});

const details = (org: string, run: string, col: string) =>
  [`INSERT INTO "gnl_run_details" ("org_id", "run_id", "${col}", "created_at") VALUES ($1, $2, $3, 0) ON CONFLICT ("org_id", "run_id") DO UPDATE SET "${col}" = excluded."${col}"`, [org, run, '{}']] as const;

describe('the birth witness (test/birth-witness.setup.ts) sees a record written under an unborn id', () => {
  // The engine's ending writer, asked for an id nobody began, answers "no-run" and writes no row (the witness
  // judges the rows the store gets; the rows it names are asserted in the describe below).
  it('an engine writer asked for an unborn id writes nothing; one after the birth is not named', async () => {
    const j = new InMemoryJournal();
    drainWitness();
    const nothingNew = await watch(j);
    expect(await failRunOnStore(j, 'unborn-x', 1, new Error('x'))).toBe('no-run');
    await nothingNew();
    expect(drainWitness()).toEqual([]);
    await runDurable({ runId: 'born-x', journal: j, model: text(), prompt: 'p' } as any);
    await failRunOnStore(j, 'born-x', 1, new Error('x'));
    expect(drainWitness()).toEqual([]);
  });

  it('a refusal by the birth is not mistaken for a write: RunOwnerMismatchError carries no row', async () => {
    const j = new InMemoryJournal();
    const nothingNew = await watch(j);
    await expect(runDurable({ runId: 'cont:p:c', journal: j, model: text(), prompt: 'p' } as any)).rejects.toBeInstanceOf(RunOwnerMismatchError);
    await nothingNew();
    expect(drainWitness()).toEqual([]);
  });

  it('an organization\'s ending under an id with no runs row in that organization writes nothing; after its birth there it is not named', async () => {
    const j = new InMemoryJournal();
    drainWitness();
    // Born in the root scope only: the organization has no `runs` row of that id.
    await runDurable({ runId: 'org-x', journal: j, model: text(), prompt: 'p' } as any);
    const nothingNew = await watch(j);
    expect(await failRunOnStore(withOrg(j, 'acme') as any, 'org-x', 1, new Error('x'))).toBe('no-run');
    await nothingNew();
    expect(drainWitness()).toEqual([]);
    await runDurable({ runId: 'org-x', journal: withOrg(j, 'acme'), model: text(), prompt: 'p' } as any);
    await failRunOnStore(withOrg(j, 'acme') as any, 'org-x', 1, new Error('x'));
    expect(drainWitness()).toEqual([]);
  });

  it('no `input` row is a birth: a run record alone under an unborn id leaves the run unborn (the ending answers no-run)', async () => {
    const j = new InMemoryJournal();
    drainWitness();
    const engine = engineOf((await scopeOf(j, 'a-run-is-born-before-its-first-record')).store) as unknown as { transaction<T>(fn: (tx: SqlEngine) => Promise<T>): Promise<T> };
    await engine.transaction(async (tx) => { await tx.query(...details('', 'unborn-input', 'input')); }); // the test's own transaction: a fixture, not judged
    expect(drainWitness()).toEqual([]);
    expect(await failRunOnStore(j, 'unborn-input', 1, new Error('x'))).toBe('no-run');
  });
});

describe('the birth witness reads the store\'s rows: a row naming a run with no runs row is named, on each SQLite store it watches', () => {
  for (const leg of ['sqlite-memory', 'sqlite-file'] as const) {
    it(`${leg}: a run record with no runs row is named; the cfg family before the birth, a test's own body and a born run are not`, async () => {
      const { scopeOf } = await import('../src/store-scope.js');
      const { engineOf } = await import('../src/store/port.js');
      const { openStore } = await import('../src/store/open.js');
      const { mkdtempSync, rmSync } = await import('node:fs');
      const { tmpdir } = await import('node:os');
      const { join } = await import('node:path');
      const dir = leg === 'sqlite-file' ? mkdtempSync(join(tmpdir(), 'gnl-witness-')) : undefined;
      const j = new InMemoryJournal();
      const store = dir ? await openStore({ kind: 'sqlite', path: join(dir, 's.db'), warn: () => undefined }) : (await scopeOf(j, 'test')).store;
      const engine = engineOf(store) as unknown as { query(sql: string, p?: readonly unknown[]): Promise<unknown>; transaction<T>(fn: (tx: { query(sql: string, p?: readonly unknown[]): Promise<unknown> }) => Promise<T>): Promise<T> };
      try {
        drainWitness();
        // (1) A run's record (its frozen input) under an id with no `runs` row, written by no test frame: named.
        await engine.query(...details('', 'unborn-row', 'input'));
        await engine.query(...details('acme', 'unborn-row', 'output'));
        const seen = drainWitness().join('\n');
        expect(seen).toMatch(/row run_details \(org '', run 'unborn-row'\)/);
        expect(seen).toMatch(/row run_details \(org 'acme', run 'unborn-row'\)/);
        // (2) The `cfg` family (frozen lessons, limits) may precede the birth (design §4.1, the orphan row): not named.
        await engine.query(...details('', 'pre-birth', 'lessons'));
        await engine.query(...details('', 'pre-birth', 'max_steps').map((v, i) => (i === 1 ? ['', 'pre-birth', 3] : v)) as [string, unknown[]]);
        expect(drainWitness()).toEqual([]);
        // (3) A test's own transaction body is a fixture: not judged.
        await engine.transaction(async (tx) => { await tx.query(...details('', 'fixture-row', 'input')); });
        expect(drainWitness()).toEqual([]);
        // (4) A born run's record: not named; the same record in another organization still is.
        if (dir) await store.admission.admit({ orgId: '', runId: 'born-row', caller: STAFF, kind: 'agent', startedBy: 'direct' } as any);
        else await runDurable({ runId: 'born-row', journal: j, model: text(), prompt: 'p' } as any);
        await engine.query(...details('', 'born-row', 'output'));
        expect(drainWitness()).toEqual([]);
        await engine.query(...details('globex', 'born-row', 'output'));
        expect(drainWitness().join('\n')).toMatch(/row run_details \(org 'globex', run 'born-row'\)/);
      } finally {
        if (dir) { await store.close(); rmSync(dir, { recursive: true, force: true }); }
      }
    });
  }
});
