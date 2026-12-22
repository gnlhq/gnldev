// "recover a call of an ended run" on every store, the parts the verdict of an ended run's call leaves beside the call:
// the ERASED CLAIM with no call row (`endings.recoverErasedClaim`, ruling NR4: named by its key, the operator's verdict
// only) and the WAKE of a run parked on the call (`endings.recoverEndedCall` writes a verdict as a person's answer does).
import { expect } from 'vitest';
import { withFreshStore } from '../harness.js';
import type { Store } from '../../../src/store/port.js';
import type { SideKey } from '../../../src/store/tool-calls/side-types.js';
import type { Holder } from '../../../src/store/tool-calls/types.js';
import { admitRun, ageClaim, ageSide, claimed, eachLeg, eraseSides, facts, hash, rowOf, seedClaim, setRunState } from '../tool-calls/fixture.js';
import { setAwaits } from '../reads/fixture.js';

const O = 'org-e';
const DUP: SideKey = { kind: 'dup', scopeKind: 'request', scopeId: 'r1', toolName: 'charge', digest: hash(7) };
const XID: SideKey = { kind: 'xid', scopeKind: 'subject', scopeId: 'ann', toolName: 'charge', digest: hash(9) };

async function holder(s: Store, epoch: number, runId: string, t: string): Promise<Holder> {
  return claimed(s, O, runId, epoch, facts(runId, t), 60_000);
}
const claimSide = (s: Store, runId: string, h: Holder, t: string, side: SideKey, extra: Record<string, unknown> = {}) =>
  s.toolCalls.claimSide({ orgId: O, runId, holder: h, claimTtlMs: 60_000, side: side as never, toolCallId: t, ...extra });
const side = (s: Store, k: SideKey) => s.toolCalls.readSide({ orgId: O, ...k });

/** The erased claims the store lists for `orgId`. */
const listed = (s: Store, orgId = O) => s.endings.listErasedClaims({ orgId });
/** The one claim `kind` listed, as the key the command takes. */
async function keyOf(s: Store, kind: 'dup' | 'xid' = 'dup', orgId = O) {
  const c = (await listed(s, orgId)).find((x) => x.kind === kind);
  if (!c) throw new Error('no erased claim listed');
  return { kind: c.kind, scopeKind: c.scopeKind, scopeId: c.scopeId, toolName: c.toolName, keyHash: c.keyHash };
}

