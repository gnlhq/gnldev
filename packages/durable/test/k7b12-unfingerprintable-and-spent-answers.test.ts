// K-7b round 12.
// B78: a `gnl.run` whose content cannot be fingerprinted (a cycle) fails as on the base and leaves NOTHING behind that the
//      base would not leave: no birth record before the failure. Base (2cf7b992, MEASURED): the TypeError is thrown before
//      the birth, no key of the run is written. Tip 90e34d6a (verifier finding 6): `<id>:input` is left behind.
// B79 (an answer `approvalScope: 'attempt'` had spent, sent with other content): removed by ruling S-1 (the option is
//      gone, K-1; no answer is spent any more).
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { z } from 'zod';
import { InMemoryStorage, toJournal } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { runDurable } from '../src/run.js';
import { frozenRequestOf, runOwnerOf } from '../src/run-identity.js';
import { createGnl } from '../src/registry.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { captureWarnings, type Captured } from './k7b2/warnings.js';

let w: Captured;
const ends: Array<() => unknown> = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });
const STORES: Array<[string, () => any]> = [
  ['in-memory', () => toJournal(new InMemoryStorage().runs)],
  ['sqlite', () => { const s = new SqliteStorage(':memory:'); ends.push(() => s.close()); return toJournal(s.runs); }],
];
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const outcome = (p: Promise<any>) => p.then((r) => ({ ok: true as const, text: r?.text as string | undefined }), (e: { name?: string }) => ({ ok: false as const, err: e?.name ?? String(e) }));

describe.each(STORES)('K-7b B78: gnl.run with content that cannot be fingerprinted — %s', (_s, make) => {
  it('a cyclic message: the call fails as on the base (TypeError) and no key of the run is left behind; a later valid call runs', async () => {
    const j = make(); const id = `k7b12-cyc-${unique()}`;
    const gnl = createGnl({ journal: j, agents: { a: { model: createMockModel(async () => finalTextResult('ok')) as never, maxSteps: 2 } } });
    const msg: any = { role: 'user', content: 'K7B12 cyclic' }; msg.self = msg;
    const r = await outcome(gnl.run('a', { runId: id, messages: [msg] } as never));
    expect(r, 'UNCHANGED: the call fails as on the base').toMatchObject({ ok: false, err: 'TypeError' });
    expect(await j.readRun(id), 'B78: nothing of the run is written before the failure (as on the base)').toEqual([]);
    expect((await runOwnerOf(j, id)).state, 'B78: the id has no owner, no birth record').toBe('missing');
    expect((await frozenRequestOf(j, id))?.hasInput ?? false, 'B78: no frozen request of the run').toBe(false);
    expect(await outcome(gnl.run('a', { runId: id, prompt: 'K7B12 valid' } as never)), 'a later valid call runs').toMatchObject({ ok: true, text: 'ok' });
    expect((await j.readRun(id)).length, 'the same reads see a run once it exists (the empty answers above were not blind)').toBeGreaterThan(0);
  });
});
