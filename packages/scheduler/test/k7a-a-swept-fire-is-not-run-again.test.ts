// K-7a at the scheduler door: a trigger's fire runs as `sched:<id>:<fireCount>`. When retention swept that run and
// the trigger's own state was lost and repaired (the documented way a counter can restart), the same fire id
// must not run its side effect a second time.
//
// Decided (k7a-kararlar.md, answer 7): the trigger neither re-runs a past fire nor dies. When its next fire id meets
// a tombstone it advances its counter to the next id that has neither a record nor a tombstone and fires that one.
//
// PROPOSED SURFACE: none new. `sweepRuns` called with no tombstone option leaves the tombstone that makes the
// swept id refuse (`RunSweptError`).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { sweepRuns, claimRunOwner, runDurable, toJournal, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { tmpDir, removeNow } from '../../durable/test/k7a/tmp.js';
import { scheduleWorkflow, pollScheduler, listTriggers, type WorkflowRunner } from '../src/index.js';

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { warn.mockRestore(); });

const HOUR = 3_600_000;
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const model: any = {
  specificationVersion: 'v2', provider: 'probe', modelId: 'm', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => {
    const toolMsgs = (prompt ?? []).filter((m: any) => m.role === 'tool').length;
    if (toolMsgs === 0) return { content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'charge', input: '{}' }], finishReason: 'tool-calls', usage, warnings: [] };
    return { content: [{ type: 'text', text: 'done' }], finishReason: 'stop', usage, warnings: [] };
  },
  doStream: async () => { throw new Error('no stream'); },
};

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');

// A trigger is one row of the store's `triggers` table (CHANGELOG: "A trigger is one row of `triggers` and each fire one
// row of `trigger_fires`"; the `sched:state:` key is no longer written), so "the trigger's state was lost" is that row
// gone from a SQLite file. An in-memory store has no file to take the row from: its cell is not part of this file.
const STORES: Array<[string, () => { s: Storage; file: string; done: () => void }]> = [
  ['Sqlite (file)', () => {
    const dir = tmpDir('swept-fire'); const file = join(dir, 'store.db');
    const s = new SqliteStorage(file) as unknown as Storage;
    return { s, file, done: () => { void (s as any).close?.(); removeNow(dir); } };
  }],
];

/** Takes the trigger's row out of the file the way a lost state is; says it was there first and is gone after. */
function loseTrigger(file: string, id: string) {
  const db = new DatabaseSync(file);
  try {
    expect((db.prepare('SELECT count(*) n FROM gnl_triggers WHERE trigger_id = ?').get(id) as any).n, 'the trigger row existed before it was lost').toBe(1);
    db.prepare('DELETE FROM gnl_trigger_fires WHERE trigger_id = ?').run(id);
    db.prepare('DELETE FROM gnl_triggers WHERE trigger_id = ?').run(id);
    expect((db.prepare('SELECT count(*) n FROM gnl_triggers WHERE trigger_id = ?').get(id) as any).n, 'the trigger row is gone').toBe(0);
  } finally { db.close(); }
}

/** A runner that births each fire's run the way the engine does, then runs a real agent turn whose tool is the side effect. */
function runner(journal: any) {
  const effectsByRun: Record<string, number> = {};
  const ends: string[] = [];
  const r: WorkflowRunner = {
    runWorkflow: async (_name, _input, o: any) => {
      await claimRunOwner(journal, o.runId, o.caller);
      try {
        await runDurable({
          journal, runId: o.runId, caller: o.caller, model, prompt: 'fire',
          tools: { charge: { sideEffect: true, recover: async () => ({ done: false }), execute: async () => { effectsByRun[o.runId] = (effectsByRun[o.runId] ?? 0) + 1; return { ok: 1 }; } } },
        } as never);
        ends.push(`${o.runId}:ran`);
      } catch (e: any) {
        ends.push(`${o.runId}:${e?.name ?? 'error'}`);
        throw e;
      }
      return { output: 'ok' };
    },
  } as WorkflowRunner;
  return { r, effectsByRun, ends };
}

describe.each(STORES)('a swept fire is not run again — %s', (_name, make) => {
  let place: ReturnType<typeof make>;
  beforeEach(() => { place = make(); });
  afterEach(() => place.done());

  it('after retention swept a fire and the trigger state was lost and repaired: no past fire re-runs, the trigger does not fail, and its next fire (an id with no record and no tombstone) runs exactly once', async () => {
    const j = toJournal(place.s.runs) as any;
    const { r, effectsByRun } = runner(j);
    const t0 = Date.now() - 1000; // a trigger is due by the store's clock
    await scheduleWorkflow(j, { id: 'digest', name: 'wf', at: t0 }, t0 - 10);
    expect((await pollScheduler(j, r)).fired).toBe(1);
    expect(effectsByRun['sched:digest:0']).toBe(1);

    // Retention takes the old run; the trigger's state is lost; the application's startup call repairs it.
    await sweepRuns(j, { olderThanMs: HOUR, now: Date.now() + 24 * HOUR } as never);
    loseTrigger(place.file, 'digest');
    await scheduleWorkflow(j, { id: 'digest', name: 'wf', at: t0 }, t0 + 5);
    await pollScheduler(j, r);
    await pollScheduler(j, r);

    expect(effectsByRun['sched:digest:0'], 'the swept fire id ran its side effect again').toBe(1);
    expect((await listTriggers(j)).map((t: any) => t.status), 'the trigger must not become failed').not.toContain('failed');
    const next = Object.keys(effectsByRun).filter((id) => id !== 'sched:digest:0');
    expect(next, 'the next fire runs under a new id').toEqual(['sched:digest:1']);
    expect(effectsByRun['sched:digest:1'], 'the next fire ran exactly once').toBe(1);
  });

  it('SIBLING: without a sweep, a repaired trigger does not run the finished fire id again', async () => {
    const j = toJournal(place.s.runs) as any;
    const { r, effectsByRun } = runner(j);
    const t0 = Date.now() - 1000;
    await scheduleWorkflow(j, { id: 'digest', name: 'wf', at: t0 }, t0 - 10);
    await pollScheduler(j, r);
    loseTrigger(place.file, 'digest');
    await scheduleWorkflow(j, { id: 'digest', name: 'wf', at: t0 }, t0 + 5);
    await pollScheduler(j, r).catch(() => undefined);
    expect(effectsByRun['sched:digest:0']).toBe(1);
  });
});