eachLeg('endings: erased claims are listed, and recovered by the key the listing gives', (leg, it) => {
  it('a run erased while a call is in flight leaves one erased, unsettled claim: listed once, its key_hash the row\'s, its holder alive while it renews and dead when it does not', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h = await holder(s, e, 'r1', 't1');
    await claimSide(s, 'r1', h, 't1', DUP);
    expect(await listed(s)).toEqual([]);
    await eraseSides(s, O);
    const rows = await listed(s);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'dup', scopeKind: 'request', scopeId: 'r1', toolName: 'charge', liveByAge: true, holder: { holdId: h.holdId } });
    expect(rows[0]!.keyHash).toMatch(/^[0-9a-f]{64}$/);
    const raw = await rowOf(s, 'call_claims', { org_id: O, kind: 'dup' }, { key_hash: 'bytes' });
    expect(rows[0]!.keyHash).toBe((raw!.key_hash as Buffer).toString('hex'));
    await ageSide(s, O, 3_600_000);
    expect((await listed(s))[0]).toMatchObject({ liveByAge: false });
  }));

  it('not listed: a settled erased row, a non-erased row, an idem row, a mark, and another organization\'s rows (each listed only under its own organization)', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    await claimSide(s, 'r1', await holder(s, e, 'r1', 't1'), 't1', DUP);
    // A second, settled erased row.
    const e2 = await admitRun(s, O, 'r2');
    await claimSide(s, 'r2', await holder(s, e2, 'r2', 't1'), 't1', { ...DUP, scopeId: 'r2' });
    // Rows that are not claims in doubt.
    await seedClaim(s, O, 'idem', 'org', '', 'charge', 1);
    await seedClaim(s, O, 'declined', 'request', 'r9', 'charge', 2);
    await seedClaim(s, O, 'dup', 'request', 'r9', 'charge', 3);
    // Another organization's claim.
    const eo = await admitRun(s, 'org-f', 'rf');
    await s.toolCalls.claimSide({ orgId: 'org-f', runId: 'rf', holder: await claimed(s, 'org-f', 'rf', eo, facts('rf', 't1'), 60_000), claimTtlMs: 60_000, side: { ...DUP, scopeId: 'rf' } as never, toolCallId: 't1' });
    await eraseSides(s, O);
    await eraseSides(s, 'org-f');
    // r2's row is settled: recovered "ran".
    const r2 = (await listed(s)).find((x) => x.scopeId === 'r2')!;
    expect(await s.endings.recoverErasedClaim({ orgId: O, key: r2, ran: true })).toEqual({ outcome: 'ran' });
    expect((await listed(s)).map((x) => x.scopeId)).toEqual(['r1']);
    expect((await listed(s, 'org-f')).map((x) => x.scopeId)).toEqual(['rf']);
    // Another organization's key finds nothing in this one.
    expect(await s.endings.recoverErasedClaim({ orgId: O, key: (await listed(s, 'org-f'))[0]!, ran: true })).toEqual({ outcome: 'no-claim' });
  }));

  it('"ran" settles the claim and clears the kept holder; a second answer finds it settled, and it leaves the listing', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h = await holder(s, e, 'r1', 't1');
    expect(await claimSide(s, 'r1', h, 't1', DUP)).toEqual({ outcome: 'claimed' });
    await eraseSides(s, O);
    const key = await keyOf(s);
    expect(await s.endings.recoverErasedClaim({ orgId: O, key, ran: true })).toEqual({ outcome: 'ran' });
    const r = (await side(s, DUP))!;
    expect(r).toMatchObject({ state: 'erased', holderHoldId: null, holderProcessId: null, renewedAt: null, claimTtlMs: null });
    expect(r.settledAt).not.toBeNull();
    expect(await listed(s)).toEqual([]);
    expect(await s.endings.recoverErasedClaim({ orgId: O, key, ran: true })).toEqual({ outcome: 'settled' });
    expect(await s.endings.recoverErasedClaim({ orgId: O, key, ran: false })).toEqual({ outcome: 'settled' });
    expect((await side(s, DUP))!.settledAt).toEqual(r.settledAt);
  }));

  it('"did not run" is refused while the kept holder is alive, removes the claim once it is not (it leaves the listing), and a second answer finds nothing', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h = await holder(s, e, 'r1', 't1');
    await claimSide(s, 'r1', h, 't1', DUP);
    await eraseSides(s, O);
    const key = await keyOf(s);
    expect(await s.endings.recoverErasedClaim({ orgId: O, key, ran: false })).toEqual({ outcome: 'still-running' });
    expect(await side(s, DUP)).toMatchObject({ state: 'erased' });
    await ageSide(s, O, 3_600_000);
    expect(await s.endings.recoverErasedClaim({ orgId: O, key, ran: false })).toEqual({ outcome: 'not-run' });
    expect(await side(s, DUP)).toBeUndefined();
    expect(await listed(s)).toEqual([]);
    expect(await s.endings.recoverErasedClaim({ orgId: O, key, ran: false })).toEqual({ outcome: 'no-claim' });
    expect(await s.endings.recoverErasedClaim({ orgId: O, key, ran: true })).toEqual({ outcome: 'no-claim' });
  }));

  it('a claim whose call is still there (not erased) is not taken by key; the liveness the caller judged decides', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const h = await holder(s, e, 'r1', 't1');
    await claimSide(s, 'r1', h, 't1', DUP);
    const raw = await rowOf(s, 'call_claims', { org_id: O, kind: 'dup' }, { key_hash: 'bytes' });
    const live = { ...DUP, keyHash: (raw!.key_hash as Buffer).toString('hex') };
    expect(await s.endings.recoverErasedClaim({ orgId: O, key: live, ran: false })).toEqual({ outcome: 'not-erased' });
    expect(await s.endings.recoverErasedClaim({ orgId: O, key: { ...live, keyHash: 'ab'.repeat(32) }, ran: true })).toEqual({ outcome: 'no-claim' });
    expect(await side(s, DUP)).toMatchObject({ state: 'in_flight' });
    await eraseSides(s, O);
    expect(await s.endings.recoverErasedClaim({ orgId: O, key: live, ran: false, isLive: async () => true })).toEqual({ outcome: 'still-running' });
    expect(await s.endings.recoverErasedClaim({ orgId: O, key: live, ran: false, isLive: async () => false })).toEqual({ outcome: 'not-run' });
  }));
});

eachLeg('endings: a verdict on an ended run\'s call wakes a run parked on it', (leg, it) => {
  it('the run\'s parked mark on the call is woken by the write that records the verdict; a mark on another call is left', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const c = facts('r1', 't1');
    await claimed(s, O, 'r1', e, c, 1_000);
    await s.endings.completeRun({ orgId: O, runId: 'r1', attemptEpoch: e });
    await ageClaim(s, O, c.callId, 3_600_000);
    // A parked mark on the run's row, as a park writes it (the ending package clears it for a run that is finally ended; forced here).
    await setRunState(s, O, 'r1', { execStatus: 'parked' });
    await setAwaits(s, O, 'r1', 't1');
    const woken = () => rowOf(s, 'runs', { org_id: O, run_id: 'r1' }, { awaits_woken: 'bool' });
    expect(await woken()).toEqual({ awaits_woken: false });
    expect(await s.endings.recoverEndedCall({ orgId: O, runId: 'r1', callId: c.callId, verdict: { ran: true, result: { found: 1 } } })).toEqual({ outcome: 'ran' });
    expect(await woken()).toEqual({ awaits_woken: true });

    const e2 = await admitRun(s, O, 'r2');
    const c2 = facts('r2', 't1');
    await claimed(s, O, 'r2', e2, c2, 1_000);
    await s.endings.completeRun({ orgId: O, runId: 'r2', attemptEpoch: e2 });
    await ageClaim(s, O, c2.callId, 3_600_000);
    await setRunState(s, O, 'r2', { execStatus: 'parked' });
    await setAwaits(s, O, 'r2', 'another-call');
    expect(await s.endings.recoverEndedCall({ orgId: O, runId: 'r2', callId: c2.callId, verdict: { ran: false, declared: { by: 'ann' } } })).toEqual({ outcome: 'not-run' });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'r2' }, { awaits_woken: 'bool' })).toEqual({ awaits_woken: false });
  }));
});
