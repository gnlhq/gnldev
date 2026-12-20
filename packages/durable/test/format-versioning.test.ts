// H13 — journal format versioning: defusing the "pending runs die when SDK v6 ships" time bomb.
// Contract: stamp _v when writing; when reading, unstamped=v1, old→upgrader chain, unknown→NOISY error.
import { describe, it, expect, afterEach } from 'vitest';
import {
  InMemoryJournal, runKeys, durableTool,
  JOURNAL_FORMAT_VERSION, JournalFormatError, registerFormatUpgrade, stampFormat, upgradeFormat, isVersionedKey,
} from '../src/index.js';
import { ctxGet } from '../src/journal.js';
import { runDurable } from '../src/run.js';
import { STAFF } from '../src/run-identity.js';
import { scopeOf } from '../src/store-scope.js';
import { createMockModel, finalTextResult } from './mock.js';
import { readModelStep, seedModelStep, seedRun, seedToolCall } from './store-seed.js';

const disposers: Array<() => void> = [];
afterEach(() => { while (disposers.length) disposers.pop()!(); });

describe('H13 — format units', () => {
  it('isVersionedKey: only input/model/tool; lock/proc/counter are EXCLUDED (putIfMatch byte-equality is preserved)', () => {
    expect(isVersionedKey('r1:input')).toBe(true);
    expect(isVersionedKey('r1:model:0')).toBe(true);
    expect(isVersionedKey('r1:tool:call-9')).toBe(true);
    expect(isVersionedKey('agent:c1:model:3')).toBe(true); // nested runId (contains ':')
    expect(isVersionedKey('r1:lock')).toBe(false);
    expect(isVersionedKey('r1:proc:__gnl_model_claim:0')).toBe(false);
    expect(isVersionedKey('__gnl_usage__:t1')).toBe(false);
  });

  it('an unstamped record = v1 → upgraded to the current shape on read', () => {
    // Was "read as-is" while v1 WAS the current version. Now that the AI SDK v7 shapes are v2, an
    // unstamped record is genuinely old data and the built-in v1→v2 upgrader converts it. Content
    // is carried through untouched; only the two fields the SDK moved are rewritten.
    const old = {
      content: [{ type: 'text', text: 'hello' }],
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, cachedInputTokens: 1 },
      finishReason: 'stop',
    };
    expect(upgradeFormat(old, 'r:model:0')).toEqual({
      content: [{ type: 'text', text: 'hello' }],
      usage: {
        inputTokens: { total: 3, noCache: undefined, cacheRead: 1, cacheWrite: undefined },
        outputTokens: { total: 2, text: undefined, reasoning: undefined },
      },
      finishReason: { unified: 'stop', raw: 'stop' },
    });
  });

  it('a record already in the new shape is not converted twice', () => {
    // Guards the nesting check in the upgrader: converting an already-nested usage would produce
    // `inputTokens: { total: { total: 3 } }` and quietly zero every token count downstream.
    const alreadyNew = {
      usage: { inputTokens: { total: 3 }, outputTokens: { total: 2 } },
      finishReason: { unified: 'stop', raw: 'stop' },
    };
    expect(upgradeFormat({ ...alreadyNew, _v: 1 }, 'r:model:0')).toEqual(alreadyNew);
  });

  it('current stamp: _v is stripped, content stays as-is (the stamp does not leak into the user object)', () => {
    const record = stampFormat({ status: 'succeeded', output: 42 });
    expect((record as any)._v).toBe(JOURNAL_FORMAT_VERSION);
    expect(upgradeFormat(record, 'r:tool:c1')).toEqual({ status: 'succeeded', output: 42 });
  });

  it('a FUTURE-version record (_v high): not silent corruption — JournalFormatError with key+version', () => {
    expect(() => upgradeFormat({ _v: 99, x: 1 }, 'r:model:3')).toThrow(JournalFormatError);
    expect(() => upgradeFormat({ _v: 99, x: 1 }, 'r:model:3')).toThrow(/r:model:3.*v99/s);
  });

  it('an old version + a registered upgrader CHAIN: v1→v2→v3 applied in order (proof of an SDK-major transition)', () => {
    // Scenario: v2 turned 'content' into 'blocks'; v3 wrapped 'blocks' in {items}.
    disposers.push(registerFormatUpgrade(1, (r) => ({ blocks: r.content, _v: 2 })));
    disposers.push(registerFormatUpgrade(2, (r) => ({ blocks: { items: r.blocks }, _v: 3 })));
    const v1kaydi = { content: ['a', 'b'] }; // unstamped = v1
    expect(upgradeFormat(v1kaydi, 'r:model:0', 3)).toEqual({ blocks: { items: ['a', 'b'] } });
  });

  it('a missing link is REPORTED rather than silently skipped', () => {
    // v1→v2 now ships built in, so the gap is opened one step further along: target v4 with only
    // 2→3 registered. The point of the test is unchanged — a chain that cannot complete must name
    // the missing converter instead of handing back a half-converted record.
    disposers.push(registerFormatUpgrade(2, (r) => ({ ...r, _v: 3 })));
    expect(() => upgradeFormat({ x: 1 }, 'r:model:0', 4)).toThrow(/no v3→v4 upgrader is registered/);
  });

  it('null/primitive/array values pass through untouched', () => {
    expect(upgradeFormat(undefined, 'r:model:0')).toBeUndefined();
    expect(upgradeFormat(7 as any, 'r:model:0')).toBe(7);
    expect(upgradeFormat(['a'] as any, 'r:model:0')).toEqual(['a']);
  });
});

