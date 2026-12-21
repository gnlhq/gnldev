// THE KEY AND THE OWNER of a cross-run ROW (plan A4 "A4b"; design §4.4 THE KEY AND THE OWNER, PL128c), on every
// store: each claim's three owner columns as today's companion (`ownerFields`); a later first write changes none
// (first writer wins whole); cell A0's proof through the caller's own MIRROR only.
import { expect } from 'vitest';
import { withFreshStore } from '../harness.js';
import { engineOf, type Store } from '../../../src/store/port.js';
import type { MongoEngine } from '../../../src/store/mongo-engine.js';
import type { WindowKey, WindowOwner, WindowRow } from '../../../src/store/tool-calls/window-types.js';
import { ANN, O, admitRun, eachLeg, hash, show, wcall, xrun } from './window-fixture.js';

const row = async (s: Store, k: WindowKey): Promise<WindowRow> => (await s.toolCalls.readWindow({ orgId: O, key: k }))!;
const triple = (r: WindowRow) => ({ state: r.state, renewedAt: r.renewedAt, attempts: r.attempts });
const Q = { kind: 'approve' as const, needs: 'approve' as const, questionId: 'q', prompt: {} };

/** A cross-run ROW with no owner record (a 0.18 record the upgrade carried without its companion; the upgrade's writer). */
async function dropOwner(s: Store, toolName: string): Promise<void> {
  const e = engineOf(s);
  if (e.family !== 'sql') { await (e as MongoEngine).coll('call_claims').updateMany({ org_id: O, kind: 'idem', tool_name: toolName }, { $set: { owner_kind: null, subject_id: null, owner_org_id: null } }); return; }
  await e.query(`UPDATE ${e.dialect.table('call_claims')} SET owner_kind = NULL, subject_id = NULL, owner_org_id = NULL WHERE org_id = $1 AND ${e.dialect.id('kind')} = 'idem' AND tool_name = $2`, [O, toolName]);
}

eachLeg('the window\'s row: the owner of a cross-run ROW', (leg, it) => {
  it('each claim\'s three columns as today\'s companion: user with / without an organization, staff with / without', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const cases: Array<[WindowOwner, unknown[]]> = [
      [{ kind: 'user', subjectId: 'u', orgId: 'A' }, ['user', 'u', 'A']], [{ kind: 'user', subjectId: 'u' }, ['user', 'u', null]],
      [{ kind: 'staff', orgId: 'A' }, ['staff', null, 'A']], [{ kind: 'staff' }, ['staff', null, null]],
    ];
    let n = 0;
    for (const [owner, want] of cases) {
      const k = xrun(hash(100 + n++));
      expect((await s.toolCalls.takeWindow({ orgId: O, call: wcall('r1', e, `t${n}`), key: k, owner, holdId: `h${n}`, claimTtlMs: 60_000 })).outcome).toBe('taken');
      const r = await row(s, k);
      expect([r.ownerKind, r.subjectId, r.ownerOrgId], show(owner)).toEqual(want);
    }
  }));

  it('a later first write over a row that has an owner changes none of the three (first writer wins whole)', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xrun();
    await s.toolCalls.decideWindow({ orgId: O, call: wcall('r1', e, 'd1'), key: k, owner: ANN, seen: null, record: { state: 'suspended', result: {} }, question: Q });
    const sus = await row(s, k);
    await s.toolCalls.decideWindow({ orgId: O, call: wcall('r1', e, 'd1'), key: k, owner: { kind: 'user', subjectId: 'zed' }, seen: triple(sus), record: { state: 'denied', result: 'no' } });
    expect(await row(s, k)).toMatchObject({ state: 'denied', ownerKind: 'user', subjectId: 'ann', ownerOrgId: 'acme' });
  }));

  it('cell A0\'s proof: a `suspended` ROW with no owner takes the caller as owner only through the caller\'s own MIRROR; a pointer row proves nothing', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    const k = xrun(hash(5), 'dose');
    await s.toolCalls.decideWindow({ orgId: O, call: wcall('r1', e, 'mine', { toolName: 'dose' }), key: k, owner: ANN, seen: null, record: { state: 'suspended', result: {} }, question: Q });
    await dropOwner(s, 'dose');
    await s.toolCalls.pointWindow({ orgId: O, call: wcall('r1', e, 'other', { toolName: 'dose' }), key: k });
    expect(await s.toolCalls.claimWindowOwner({ orgId: O, call: wcall('r1', e, 'other', { toolName: 'dose' }), key: k, owner: { kind: 'user', subjectId: 'eve' } })).toBe('not-proved');
    expect((await row(s, k)).ownerKind).toBeNull();
    expect(await s.toolCalls.claimWindowOwner({ orgId: O, call: wcall('r1', e, 'mine', { toolName: 'dose' }), key: k, owner: ANN })).toBe('claimed');
    expect(await row(s, k)).toMatchObject({ ownerKind: 'user', subjectId: 'ann', ownerOrgId: 'acme' });
    expect(await s.toolCalls.claimWindowOwner({ orgId: O, call: wcall('r1', e, 'mine', { toolName: 'dose' }), key: k, owner: ANN })).toBe('not-proved');
  }));
});
