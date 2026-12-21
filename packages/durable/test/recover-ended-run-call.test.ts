// `recoverEndedRunCall` (`gnl calls recover`): a call-mode call that was executing when its run reached a FINAL ending,
// whose holder is gone, is settled from the outside — by the tool's recover(), or by the operator's own verdict. Every
// fact is read back from the store's call row (`toolCalls.readCall`), never from a journal key.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, toJournal, recoverEndedRunCall, recoverErasedClaim, pendingWork } from '../src/index.js';
import { plannedSideKeys } from '../src/store/tool-calls/side-rules.js';
import type { SideKey } from '../src/store/tool-calls/side-types.js';
import { ageClaim, ageSide, eraseSides, facts, hash } from './store/tool-calls/fixture.js';
import type { Journal } from '../src/journal.js';
import { scopeOf } from '../src/store-scope.js';
import { completeRunOnStore } from '../src/outcome.js';
import { seedModelStep, seedRunningCall } from './store-seed.js';
import { rowOf } from './store/tool-calls/fixture.js';
import { wcall, xreq, ANN } from './store/tool-calls/window-fixture.js';

const toolStep = { content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'charge', input: JSON.stringify({ id: 'A' }) }] };
const callId = (runId: string) => `c-${runId}-c1`;

/** A run that reached its final ending (completed) with its call `c1` executing under a holder that stopped renewing (`ageMs`), or still renewing (0). */
async function endedRun(j: Journal, runId: string, o: { ageMs?: number; end?: boolean } = {}): Promise<number> {
  const epoch = await seedModelStep(j, runId, toolStep, { end: 'open' });
  await seedRunningCall(j, runId, epoch, 'c1', { toolName: 'charge', idempotencyKey: `k-${runId}`, claimTtlMs: 1_000, ...(o.ageMs ? { ageMs: o.ageMs } : {}) });
  if (o.end !== false) await completeRunOnStore(j as never, runId, epoch);
  return epoch;
}
async function row(j: Journal, runId: string) {
  const s = await scopeOf(j, 'test');
  return s.store.toolCalls.readCall({ ...s.at, callId: callId(runId) } as never);
}
/** THE RESOLUTION COLUMNS of the call's row (who declared it ran, and the note). */
async function resolution(j: Journal, runId: string) {
  const s = await scopeOf(j, 'test');
  return rowOf(s.store, 'tool_calls', { org_id: s.at.orgId ?? '', call_id: callId(runId) }, { declared_by: 'text', declared_note: 'text' });
}
const found = (output: unknown) => ({ toolOf: () => ({ recover: async () => ({ done: true, output }) }) });
const notFound = { toolOf: () => ({ recover: async () => ({ done: false }) }) };
const fresh = () => toJournal(new InMemoryStorage().runs);
const ID = { runId: 'r1', toolCallId: 'c1' };

