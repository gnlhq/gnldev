// "write a run's limits" (§4.2 Limits columns; today `resolveProtections`' tightening by `putIfMatch` on `:input`,
// `run.ts:3419-3441`, `heldNetworkLimits`, `registry.ts:1470-1482`) and THE FROZEN INPUT'S HASH (today `:input.hash`,
// `run.ts:1149`) on every store: written at birth, tightened under the right version, a stale version refused with
// nothing written, `override` replacing whole, the value surviving a reopen, a race of writers (one wins, the rest are
// told), the owner record rebuilt with the limits, and the freeze writing the hash first-wins and reading it back.
import { expect } from 'vitest';
import { user } from '../../../src/contract/identity.js';
import { StoreValueError } from '../../../src/store/errors.js';
import type { AdmitRunInput } from '../../../src/store/admission/types.js';
import { withFreshStore } from '../harness.js';
import { eachLeg, rowOf } from './fixture.js';

const O = 'org-a';
const agent = (runId: string, extra: Partial<AdmitRunInput> = {}): AdmitRunInput => ({ orgId: O, runId, caller: user('ann'), kind: 'agent', startedBy: 'direct', entityName: 'helper', ...extra });
const BIRTH = { maxCostUsd: 2.5, maxTokens: 10_000, maxToolCalls: 20, loopMaxRepeats: 3, loopOnRepeat: 'block', toolPolicy: 'strict', exclusiveModelStep: true, exclusiveModelStepTtlMs: 30_000, replayDisclosure: 'explain', maxSteps: 12, limitsSource: 'birth' } as const;
const { limitsSource: _s, ...BIRTH_VALUES } = BIRTH;

