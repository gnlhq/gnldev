// A runId is a key PREFIX, and three places treated it as if it were an identifier.
//
// runid-key-family.test.ts already pins the first half of that lesson: a runId may not CLAIM a
// family the journal owns (`mem`, `xid`, …). This file is the second half — the ones where a runId
// is legal, sits in nobody else's family, and still reaches another run's records:
//
//   (a) `:model:` / `:tool:` INSIDE a runId. parseJournalKey matches `^(.*):(model|tool):.+$`
//       greedily, so `pipeline:tool:x` writing `pipeline:tool:x:model:0` is read back as run
//       `pipeline` with kind `tool` — the id has manufactured a journal record for a run that is not
//       its own. The chat adapter DERIVES runIds from client-supplied ids (`${body.id}:${msg.id}`),
//       so this is reachable from outside, not only from a careless caller.
//
//   (b) `mem-appended:<runId>` has no trailing separator, so purgeRun's prefix delete of
//       `mem-appended:r-1` also takes `mem-appended:r-10`. The same shape was already fixed once for
//       `wfrun:<runId>` (retention.ts deleteExactKey) and these two were missed.
//
//   (c) `${runId}:` captures a run whose id EXTENDS this one. purgeRun('conv') deletes every key
//       under `conv:` — which is exactly where run `conv:msg1` lives. Two legitimate runs, one
//       purge, one of them collateral.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal, purgeRun, assertRunIdSafe } from '../src/index.js';
import { markOf } from './append-marks.js';
import { modelRecord, readModelStep, seedModelStep, seedRun, seedToolCall } from './store-seed.js';
import { freezeInput } from './store/admission/fixture.js';
import { frozenRequestOf } from '../src/run-identity.js';
import { engineOf } from '../src/store/port.js';
import { scopeOf } from '../src/store-scope.js';
import { SqliteStorage } from '../src/sqlite-storage.js';

describe('(a) a runId may not carry the journal\'s own record separators', () => {
  it("rejects ':tool:' and ':model:' inside the id", () => {
    expect(() => assertRunIdSafe('pipeline:tool:x')).toThrow(/tool:/);
    expect(() => assertRunIdSafe('pipeline:model:0')).toThrow(/model:/);
    // Also when it is the tail — `x:tool:` still lands inside the greedy match of a derived key.
    expect(() => assertRunIdSafe('a:tool:b:c')).toThrow();
  });

  it('a plain colonful id — the chat adapter\'s own derivation — still passes', () => {
    // `${body.id}:${lastMessage.id}` is the documented default runId of @gnldev/chat-adapter. If this
    // ever throws, every useChat conversation stops, so the rule must stay narrower than "no colons".
    expect(() => assertRunIdSafe('chatA1:msgX9')).not.toThrow();
    expect(() => assertRunIdSafe('conv:msg1')).not.toThrow();
    // The engine's own composite ids keep working (they are constructed here, not supplied).
    expect(() => assertRunIdSafe('agent:parent-1:call-9')).not.toThrow();
    expect(() => assertRunIdSafe('wf:parent-1:call-9')).not.toThrow();
    // A tool NAMED in a segment is fine — only the `:tool:`/`:model:` separator shape is refused.
    expect(() => assertRunIdSafe('tools-run-1')).not.toThrow();
    expect(() => assertRunIdSafe('model-eval:7')).not.toThrow();
  });
});

describe.each([
  ['InMemory', () => new InMemoryJournal() as any],
  ['Sqlite', () => new SqliteStorage(':memory:').runs as any],
])('(b) purgeRun does not prefix-capture a neighbour\'s memory markers (%s)', (_name, make) => {
  it("purging r-1 leaves r-10's append marks (the run row's user / produced marks)", async () => {
    // B5-S3: the marks are the run row's columns, no journal keys; the boundary is the same one — a run whose id
    // EXTENDS r-1 keeps its row, and so its marks.
    const journal = make();
    const mark = async (runId: string) => {
      const e = await seedModelStep(journal, runId, modelRecord(2), { end: 'none' });
      const s = await scopeOf(journal, 'test');
      for (const half of ['user', 'produced'] as const) {
        expect(await s.store.messages.claimAppend({ ...s.at, runId, attemptEpoch: e, half })).toBe('claimed');
        await s.store.messages.finishAppend({ ...s.at, runId, half });
      }
    };
    await mark('r-1');
    await mark('r-10');
    expect(await markOf(journal, 'r-1', 'produced')).toBe('done');

    await purgeRun(journal, 'r-1', undefined, { allowUnfinished: true });

    expect(await markOf(journal, 'r-1', 'user')).toBeUndefined();
    expect(await markOf(journal, 'r-1', 'produced')).toBeUndefined();
    expect(await markOf(journal, 'r-10', 'user')).toBe('done');
    expect(await markOf(journal, 'r-10', 'produced')).toBe('done');
    expect(await readModelStep(journal, 'r-10', 0)).toBeDefined();
  });
});