// The records the format gate guards are the STORE's rows (K34: no journal key is read or written): a model step's `record` is
// stamped `_v` when answered and read back through `upgradeFormat` (durable-model.ts `readStep`); a tool call's row keeps its
// output as it is (`result`), a record with no version of its own.
describe('H13 — end-to-end: writes are stamped, reads are transparent', () => {
  const model = (text: string, seen?: { n: number }) => createMockModel(async () => { if (seen) seen.n++; return finalTextResult(text); });

  it('a model step is stamped on the store; a replay returns unstamped content, and a tool call row keeps its output unstamped', async () => {
    const journal = new InMemoryJournal();
    const seen = { n: 0 };
    const first = await runDurable({ runId: 'fv1', journal, model: model('hello', seen), prompt: 'x', caller: STAFF } as any);
    expect(first.text).toBe('hello');
    // RAW record (the store's row, as the engine's own read gets it before the format gate): written with a stamp
    const row = await readModelStep(journal, 'fv1', 0);
    expect(row?.state, 'setup: the step is answered on the store').toBe('succeeded');
    expect((row!.record as any)._v).toBe(JOURNAL_FORMAT_VERSION); // 🔑 written to the store with a stamp

    // Replay: the same run again is served from the store, the stamp does NOT LEAK into what the caller gets:
    const again = await runDurable({ runId: 'fv1', journal, model: model('hello', seen), prompt: 'x', caller: STAFF } as any);
    expect(again.text).toBe('hello');
    expect(JSON.stringify(again)).not.toContain('"_v"');

    // A tool's call row: its output as the tool returned it, replayed without re-executing, no stamp anywhere on it.
    const tools = new InMemoryJournal();
    let calls = 0;
    const dt = durableTool({ idempotent: true, execute: async () => { calls++; return { sonuc: 'ok' }; } }, { journal: tools, runId: 'fv1t' }, 'search');
    await dt.execute!({ q: 'x' }, { toolCallId: 'c1' });
    const sc = await scopeOf(tools, 'fv1t');
    const [rowT] = await sc.store.toolCalls.listRunCalls({ ...sc.at, runId: 'fv1t' } as never);
    expect(rowT?.result, 'the call row holds the output as it is').toEqual({ sonuc: 'ok' });
    expect(await dt.execute!({ q: 'x' }, { toolCallId: 'c1' })).toEqual({ sonuc: 'ok' });
    expect(calls).toBe(1);
  });

  it('an OLD (unstamped) succeeded tool call replays identically under new code — backward compatibility', async () => {
    const journal = new InMemoryJournal();
    // A call row settled with the output yesterday's GNL kept (no stamp, no version):
    await seedToolCall(journal, 'fv2', await seedRun(journal, 'fv2'), 'c1', { charged: 20 });
    let calls = 0;
    const dt = durableTool(
      { execute: async () => { calls++; return { charged: 99 }; } },
      { journal, runId: 'fv2' },
      'chargeCard',
    );
    expect(await dt.execute!({ amount: 20 }, { toolCallId: 'c1' })).toEqual({ charged: 20 });
    expect(calls).toBe(0); // replay — no re-execution
  });

  it('an OLD (unstamped, v1-shaped) model step replays upgraded to the current shape', async () => {
    const journal = new InMemoryJournal();
    // A step answered by yesterday's GNL: no stamp, the AI SDK v6 usage and finish-reason shapes.
    await seedModelStep(journal, 'fv2m', { content: [{ type: 'text', text: 'from the old step' }], usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 }, finishReason: 'stop' }, { end: 'none' });
    const seen = { n: 0 };
    const r = await runDurable({ runId: 'fv2m', journal, model: model('a NEW answer', seen), prompt: 'x', caller: STAFF } as any);
    expect(r.text).toBe('from the old step'); // the old record answered, converted on read
    expect(seen.n, 'the model was not asked again').toBe(0);
  });

  it('a FUTURE-version model step: replay does not silently break, JournalFormatError is thrown', async () => {
    const journal = new InMemoryJournal();
    await seedModelStep(journal, 'fv3', { _v: 99, content: [{ type: 'text', text: 'x' }], finishReason: 'stop', usage: {} }, { end: 'none' });
    await expect(runDurable({ runId: 'fv3', journal, model: model('new'), prompt: 'x', caller: STAFF } as any)).rejects.toThrow(JournalFormatError);
  });

  it('ctxGet format gate: a model key is upgraded, a proc/lock key is UNTOUCHED', async () => {
    const journal = new InMemoryJournal();
    // The replay snapshot the run loads from the store's rows is all `ctxGet` serves (consume-once).
    const ctx = { journal, runId: 'fv4', replayCache: new Map<string, unknown>([
      [runKeys.model('fv4', 0), { _v: 1, content: ['a'] }],
      ['fv4:proc:__x', { _v: 99, raw: true }],
    ]) } as any;
    // A fake-old model record + no v1→current converter is needed (v1 = current); the stamp must be stripped:
    expect(await ctxGet(ctx, runKeys.model('fv4', 0))).toEqual({ content: ['a'] });
    // proc key: even if it has _v, it does NOT ENTER the format gate (returned as-is):
    expect(await ctxGet(ctx, 'fv4:proc:__x')).toEqual({ _v: 99, raw: true });
  });
});
