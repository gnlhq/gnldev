// Ruling X7 (K-1 round 6, finding D7) at the AG-UI door. MEASURED GREEN (`.impl/t6-x7-measure.log`, X7G lines): the
// door does not turn an interrupt into an approval prompt of its own — it emits the entries the engine gives it as
// ONE `gnl.interrupt` CUSTOM event (`value.interrupts`, each stamped with `runId`) and it has no "approve" text or
// button; the client reads the entry. An outcome entry reaches the client as it is: `outcome: { key }` and no
// `needs`; an approval entry keeps `needs`. Sending an approval for the outcome entry back through `/run`
// (`approvals`) runs nothing: effect stays 1, the same entry is emitted again, pendingWork unchanged. The direct call
// (the run's own tool in doubt) is a `RUN_ERROR` with `code: 'outcome_unknown'` and no interrupt event.
//
// These tests pin that, so a later change to how the door builds its event cannot start presenting an outcome entry
// as an approval or drop the field that tells them apart.
//
// In-process (real createAguiRoute over InMemoryStorage, scripted model, streamed through the registry): the claim
// is about the event payload and the effect count, not about a process boundary.
//
// PROPOSED SURFACE: none — the door already has a truthful value (the entry's own `outcome`, no `needs`).
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { pendingWork } from '@gnldev/durable';
import { createAguiRoute } from '../src/route.js';
import { call } from './call.js';
import { outcomeWorld, isOutcomeEntry, type WorldKind } from '../../durable/test/fixtures/an-outcome-question-world.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

async function frames(res: Response): Promise<any[]> {
  return (await res.text()).split('\n\n').filter((f) => f.trim()).map((f) => {
    let d = '';
    for (const line of f.split('\n')) if (line.startsWith('data:')) d += line.slice(5).trim();
    return JSON.parse(d);
  });
}
const interruptsOf = (events: any[]): any[] => events.find((e) => e.type === 'CUSTOM' && e.name === 'gnl.interrupt')?.value?.interrupts ?? [];

async function started(kind: WorldKind) {
  const w = outcomeWorld(kind);
  const app = createAguiRoute(w.config, { allowOpenAccess: true });
  const run = async (body: object) => frames(await call(app as never, '/agents/ward/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId: 'r1', ...body }) }));
  return { w, run, first: await run({ prompt: 'go' }) };
}

describe('AG-UI: an outcome question reaches the client as an outcome question', () => {
  it('a sub-agent\'s outcome question: one interrupt entry, `outcome` and no `needs`, no approval wording', async () => {
    const { w, first } = await started('outcome');
    expect(w.effects.pay, 'setup: the body ran once and threw').toBe(1);
    const entries = interruptsOf(first);
    expect(entries).toHaveLength(1);
    expect(isOutcomeEntry(entries[0]), 'the entry tells the client it is an outcome question').toBe(true);
    expect(JSON.stringify(first.filter((e) => e.type !== 'CUSTOM' || e.name !== 'gnl.interrupt')), 'nothing else in the stream calls it an approval').not.toMatch(/approv/i);
  });

  it('SIBLING (green): an approval sent for the outcome entry runs nothing — effect stays 1, the same entry comes back, the question stays listed', async () => {
    const { w, run, first } = await started('outcome');
    const id = interruptsOf(first)[0].toolCallId;
    const again = await run({ approvals: { [id]: true } });
    expect(w.effects.pay, 'the effect count is unchanged').toBe(1);
    expect(interruptsOf(again).map((i) => i.toolCallId)).toEqual([id]);
    expect(isOutcomeEntry(interruptsOf(again)[0])).toBe(true);
    expect((await pendingWork(w.journal)).inDoubt).toHaveLength(1);
  });

  it('CONTROL (green): an ordinary confirm question keeps `needs: \'confirm\'` and no `outcome`; approving it runs the tool once', async () => {
    const { w, run, first } = await started('confirm');
    const entries = interruptsOf(first);
    expect(entries).toHaveLength(1);
    expect(entries[0].needs).toBe('confirm');
    expect(entries[0].outcome).toBeUndefined();
    const done = await run({ approvals: { [entries[0].toolCallId]: true } });
    expect(interruptsOf(done)).toEqual([]);
    expect(w.effects.pay).toBe(1);
  });

  it('BOTH open (green): the approval entry keeps `needs`, the outcome entry keeps `outcome`; approving `ship` runs it once and never runs `pay` again', async () => {
    const { w, run, first } = await started('mixed');
    expect(w.effects, 'setup: pay threw once, ship has not run').toEqual({ pay: 1, ship: 0 });
    const entries = interruptsOf(first);
    const ship = entries.find((i) => i.needs === 'confirm');
    expect(ship, 'the approval entry').toBeDefined();
    expect(ship.outcome).toBeUndefined();
    expect(entries.filter(isOutcomeEntry), 'the outcome entry').toHaveLength(1);
    const next = await run({ approvals: { [ship.toolCallId]: true } });
    expect(w.effects).toEqual({ pay: 1, ship: 1 });
    expect(interruptsOf(next).every(isOutcomeEntry), 'what is left is the outcome entry').toBe(true);
    expect(interruptsOf(next)).toHaveLength(1);
  });

  it('DIRECT (green): the run\'s own call in doubt is a RUN_ERROR `outcome_unknown`, no interrupt event; effect stays 1', async () => {
    const { w, first } = await started('direct');
    expect(interruptsOf(first)).toEqual([]);
    expect(first.find((e) => e.type === 'RUN_ERROR')?.code).toBe('outcome_unknown');
    expect(w.effects.pay).toBe(1);
  });
});
