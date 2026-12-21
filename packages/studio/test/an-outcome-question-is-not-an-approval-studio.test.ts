// Ruling X7 (K-1 round 6, finding D7) at the Studio API. Today `GET /approvals` lists the run's suspended questions
// as inbox rows of ONE shape — `{ runId, toolCallId, toolName, args?, reason?, suspendedAt, owner... }` — and an
// OUTCOME question ("did this call's effect happen?", the interrupt entry that carries `outcome: { key }` and no
// `needs`) gets the same row as an approval. The row has nothing that tells it apart, so the inbox (and the UI that
// reads it) offers Approve for it; `POST /runs/:id/resume` with that id answers 200 `ok` and runs nothing.
//
// Measured (`.impl/t6-x7-measure.log`, X7D lines): nested outcome question -> one inbox row with the keys
// `runId, toolCallId, toolName, suspendedAt, reason`; resuming it: effect stays 1, pendingWork unchanged, status 200.
// A run with an approval AND an outcome question open lists both rows alike. The direct call (the run's own tool in
// doubt) lists no row (green).
//
// In-process (real createStudioApi over InMemoryStorage; `resume` is the instance's `gnl.run` with the approvals,
// as the host wires it): the claim is about the row and the effect count, not about a process boundary.
//
// PROPOSED SURFACE (smallest truthful value; the door's own vocabulary is the inbox row, an inline object type in
// packages/studio/src/server.ts `app.get('/approvals')`, `items: { runId, toolCallId, toolName, args?, reason?, ... }[]`,
// and the engine's interrupt, whose type `Interrupt` in packages/durable/src/guard.ts has `outcome?: { key: string }`):
// the inbox row of an outcome question carries `outcome: { key }` — the interrupt's own field, copied from the entry
// `surfacedInterrupts` gives — and the rows of approvals do not. A client shows no Approve for a row that has
// `outcome`. The tests pin the field; the UI's use of it is not tested here.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { createGnl, pendingWork, declareInDoubtDone } from '@gnldev/durable';
import { createStudioApi } from '../src/server.js';
import { outcomeWorld, type WorldKind } from '../../durable/test/fixtures/an-outcome-question-world.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

type Row = { runId: string; toolCallId: string; toolName: string; outcome?: { key: string }; needs?: string };

async function started(kind: WorldKind) {
  const w = outcomeWorld(kind);
  const gnl: any = createGnl(w.config);
  await gnl.run('ward', { runId: 'r1', prompt: 'go' }).catch(() => {});
  const api = createStudioApi({ allowOpenAccess: true, reader: w.journal, resume: async (runId: string, approvals: Record<string, boolean>) => gnl.run('ward', { runId, prompt: 'go', approvals }) } as never) as unknown as (r: Request) => Promise<Response>;
  const inbox = async (): Promise<Row[]> => ((await (await api(new Request('http://s/approvals'))).json()) as { items: Row[] }).items;
  const approve = (id: string) => api(new Request('http://s/runs/r1/resume', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ approvals: { [id]: true } }) }));
  const statusOf = async () => ((await (await api(new Request('http://s/runs'))).json()) as Array<{ runId: string; status: string }>).find((r) => r.runId === 'r1')?.status;
  return { w, inbox, approve, statusOf };
}
const nested = (rows: Row[], tool: string) => rows.filter((r) => r.toolName === tool && r.toolCallId.includes('/'));

describe('Studio API: an outcome question is not an approval row', () => {
  it('a sub-agent\'s outcome question: its inbox row says it is an outcome question (`outcome: { key }`)', async () => {
    const { w, inbox } = await started('outcome');
    expect(w.effects.pay, 'setup: the body ran once and threw').toBe(1);
    const rows = await inbox();
    expect(rows, 'setup: one row for the question').toHaveLength(1);
    expect(rows[0]!.outcome, `the row is indistinguishable from an approval: ${JSON.stringify(Object.keys(rows[0]!))}`).toEqual({ key: expect.any(String) });
    expect(rows[0]!.needs).toBeUndefined();
  });

  it('SIBLING (green today): resuming with an approval for that row runs nothing — effect stays 1, the run still waits, the question stays listed', async () => {
    const { w, inbox, approve, statusOf } = await started('outcome');
    const id = (await inbox())[0]!.toolCallId;
    expect((await approve(id)).status).toBeLessThan(500);
    expect(w.effects.pay, 'the effect count is unchanged').toBe(1);
    expect(await statusOf(), 'the run is still waiting').toBe('suspended');
    expect((await pendingWork(w.journal)).inDoubt, 'the question is still open').toHaveLength(1);
  });

  it('CONTROL (green): an ordinary confirm question\'s row has no `outcome` and approving it runs the tool once', async () => {
    const { w, inbox, approve } = await started('confirm');
    const row = nested(await inbox(), 'pay')[0]!;
    expect(row, 'the approval row is listed').toBeDefined();
    expect(row.outcome).toBeUndefined();
    expect((await approve(row.toolCallId)).status).toBe(200);
    expect(w.effects.pay).toBe(1);
  });

  it('BOTH open: the approval row (`ship`) has no `outcome`, the outcome row (`pay`) has it', async () => {
    const { w, inbox } = await started('mixed');
    expect(w.effects, 'setup: pay threw once, ship has not run').toEqual({ pay: 1, ship: 0 });
    const rows = await inbox();
    const ship = rows.find((r) => r.toolName === 'ship');
    const pay = rows.find((r) => r.toolName === 'pay');
    expect(ship, 'the approval row').toBeDefined();
    expect(pay, 'the outcome row').toBeDefined();
    expect(ship!.outcome, 'an approval is not marked as an outcome question').toBeUndefined();
    expect(pay!.outcome, `the outcome row is indistinguishable from an approval: ${JSON.stringify(Object.keys(pay!))}`).toEqual({ key: expect.any(String) });
  });

  it('BOTH open, sibling (green today): approving `ship` runs it once and never runs `pay` again; the outcome row stays', async () => {
    const { w, inbox, approve } = await started('mixed');
    const ship = (await inbox()).find((r) => r.toolName === 'ship')!;
    await approve(ship.toolCallId);
    expect(w.effects).toEqual({ pay: 1, ship: 1 });
    expect((await inbox()).filter((r) => r.toolName === 'pay'), 'the outcome question is still listed').toHaveLength(1);
  });

  it('after the outcome is answered "it ran", the waiting approval row is an approval row and approving it finishes the run', async () => {
    const { w, inbox, approve, statusOf } = await started('mixed');
    const pw = await pendingWork(w.journal);
    await declareInDoubtDone(w.journal, pw.inDoubt[0]!, { by: 'ops' });
    const ship = (await inbox()).find((r) => r.toolName === 'ship')!;
    expect(ship.outcome).toBeUndefined();
    await approve(ship.toolCallId);
    expect(w.effects, 'pay answered "it ran" and never ran again; ship ran once').toEqual({ pay: 1, ship: 1 });
    expect(await statusOf()).toBe('completed');
  });

  it('DIRECT (green today): the run\'s own call in doubt has no inbox row; effect stays 1', async () => {
    const { w, inbox } = await started('direct');
    expect(await inbox()).toEqual([]);
    expect(w.effects.pay).toBe(1);
  });
});