describe('recoverEndedRunCall', () => {
  it('the tool\'s recover() found the effect: the call is settled succeeded with its output', async () => {
    const j = fresh();
    await endedRun(j, 'r1', { ageMs: 60_000 });
    expect(await recoverEndedRunCall(j, ID, found({ charged: 'A' }))).toBe('ran');
    expect(await row(j, 'r1')).toMatchObject({ state: 'succeeded', result: { charged: 'A' } });
    expect(await recoverEndedRunCall(j, ID, found({ charged: 'A' }))).toBe('not-open');
  });

  it('the tool\'s recover() found nothing: the call is recorded as not run, with who said it', async () => {
    const j = fresh();
    await endedRun(j, 'r1', { ageMs: 60_000 });
    expect(await recoverEndedRunCall(j, ID, notFound)).toBe('not-run');
    expect(await row(j, 'r1')).toMatchObject({ state: 'canceled', declaredNotDone: { by: 'recover()' } });
  });

  it('the operator\'s "ran" is recorded as a declaration (who, and the note); "did not run" names who said it', async () => {
    const a = fresh();
    await endedRun(a, 'r1', { ageMs: 60_000 });
    expect(await recoverEndedRunCall(a, ID, { operator: { ran: true, by: 'ops', note: 'seen in the gateway' } })).toBe('ran');
    expect(await row(a, 'r1')).toMatchObject({ state: 'succeeded', result: { declaredDone: true, by: 'ops', note: 'seen in the gateway' } });
    expect(await resolution(a, 'r1')).toEqual({ declared_by: 'ops', declared_note: 'seen in the gateway' });
    const b = fresh();
    await endedRun(b, 'r1', { ageMs: 60_000 });
    expect(await recoverEndedRunCall(b, ID, { operator: { ran: false, by: 'ops' } })).toBe('not-run');
    expect(await row(b, 'r1')).toMatchObject({ state: 'canceled', declaredNotDone: { by: 'ops' } });
  });

  it('a call whose holder is still renewing is refused ("still-running") and nothing is written, whichever verdict is given', async () => {
    const j = fresh();
    await endedRun(j, 'r1');
    const before = await row(j, 'r1');
    expect(await recoverEndedRunCall(j, ID, { operator: { ran: false, by: 'ops' } })).toBe('still-running');
    expect(await recoverEndedRunCall(j, ID, found({ x: 1 }))).toBe('still-running');
    expect(await row(j, 'r1')).toEqual(before);
    expect(before!.state).toBe('running');
  });

  it('a run that has not ended is refused ("not-ended"), nothing written', async () => {
    const j = fresh();
    await endedRun(j, 'r1', { ageMs: 60_000, end: false });
    const before = await row(j, 'r1');
    expect(await recoverEndedRunCall(j, ID, { operator: { ran: true, by: 'ops' } })).toBe('not-ended');
    expect(await row(j, 'r1')).toEqual(before);
  });

  it('no verdict writes nothing: a tool with no recover(), one that throws, one that cannot tell, and no tool at all', async () => {
    const j = fresh();
    await endedRun(j, 'r1', { ageMs: 60_000 });
    const before = await row(j, 'r1');
    expect(await recoverEndedRunCall(j, ID, { toolOf: () => ({}) })).toBe('unknown');
    expect(await recoverEndedRunCall(j, ID, { toolOf: () => ({ recover: async () => { throw new Error('gateway down'); } }) })).toBe('unknown');
    expect(await recoverEndedRunCall(j, ID, { toolOf: () => ({ recover: async () => ({ done: 'maybe' }) }) })).toBe('unknown');
    expect(await recoverEndedRunCall(j, ID, { toolOf: () => undefined })).toBe('unknown');
    expect(await recoverEndedRunCall(j, ID, {})).toBe('unknown');
    expect(await row(j, 'r1')).toEqual(before);
  });

  it('an unknown run and an unknown call write nothing', async () => {
    const j = fresh();
    await endedRun(j, 'r1', { ageMs: 60_000 });
    const before = await row(j, 'r1');
    expect(await recoverEndedRunCall(j, { runId: 'nope', toolCallId: 'c1' }, { operator: { ran: true, by: 'ops' } })).toBe('no-call');
    expect(await recoverEndedRunCall(j, { runId: 'r1', toolCallId: 'nope' }, { operator: { ran: true, by: 'ops' } })).toBe('no-call');
    expect(await row(j, 'r1')).toEqual(before);
  });

  it('a windowed call is refused ("windowed"): its record is the window\'s, not the run\'s', async () => {
    const j = fresh();
    const s = await scopeOf(j, 'test');
    const epoch = await seedModelStep(j, 'rw', toolStep, { end: 'open' });
    const call = wcall('rw', epoch, 'c1');
    const key = xreq('rw');
    const taken = await s.store.toolCalls.takeWindow({ ...s.at, call, key, owner: ANN, holdId: 'h-w', claimTtlMs: 1_000 } as never);
    expect(taken.outcome).toBe('taken');
    await completeRunOnStore(j as never, 'rw', epoch);
    const before = await s.store.toolCalls.readWindow({ ...s.at, key } as never);
    expect(await recoverEndedRunCall(j, { runId: 'rw', toolCallId: 'c1' }, { operator: { ran: true, by: 'ops' } })).toBe('windowed');
    expect(await s.store.toolCalls.readWindow({ ...s.at, key } as never)).toEqual(before);
  });

  it('a call of an unregistered organization is recovered through its scope, the run id relative to it', async () => {
    const root = fresh();
    const { withOrg } = await import('../src/index.js');
    const acme = withOrg(root, 'acme') as Journal;
    const epoch = await seedModelStep(acme, 'r1', toolStep, { end: 'open' });
    await seedRunningCall(acme, 'r1', epoch, 'c1', { toolName: 'charge', idempotencyKey: 'k-1', claimTtlMs: 1_000, ageMs: 60_000, orgId: 'acme' });
    await completeRunOnStore(acme as never, 'r1', epoch);
    expect(await recoverEndedRunCall(root, { ...ID, scope: 'acme' }, found({ ok: 1 }))).toBe('ran');
    expect(await row(acme, 'r1')).toMatchObject({ state: 'succeeded', result: { ok: 1 } });
  });

  // THE SIDE ROWS OF EACH VERDICT, once. The call's attempt planned a duplicate marker and a cross-channel id at its claim
  // (`side_records` on its row) and holds both; the run then ended with the call still executing.
  describe('the side rows the call\'s attempt held', () => {
    const IDENTITY = { order: '1' };
    const plan = (runId: string) => ({
      by: { runId, toolCallId: 'c1', key: `${runId}:tool:c1` },
      dupKey: `${runId}:proc:dup-charge-${hash(7)}`,
      xid: { resourceId: 'ann', toolName: 'charge', identity: IDENTITY, amounts: { usd: 5 }, channel: 'web' },
    });
    async function endedWithSides(j: Journal, runId: string): Promise<{ keys: SideKey[] }> {
      const s = await scopeOf(j, 'test');
      const epoch = await seedModelStep(j, runId, toolStep, { end: 'open' });
      const call = facts(runId, 'c1', { idempotencyKey: `k-${runId}` });
      const taken = await s.store.toolCalls.takeClaim({ ...s.at, runId, attemptEpoch: epoch, call, claimTtlMs: 1_000, holdId: `h-${runId}`, sideRecords: plan(runId) } as never);
      if (taken.outcome !== 'taken') throw new Error(JSON.stringify(taken));
      const keys = plannedSideKeys(plan(runId));
      expect(keys.map((k) => k.kind)).toEqual(['dup', 'xid']);
      for (const k of keys) {
        const claimed = await s.store.toolCalls.claimSide({ ...s.at, runId, holder: taken.holder, claimTtlMs: 1_000, side: k as never, toolCallId: 'c1', ...(k.kind === 'xid' ? { xid: { identity: IDENTITY, amounts: { usd: 5 }, channel: 'web' } } : {}) } as never);
        expect(claimed).toEqual({ outcome: 'claimed' });
      }
      await ageClaim(s.store, '', call.callId, 60_000);
      await completeRunOnStore(j as never, runId, epoch);
      return { keys };
    }
    const sides = async (j: Journal, keys: SideKey[]) => { const s = await scopeOf(j, 'test'); return Promise.all(keys.map((k) => s.store.toolCalls.readSide({ ...s.at, ...k } as never))); };

    it('"ran" lands on each planned row by the one rule, once: a second answer finds the call settled and the rows as they were', async () => {
      const j = fresh();
      const { keys } = await endedWithSides(j, 'r1');
      expect(await recoverEndedRunCall(j, ID, { operator: { ran: true, by: 'ops' } })).toBe('ran');
      const after = await sides(j, keys);
      expect(after.map((r) => r?.state)).toEqual(['succeeded', 'succeeded']);
      expect(after.every((r) => r?.holderCallId === callId('r1'))).toBe(true);
      expect(await recoverEndedRunCall(j, ID, { operator: { ran: true, by: 'ops' } })).toBe('not-open');
      expect(await recoverEndedRunCall(j, ID, { operator: { ran: false, by: 'ops' } })).toBe('not-open');
      expect(await sides(j, keys)).toEqual(after);
    });

    it('"did not run" gives the rows back, once: the call will not run again, so a later caller is not blocked by them', async () => {
      const j = fresh();
      const { keys } = await endedWithSides(j, 'r1');
      expect(await recoverEndedRunCall(j, ID, { operator: { ran: false, by: 'ops' } })).toBe('not-run');
      const after = await sides(j, keys);
      expect(after.map((r) => r?.state)).toEqual(['released', 'released']);
      expect(await recoverEndedRunCall(j, ID, { operator: { ran: false, by: 'ops' } })).toBe('not-open');
      expect(await sides(j, keys)).toEqual(after);
    });

    it('the tool\'s recover() writes the rows by the same rules (found: succeeded; not found: given back)', async () => {
      const a = fresh();
      const ka = (await endedWithSides(a, 'r1')).keys;
      expect(await recoverEndedRunCall(a, ID, found({ charged: 'A' }))).toBe('ran');
      expect((await sides(a, ka)).map((r) => r?.state)).toEqual(['succeeded', 'succeeded']);
      const b = fresh();
      const kb = (await endedWithSides(b, 'r1')).keys;
      expect(await recoverEndedRunCall(b, ID, notFound)).toBe('not-run');
      expect((await sides(b, kb)).map((r) => r?.state)).toEqual(['released', 'released']);
    });
  });

  // AN ERASED CLAIM WITH NO CALL ROW, named by the key the listing gives (`gnl calls recover --claim`): the operator's verdict only.
  describe('an erased claim, by the key `pendingWork` lists', () => {
    const DUP: SideKey = { kind: 'dup', scopeKind: 'request', scopeId: 'r1', toolName: 'charge', digest: hash(7) };
    async function erased(j: Journal, ttlMs = 1_000): Promise<void> {
      const s = await scopeOf(j, 'test');
      const epoch = await seedModelStep(j, 'r1', toolStep, { end: 'open' });
      const taken = await s.store.toolCalls.takeClaim({ ...s.at, runId: 'r1', attemptEpoch: epoch, call: facts('r1', 'c1'), claimTtlMs: ttlMs, holdId: 'h-1' } as never);
      if (taken.outcome !== 'taken') throw new Error(JSON.stringify(taken));
      expect(await s.store.toolCalls.claimSide({ ...s.at, runId: 'r1', holder: taken.holder, claimTtlMs: ttlMs, side: DUP as never, toolCallId: 'c1' } as never)).toEqual({ outcome: 'claimed' });
      await eraseSides(s.store, '');
      // The run is gone from the work in hand: only the claim is left (so what blocks, if anything, is not the run).
      await completeRunOnStore(j as never, 'r1', epoch);
    }
    const read = async (j: Journal) => { const s = await scopeOf(j, 'test'); return s.store.toolCalls.readSide({ ...s.at, ...DUP } as never); };
    const keyOf = async (j: Journal) => { const [c] = (await pendingWork(j)).erasedClaims; return { kind: c!.kind, scopeKind: c!.scopeKind, scopeId: c!.scopeId, toolName: c!.toolName, keyHash: c!.keyHash }; };

    it('it is listed without blocking; "ran" settles it, "did not run" removes it; each answers once and it leaves the list', async () => {
      const a = fresh();
      await erased(a);
      const p = await pendingWork(a);
      expect(p.erasedClaims).toHaveLength(1);
      expect(p.blocking).toBe(false);
      const ka = await keyOf(a);
      expect(await recoverErasedClaim(a, { key: ka }, { ran: true })).toBe('ran');
      expect((await read(a))!.settledAt).not.toBeNull();
      expect((await pendingWork(a)).erasedClaims).toEqual([]);
      expect(await recoverErasedClaim(a, { key: ka }, { ran: true })).toBe('settled');
      const b = fresh();
      await erased(b);
      const kb = await keyOf(b);
      const s = await scopeOf(b, 'test');
      await ageSide(s.store, '', 3_600_000);
      expect((await pendingWork(b)).erasedClaims[0]!.holderAlive).toBe(false);
      expect(await recoverErasedClaim(b, { key: kb }, { ran: false })).toBe('not-run');
      expect(await read(b)).toBeUndefined();
      expect((await pendingWork(b)).erasedClaims).toEqual([]);
      expect(await recoverErasedClaim(b, { key: kb }, { ran: false })).toBe('no-claim');
    });

    it('a holder that still renews is listed alive and "did not run" is refused', async () => {
      const j = fresh();
      await erased(j, 600_000);
      expect((await pendingWork(j)).erasedClaims[0]).toMatchObject({ holderAlive: true });
      expect(await recoverErasedClaim(j, { key: await keyOf(j) }, { ran: false })).toBe('still-running');
      expect(await read(j)).toMatchObject({ state: 'erased' });
    });

    it('an unknown key writes nothing; a claim whose call is still there is not an erased claim', async () => {
      const j = fresh();
      const s = await scopeOf(j, 'test');
      const epoch = await seedModelStep(j, 'r1', toolStep, { end: 'open' });
      const taken = await s.store.toolCalls.takeClaim({ ...s.at, runId: 'r1', attemptEpoch: epoch, call: facts('r1', 'c1'), claimTtlMs: 60_000, holdId: 'h-1' } as never);
      if (taken.outcome !== 'taken') throw new Error(JSON.stringify(taken));
      await s.store.toolCalls.claimSide({ ...s.at, runId: 'r1', holder: taken.holder, claimTtlMs: 60_000, side: DUP as never, toolCallId: 'c1' } as never);
      expect((await pendingWork(j)).erasedClaims).toEqual([]);
      const ghost = { ...DUP, keyHash: 'ab'.repeat(32) };
      expect(await recoverErasedClaim(j, { key: ghost }, { ran: true })).toBe('no-claim');
      const { rowOf } = await import('./store/tool-calls/fixture.js');
      const raw = await rowOf(s.store, 'call_claims', { org_id: '', kind: 'dup' }, { key_hash: 'bytes' });
      expect(await recoverErasedClaim(j, { key: { ...DUP, keyHash: (raw!.key_hash as Buffer).toString('hex') } }, { ran: false })).toBe('not-erased');
      expect((await read(j))!.state).toBe('in_flight');
    });
  });
});
