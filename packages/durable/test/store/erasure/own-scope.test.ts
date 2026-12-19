// "erase a person" on the store, called directly (no engine path): her OWN scope `('subject', <her>)` is deleted, not
// kept `erased` (design V10: a record in the person's own scope goes with her; kept, its key would still name her). Her
// cross-channel id claimed in flight by a call of hers, and one a window wrote (no subject column), both go; another
// person's own scope stays.
import { expect } from 'vitest';
import { user } from '../../../src/contract/identity.js';
import type { SideKey } from '../../../src/store/tool-calls/side-types.js';
import { countRows, eachLeg, openErasure, O } from './fixture.js';
import { facts, hash, seedClaim } from '../tool-calls/fixture.js';

const ANN = 'zed9ann';
const BOB = 'zed9bob';

eachLeg('erasure: her own scope', (leg, it) => {
  it('eraseSubject deletes every side row of her own scope (in flight or settled, call-mode or windowed); another person\'s own scope stays', async () => {
    const { store: s } = await openErasure(await leg.fresh());
    const runId = `${ANN}-run`;
    const a = await s.admission.admit({ orgId: O, runId, caller: user(ANN), kind: 'agent', startedBy: 'direct', entityName: 'helper' });
    const taken = await s.toolCalls.takeClaim({ orgId: O, runId, attemptEpoch: a.attemptEpoch, call: facts(runId, 't1', { subjectId: ANN }), claimTtlMs: 60_000, holdId: 'h-ann-1' });
    if (taken.outcome !== 'taken') throw new Error(`the claim was not taken: ${JSON.stringify(taken)}`);
    const xid: SideKey & { kind: 'xid' } = { kind: 'xid', scopeKind: 'subject', scopeId: ANN, toolName: 'charge', digest: hash(9) };
    expect(await s.toolCalls.claimSide({ orgId: O, runId, holder: taken.holder, claimTtlMs: 60_000, side: xid, toolCallId: 't1', xid: { identity: { order: 1 }, amounts: { usd: 5 }, channel: 'web' } })).toEqual({ outcome: 'claimed' });
    await seedClaim(s, O, 'xid', 'subject', ANN, 'refund', 21);
    await seedClaim(s, O, 'xid', 'subject', BOB, 'refund', 22);
    // Not vacuous: two rows of her own scope, one of them in flight and naming her.
    expect(await countRows(s, 'call_claims', { org_id: O, scope_kind: 'subject', scope_id: ANN })).toBe(2);
    expect(await countRows(s, 'call_claims', { org_id: O, scope_kind: 'subject', scope_id: ANN, state: 'in_flight' })).toBe(1);

    await s.erasure.eraseSubject({ orgId: O, subjectId: ANN, erasedBy: 'operator' });

    // No row whose key names her survives, in any state (`erased` included).
    expect(await countRows(s, 'call_claims', { org_id: O, scope_id: ANN })).toBe(0);
    expect(await countRows(s, 'call_claims', { org_id: O, subject_id: ANN })).toBe(0);
    expect(await countRows(s, 'call_claims', { org_id: O, scope_kind: 'subject', scope_id: BOB })).toBe(1);
    expect(await s.erasure.findErasures({ orgId: O, subjectId: ANN })).toHaveLength(1);
  });
});