eachLeg('a run\'s limits tightening', (leg, it) => {
  it('written at birth, then tightened under the right version: whole, `tightened`, version 1 then 2', () => withFreshStore(leg, async (s) => {
    await s.admission.admit(agent('t1', { details: { limits: BIRTH } }));
    expect(await s.admission.readRunLimits({ orgId: O, runId: 't1' })).toEqual(BIRTH);
    // The birth has no version: the writer read none.
    const first = await s.admission.writeRunLimits({ orgId: O, runId: 't1', source: 'tightened', limits: { ...BIRTH_VALUES, maxTokens: 4_000, maxToolCalls: 5 } });
    expect(first).toEqual({ outcome: 'written', version: 1 });
    expect(await s.admission.readRunLimits({ orgId: O, runId: 't1' })).toEqual({ ...BIRTH_VALUES, maxTokens: 4_000, maxToolCalls: 5, limitsSource: 'tightened', limitsVersion: 1 });
    // A column the value leaves out is NULL (the record is written whole): the loop detection is gone from the columns.
    const { loopMaxRepeats: _a, loopOnRepeat: _b, ...rest } = BIRTH_VALUES;
    expect(await s.admission.writeRunLimits({ orgId: O, runId: 't1', source: 'tightened', expectedVersion: 1, limits: { ...rest, maxTokens: 3_000 } })).toEqual({ outcome: 'written', version: 2 });
    expect(await s.admission.readRunLimits({ orgId: O, runId: 't1' })).toEqual({ ...rest, maxTokens: 3_000, limitsSource: 'tightened', limitsVersion: 2 });
  }));

  it('`override` replaces the limits and says so; the guards of the run that were not named are NULL again', () => withFreshStore(leg, async (s) => {
    await s.admission.admit(agent('o1', { details: { limits: BIRTH } }));
    expect(await s.admission.writeRunLimits({ orgId: O, runId: 'o1', source: 'override', limits: { maxTokens: 50_000, maxSteps: 12, sideEffectDuplicates: { mode: 'refuse' } } })).toEqual({ outcome: 'written', version: 1 });
    expect(await s.admission.readRunLimits({ orgId: O, runId: 'o1' })).toEqual({ maxTokens: 50_000, maxSteps: 12, sideEffectDuplicates: { mode: 'refuse' }, limitsSource: 'override', limitsVersion: 1 });
    // A tightening after the override is a tightening: the source follows the last writer.
    expect(await s.admission.writeRunLimits({ orgId: O, runId: 'o1', source: 'tightened', expectedVersion: 1, limits: { maxTokens: 40_000, maxSteps: 12, sideEffectDuplicates: { mode: 'refuse' } } })).toEqual({ outcome: 'written', version: 2 });
    expect(await s.admission.readRunLimits({ orgId: O, runId: 'o1' })).toMatchObject({ maxTokens: 40_000, limitsSource: 'tightened', limitsVersion: 2 });
  }));

  it('a stale version is refused and nothing is written; a run without a row is told so', () => withFreshStore(leg, async (s) => {
    await s.admission.admit(agent('s1', { details: { limits: BIRTH } }));
    await s.admission.writeRunLimits({ orgId: O, runId: 's1', source: 'tightened', limits: { ...BIRTH_VALUES, maxTokens: 4_000 } });
    const kept = await s.admission.readRunLimits({ orgId: O, runId: 's1' });
    // The writer that read "no version" and the one that read 7: both are behind version 1.
    expect(await s.admission.writeRunLimits({ orgId: O, runId: 's1', source: 'tightened', limits: { maxTokens: 1 } })).toEqual({ outcome: 'stale' });
    expect(await s.admission.writeRunLimits({ orgId: O, runId: 's1', source: 'override', expectedVersion: 7, limits: { maxTokens: 1 } })).toEqual({ outcome: 'stale' });
    expect(await s.admission.writeRunLimits({ orgId: O, runId: 's1', source: 'tightened', expectedVersion: 0, limits: { maxTokens: 1 } })).toEqual({ outcome: 'stale' });
    expect(await s.admission.readRunLimits({ orgId: O, runId: 's1' })).toEqual(kept);
    expect(await s.admission.writeRunLimits({ orgId: O, runId: 'nobody', source: 'tightened', limits: { maxTokens: 1 } })).toEqual({ outcome: 'no-run' });
  }));

  it('the value gates: a source that is neither, a source or version inside the value, a fraction where a count is whole', () => withFreshStore(leg, async (s) => {
    await s.admission.admit(agent('g1', { details: { limits: BIRTH } }));
    const write = (extra: Record<string, unknown>) => s.admission.writeRunLimits({ orgId: O, runId: 'g1', source: 'tightened', limits: {}, ...extra } as never);
    await expect(write({ source: 'birth' })).rejects.toBeInstanceOf(StoreValueError);
    await expect(write({ limits: { limitsVersion: 9 } })).rejects.toBeInstanceOf(StoreValueError);
    await expect(write({ limits: { limitsSource: 'birth' } })).rejects.toBeInstanceOf(StoreValueError);
    await expect(write({ limits: { maxToolCalls: 2.5 } })).rejects.toBeInstanceOf(StoreValueError);
    await expect(write({ expectedVersion: -1 })).rejects.toBeInstanceOf(StoreValueError);
    expect(await s.admission.readRunLimits({ orgId: O, runId: 'g1' })).toEqual(BIRTH);
  }));

  it('the tightened limits survive a reopen of the store', async () => {
    if (leg.memory) return; // an in-memory database cannot be reopened; the file leg runs the same case
    const t = await leg.fresh();
    const a = await t.open();
    await a.admission.admit(agent('p1', { details: { limits: BIRTH } }));
    await a.admission.writeRunLimits({ orgId: O, runId: 'p1', source: 'tightened', limits: { ...BIRTH_VALUES, maxTokens: 4_000 } });
    await a.close();
    const b = await t.open();
    try {
      expect(await b.admission.readRunLimits({ orgId: O, runId: 'p1' })).toEqual({ ...BIRTH_VALUES, maxTokens: 4_000, limitsSource: 'tightened', limitsVersion: 1 });
      // The next writer reads version 1 and moves it on.
      expect(await b.admission.writeRunLimits({ orgId: O, runId: 'p1', source: 'tightened', expectedVersion: 1, limits: { maxTokens: 10 } })).toEqual({ outcome: 'written', version: 2 });
    } finally { await b.close(); }
  });

  it('a race of writers on one version: exactly one wins, the rest are told stale, and the stored value is the winner\'s', () => withFreshStore(leg, async (s) => {
    for (const n of [2, 4, 8]) {
      const id = `race-${n}`;
      await s.admission.admit(agent(id, { details: { limits: BIRTH } }));
      const out = await Promise.all(Array.from({ length: n }, (_, k) => s.admission.writeRunLimits({ orgId: O, runId: id, source: 'tightened', limits: { maxTokens: 1000 + k } })));
      const won = out.map((o, k) => ({ o, k })).filter((x) => x.o.outcome === 'written');
      expect(won).toHaveLength(1);
      expect(out.filter((o) => o.outcome === 'stale')).toHaveLength(n - 1);
      expect(won[0]!.o).toEqual({ outcome: 'written', version: 1 });
      expect(await s.admission.readRunLimits({ orgId: O, runId: id })).toEqual({ maxTokens: 1000 + won[0]!.k, limitsSource: 'tightened', limitsVersion: 1 });
    }
  }));

  it('the owner record is rebuilt with the limits by `protectionFields` names, and with the tightening after it', () => withFreshStore(leg, async (s) => {
    await s.admission.admit(agent('rb', { details: { limits: { ...BIRTH, sideEffectDuplicates: { mode: 'refuse' } } } }));
    const rec = (id: string) => s.admission.runOwnerOf({ orgId: O, runId: id }).then((o) => (o.state === 'owned' ? o.record : undefined));
    expect(await rec('rb')).toMatchObject({
      limits: { maxCostUsd: 2.5, maxTokens: 10_000, maxToolCalls: 20, loopDetection: { maxRepeats: 3, onRepeat: 'block' }, sideEffectDuplicates: { mode: 'refuse' } },
      toolPolicy: 'strict', exclusiveModelStep: { ttlMs: 30_000 }, replayDisclosure: 'explain', maxSteps: 12,
    });
    await s.admission.writeRunLimits({ orgId: O, runId: 'rb', source: 'tightened', limits: { maxTokens: 4_000, toolPolicy: 'strict' } });
    const after = (await rec('rb')) as Record<string, unknown>;
    expect(after.limits).toEqual({ maxTokens: 4_000 });
    expect(after).toMatchObject({ toolPolicy: 'strict' });
    expect(after).not.toHaveProperty('maxSteps');
    expect(after).not.toHaveProperty('exclusiveModelStep');
    // A run that recorded no limits has none in its record (today's record without `limits`); `legacy_absent` says nothing either.
    await s.admission.admit(agent('rb-none'));
    expect(await rec('rb-none')).not.toHaveProperty('limits');
    await s.admission.admit(agent('rb-absent', { details: { limits: { limitsSource: 'legacy_absent' } } }));
    expect(await rec('rb-absent')).not.toHaveProperty('limits');
    // `exclusive_model_step` true without a ttl is today's `{}`.
    await s.admission.admit(agent('rb-ems', { details: { limits: { exclusiveModelStep: true, limitsSource: 'birth' } } }));
    expect(await rec('rb-ems')).toMatchObject({ limits: {}, exclusiveModelStep: {} });
  }));
});