describe.each([
  ['InMemory', () => new InMemoryJournal() as any],
  ['Sqlite', () => new SqliteStorage(':memory:').runs as any],
])('(c) purgeRun does not swallow a run whose id extends it (%s)', (_name, make) => {
  /** A run as the store keeps it: a model step, a tool call, its frozen request and its limits (what the old keys `:model:`, `:tool:`, `:input` and `:cfg:limits` held). */
  async function seed(journal: any, runId: string, text: string): Promise<void> {
    await seedModelStep(journal, runId, modelRecord(2, { content: [{ type: 'text', text }] }), { end: 'none', details: { limits: { maxSteps: 3 } } });
    await seedToolCall(journal, runId, await seedRun(journal, runId), 'c9', { n: 7 });
    await freezeInput((await scopeOf(journal, 'test')).store, '', runId, { prompt: `${text} prompt` });
  }
  /** What of the run is left, read through the store. */
  async function left(journal: any, runId: string) {
    const s = await scopeOf(journal, 'test');
    const engine = engineOf(s.store) as unknown as { dialect: { table(n: string): string }; query: (sql: string, p?: readonly unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> };
    const limits = (await engine.query(`SELECT max_steps FROM ${engine.dialect.table('run_details')} WHERE run_id = $1`, [runId])).rows;
    return {
      model: await readModelStep(journal, runId, 0),
      tool: await s.store.toolCalls.readCall({ ...s.at, callId: `c-${runId}-c9` } as never),
      input: await frozenRequestOf(journal, runId),
      limits: limits.length > 0 && limits[0]!.max_steps !== null && limits[0]!.max_steps !== undefined,
    };
  }

  it("purgeRun('conv') leaves run 'conv:msg1' whole", async () => {
    const journal = make();
    // Both are ordinary runs. `conv:msg1` is precisely the shape @gnldev/chat-adapter derives per
    // turn (`${conversationId}:${messageId}`), so a host that ALSO runs something under the bare
    // conversation id has this pair by accident, not by misuse.
    await seed(journal, 'conv', 'parent');
    await seed(journal, 'conv:msg1', 'neighbour');
    // They exist before the purge (so "nothing left" below is a deletion, not an absence).
    for (const id of ['conv', 'conv:msg1']) {
      const l = await left(journal, id);
      expect([id, l.model !== undefined, l.tool !== undefined, l.input !== undefined, l.limits]).toEqual([id, true, true, true, true]);
    }

    await purgeRun(journal, 'conv', undefined, { allowUnfinished: true });

    // The target is gone…
    const gone = await left(journal, 'conv');
    expect([gone.model, gone.tool, gone.input, gone.limits]).toEqual([undefined, undefined, undefined, false]);
    // …and the neighbour is untouched, down to the records that carry its PII.
    const kept = await left(journal, 'conv:msg1');
    expect([kept.model !== undefined, kept.tool !== undefined, kept.input !== undefined, kept.limits]).toEqual([true, true, true, true]);
  });

  it('with no extending neighbour, the whole `${runId}:` namespace still goes', async () => {
    const journal = make();
    await seed(journal, 'solo', 'solo');
    const before = await left(journal, 'solo');
    expect([before.model !== undefined, before.tool !== undefined, before.input !== undefined, before.limits]).toEqual([true, true, true, true]);

    const deleted = await purgeRun(journal, 'solo', undefined, { allowUnfinished: true });

    expect(deleted).toBeGreaterThanOrEqual(1);
    const after = await left(journal, 'solo');
    expect([after.model, after.tool, after.input, after.limits]).toEqual([undefined, undefined, undefined, false]);
  });
});
