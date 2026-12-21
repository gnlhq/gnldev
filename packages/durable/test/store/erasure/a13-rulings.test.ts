// The two A13 rulings (kararlar-ek, 29 Nov 2026 "CODE: A13"), on every store: (a) a trigger's born run canceled by an
// erasure carries `by: 'erasure'` in its `cancel_reason` (`{ kind: 'trigger_removed', by: 'erasure' }`, §5 ruling S6),
// a removal by anyone else `by: 'scheduler'`; (b) her suggestions are erased INSIDE THE ERASURE'S FENCE, as every
// other table of the pass: every statement on `suggestions` / `suggestion_evidence` runs in a transaction that first
// read her `subjects` row, and an erasure whose mark was taken over stops there, writing nothing of them. Rules today's
// code lacks (today the cancel names no remover, and the suggestions are erased outside any fence).
import { expect } from 'vitest';
import { entered, register } from '../scheduler/fixture.js';
import { O, eachLeg, openErasure } from './fixture.js';

const ANN = 'zed8ann';
const text = (p: unknown): string => (typeof p === 'string' ? p : Buffer.isBuffer(p) ? p.toString('utf8') : (JSON.stringify(p, (_k, v) => (typeof v === 'bigint' ? String(v) : v)) ?? '').replace(/\\"/g, '"')); // a Mongo statement holds the codec's TEXT inside a document: its quotes arrive escaped

eachLeg('erasure: the A13 rulings', (leg, it) => {
  it('(a) the born run of her trigger is canceled with `by: \'erasure\'`; a removal by the scheduler says `scheduler`', async () => {
    const f = await openErasure(await leg.fresh());
    const s = f.store;
    const born = async (triggerId: string) => {
      const r = { orgId: O, ownerKey: ANN, triggerId };
      await register(s, r);
      return (await entered(s, r)).runId;
    };
    await born('t1');
    const from = f.statements.length;
    expect((await s.scheduler.eraseOwnerTriggers({ orgId: O, subjectId: ANN, by: 'erasure' })).canceled).toHaveLength(1);
    const reasons = f.statements.slice(from).flatMap((x) => x.params.map((p) => text(p))).filter((p) => p.includes('trigger_removed'));
    expect(reasons.length).toBeGreaterThan(0);
    expect(reasons.every((p) => p.includes('"by":"erasure"'))).toBe(true);
    // The erasure passes it: her erasure's statements carry the same reason.
    await born('t2');
    const at = f.statements.length;
    await s.erasure.eraseSubject({ orgId: O, subjectId: ANN });
    const viaErasure = f.statements.slice(at).flatMap((x) => x.params.map((p) => text(p))).filter((p) => p.includes('trigger_removed'));
    expect(viaErasure.length).toBeGreaterThan(0);
    expect(viaErasure.every((p) => p.includes('"by":"erasure"') && !p.includes('"by":"scheduler"'))).toBe(true);
    await s.close();
  }, 120_000);

  it('(b) her suggestions are erased inside the fence: each statement on them in a transaction that read her mark first', async () => {
    const f = await openErasure(await leg.fresh());
    const s = f.store;
    await s.system.addSuggestion({ orgId: O, suggId: 'mine', scope: 'personal', rule: 'r', mechanism: 'm', ownerSubjectId: ANN, evidence: { runId: 'r1', threadId: 'th', subjectId: ANN } } as never);
    await s.system.addSuggestion({ orgId: O, suggId: 'shared', scope: 'org', rule: 'r', mechanism: 'm', evidence: { runId: 'r2', threadId: 'th', subjectId: ANN } } as never);
    await s.system.addEvidence({ orgId: O, suggId: 'shared', evidence: { runId: 'r3', threadId: 'th2', subjectId: 'bob' } } as never);
    await s.system.addSuggestion({ orgId: O, suggId: 'decided', scope: 'org', rule: 'r', mechanism: 'm', evidence: { runId: 'r4', threadId: 'th3', subjectId: 'bob' } } as never);
    await s.system.decideSuggestion({ orgId: O, suggId: 'decided', approve: true, by: ANN });
    const from = f.statements.length;
    const report = await s.erasure.eraseSubject({ orgId: O, subjectId: ANN });
    const sent = f.statements.slice(from);
    const touching = sent.filter((x) => x.tables.some((t) => t === 'suggestions' || t === 'suggestion_evidence') && x.operation === 'erasure.eraseSubject');
    expect(touching.length).toBeGreaterThan(0);
    for (const x of touching) {
      expect(x.tx, `outside a transaction: ${x.text}`).toBeDefined();
      const first = sent.find((y) => y.tx?.id === x.tx!.id);
      expect(first!.tables, `the transaction of ${x.text} began with ${first!.text}`).toContain('subjects');
    }
    expect(await s.system.getSuggestion({ orgId: O, suggId: 'mine' })).toBeUndefined();
    // The shared suggestion keeps the other person's evidence only.
    expect((await s.system.getSuggestion({ orgId: O, suggId: 'shared' }) as { evidence: unknown[] }).evidence).toHaveLength(1);
    expect((await s.system.getSuggestion({ orgId: O, suggId: 'decided' }))!.decidedBy).toBeUndefined();
    expect((report as { counts?: Record<string, number> }).counts).toMatchObject({ suggestion_evidence: 2, suggestions: 2 });
    await s.close();
  }, 120_000);
});