eachLeg('the frozen input\'s hash', (leg, it) => {
  const HASH = 'ab'.repeat(32);
  it('the freeze writes the hash and its form, and the frozen request and the owner record read them back', () => withFreshStore(leg, async (s) => {
    const a = await s.admission.admit(agent('h1'));
    expect(await s.messages.freezeInput({ orgId: O, runId: 'h1', attemptEpoch: a.attemptEpoch, freeze: { input: { prompt: 'hi' }, inputHash: { hash: HASH, form: 'json' } } })).toBe('frozen');
    const frozen = await s.admission.readFrozenRequest({ orgId: O, runId: 'h1' });
    expect(frozen?.inputHash?.toString('hex')).toBe(HASH);
    expect(frozen?.inputHashForm).toBe('json');
    expect(await rowOf(s, 'run_details', { org_id: O, run_id: 'h1' }, { input_hash_form: 'text' })).toEqual({ input_hash_form: 'json' });
    const owner = await s.admission.runOwnerOf({ orgId: O, runId: 'h1' });
    expect(owner.state === 'owned' && owner.record).toMatchObject({ prompt: 'hi', inputHash: HASH });
    // The bytes spelling is the same hash.
    const b = await s.admission.admit(agent('h2'));
    await s.messages.freezeInput({ orgId: O, runId: 'h2', attemptEpoch: b.attemptEpoch, freeze: { input: { prompt: 'hi' }, inputHash: { hash: Buffer.from(HASH, 'hex'), form: 'args' } } });
    expect((await s.admission.readFrozenRequest({ orgId: O, runId: 'h2' }))?.inputHash?.toString('hex')).toBe(HASH);
    const own2 = await s.admission.runOwnerOf({ orgId: O, runId: 'h2' });
    expect(own2.state === 'owned' && own2.record).toMatchObject({ inputArgsHash: HASH });
  }));

  it('first wins: a second freeze keeps the first input and hash, and a hash already on the row is not overwritten', () => withFreshStore(leg, async (s) => {
    const a = await s.admission.admit(agent('h3'));
    await s.messages.freezeInput({ orgId: O, runId: 'h3', attemptEpoch: a.attemptEpoch, freeze: { input: { prompt: 'one' }, inputHash: { hash: HASH, form: 'json' } } });
    expect(await s.messages.freezeInput({ orgId: O, runId: 'h3', attemptEpoch: a.attemptEpoch, freeze: { input: { prompt: 'two' }, inputHash: { hash: 'cd'.repeat(32), form: 'args' } } })).toBe('kept');
    const frozen = await s.admission.readFrozenRequest({ orgId: O, runId: 'h3' });
    expect(frozen?.inputHash?.toString('hex')).toBe(HASH);
    expect(frozen?.inputHashForm).toBe('json');
    // A workflow run's admission wrote its digest first: the freeze fills only a NULL (the same rule as the work key).
    await s.admission.admit({ orgId: O, runId: 'h4', caller: user('ann'), kind: 'workflow', startedBy: 'direct', entityName: 'wf', details: { inputHash: { hash: HASH, form: 'json' } } });
    await s.messages.freezeInput({ orgId: O, runId: 'h4', attemptEpoch: 1, freeze: { input: { prompt: 'x' }, inputHash: { hash: 'cd'.repeat(32), form: 'args' } } });
    const wf = await s.admission.readFrozenRequest({ orgId: O, runId: 'h4' });
    expect(wf?.inputHash?.toString('hex')).toBe(HASH);
    expect(wf?.inputHashForm).toBe('json');
  }));

  it('a freeze without a hash leaves the columns NULL; a hash that is not 32 bytes or a form that is neither is refused', () => withFreshStore(leg, async (s) => {
    const a = await s.admission.admit(agent('h5'));
    await expect(s.messages.freezeInput({ orgId: O, runId: 'h5', attemptEpoch: a.attemptEpoch, freeze: { input: { prompt: 'x' }, inputHash: { hash: 'ab', form: 'json' } } })).rejects.toBeInstanceOf(StoreValueError);
    await expect(s.messages.freezeInput({ orgId: O, runId: 'h5', attemptEpoch: a.attemptEpoch, freeze: { input: { prompt: 'x' }, inputHash: { hash: HASH, form: 'raw' as never } } })).rejects.toBeInstanceOf(StoreValueError);
    expect(await s.messages.freezeInput({ orgId: O, runId: 'h5', attemptEpoch: a.attemptEpoch, freeze: { input: { prompt: 'x' } } })).toBe('frozen');
    const frozen = await s.admission.readFrozenRequest({ orgId: O, runId: 'h5' });
    expect(frozen?.inputHash).toBeUndefined();
    expect(frozen?.inputHashForm).toBeUndefined();
  }));

  it('the write-ahead of the first message freezes the hash with the input', () => withFreshStore(leg, async (s) => {
    const a = await s.admission.admit(agent('h6', { threadId: 'th-h6' }));
    const out = await s.messages.writeAhead({
      orgId: O, runId: 'h6', attemptEpoch: a.attemptEpoch, threadId: 'th-h6', user: { batchKey: 'mem-user-appended:h6', messages: [{ role: 'user', content: 'hi', text: 'hi' }] },
      freeze: { input: { prompt: 'hi' }, inputHash: { hash: HASH, form: 'json' } },
    });
    expect(out).toMatchObject({ outcome: 'stored', frozen: true });
    expect((await s.admission.readFrozenRequest({ orgId: O, runId: 'h6' }))?.inputHash?.toString('hex')).toBe(HASH);
  }, { packages: ['memory'] }));
});
