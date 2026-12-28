// Ruling X7 (K-1 round 6, finding D7) at the A2A door: an OUTCOME question ("did this call's effect happen?") is
// not presented as an approval. Today `toTask` says "Approval required for <tools>. Reply on this task with a data
// part { approvals: ... }" for every entry of the run's `interrupts`, whatever its kind; no approval answers an
// outcome question (the answer is `declareInDoubtDone` / `declareInDoubtNotDone`, given in `gnl pending`), so the
// task tells its client to do something that does nothing.
//
// Measured (`.impl/t6-x7-measure.log`, X7A lines): nested outcome question -> `input-required` with the approval
// sentence; approving its id runs nothing (effect stays 1, run state and pendingWork unchanged). The direct call
// (the run's own tool in doubt) is the same task: `input-required`, from message/send and tasks/get alike.
//
// In-process (real createA2AServer over InMemoryStorage, scripted model): the claim is about the shape of the task
// and the effect count, not about a process boundary.
//
// PROPOSED SURFACE (smallest truthful value; the door's own vocabulary is the A2A task state set in
// packages/a2a/src/types.ts `A2ATaskState`, and the data part `{ interrupts }` it already attaches):
//   - the task state stays `input-required` (a person's answer is still what the task waits for);
//   - the data part `{ interrupts }` is unchanged (entries already carry `outcome: { key }` and no `needs`);
//   - the TEXT part names the outcome question and where it is answered, and does not offer `approvals`:
//       "Outcome question for pay: did its effect happen? Answer it in 'gnl pending'; an approval does not answer it."
//     A task with approval entries too keeps the approval sentence, naming only the approval entries.
//   The tests pin the negative (no approval sentence for an outcome entry) and `/gnl pending/` as the pointer.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { pendingWork, declareInDoubtDone } from '@gnldev/durable';
import { createA2AServer } from '../src/server.js';
import { outcomeWorld, isOutcomeEntry, type WorldKind } from '../../durable/test/fixtures/an-outcome-question-world.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

let seq = 0;
async function rpc(serve: any, method: string, params: unknown) {
  const res = await serve(new Request('http://localhost/agents/ward', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }) }));
  return { status: res.status, body: (await res.json()) as any };
}
const send = (serve: any, parts: unknown[], extra: Record<string, unknown> = {}) =>
  rpc(serve, 'message/send', { message: { kind: 'message', role: 'user', messageId: `m-${++seq}`, parts, ...extra } });
const textOf = (body: any): string => body.result?.status?.message?.parts?.find((p: any) => p.kind === 'text')?.text ?? '';
const entriesOf = (body: any): any[] => body.result?.status?.message?.parts?.find((p: any) => p.kind === 'data')?.data?.interrupts ?? [];

async function started(kind: WorldKind) {
  const w = outcomeWorld(kind);
  const serve = createA2AServer(w.config as never, { allowOpenAccess: true, protectionsBanner: false });
  const first = await rpc(serve, 'message/send', { message: { kind: 'message', role: 'user', messageId: 'm-first', parts: [{ kind: 'text', text: 'pay' }] } });
  return { w, serve, first, taskId: first.body.result?.id as string | undefined };
}

describe('A2A: an outcome question is not presented as an approval', () => {
  it('a sub-agent\'s outcome question: the task does not tell the client to approve', async () => {
    const { w, serve, first, taskId } = await started('outcome');
    expect(w.effects.pay, 'setup: the body ran once and threw').toBe(1);
    expect(first.body.result?.status?.state, 'setup: the task waits').toBe('input-required');
    const entries = entriesOf(first.body);
    expect(entries, 'the data part lists the question').toHaveLength(1);
    expect(isOutcomeEntry(entries[0]), 'the entry carries `outcome` and no `needs`').toBe(true);
    for (const body of [first.body, (await rpc(serve, 'tasks/get', { id: taskId })).body]) {
      const text = textOf(body);
      expect(text, `an approval cannot answer it, yet the task says: ${text}`).not.toMatch(/approval|approvals/i);
      expect(text, 'the task says where the question is answered').toMatch(/gnl pending/);
    }
  });

  it('SIBLING (green today): approving the outcome entry runs nothing — effect stays 1, the task still waits, the question stays listed', async () => {
    const { w, serve, taskId } = await started('outcome');
    const id = entriesOf((await rpc(serve, 'tasks/get', { id: taskId })).body)[0].toolCallId;
    const reply = await send(serve, [{ kind: 'data', data: { approvals: { [id]: true } } }], { taskId });
    expect(w.effects.pay, 'the effect count is unchanged').toBe(1);
    expect(reply.body.result?.status?.state).toBe('input-required');
    const pw = await pendingWork(w.journal);
    expect(pw.inDoubt, 'the question is still open').toHaveLength(1);
  });

  it('CONTROL (green): an ordinary confirm question is still presented as an approval and approving it runs the tool once', async () => {
    const { w, serve, first, taskId } = await started('confirm');
    expect(textOf(first.body)).toMatch(/Approval required for pay/);
    const entries = entriesOf(first.body);
    expect(entries[0].needs).toBe('confirm');
    expect(entries[0].outcome).toBeUndefined();
    const reply = await send(serve, [{ kind: 'data', data: { approvals: { [entries[0].toolCallId]: true } } }], { taskId });
    expect(reply.body.result?.status?.state).toBe('completed');
    expect(w.effects.pay).toBe(1);
  });

  it('BOTH open: the approval entry is presented as an approval and the outcome entry is not', async () => {
    const { w, first } = await started('mixed');
    expect(w.effects, 'setup: pay threw once, ship has not run').toEqual({ pay: 1, ship: 0 });
    const entries = entriesOf(first.body);
    expect(entries.find((i) => i.needs === 'confirm'), 'the approval entry is presented').toBeDefined();
    expect(entries.find(isOutcomeEntry), 'the outcome entry is presented').toBeDefined();
    expect(textOf(first.body), 'the approval entry is presented as an approval').toMatch(/Approval required for ship/);
    expect(textOf(first.body), `pay is an outcome question, not an approval: ${textOf(first.body)}`).not.toMatch(/Approval required for[^.]*\bpay\b/);
  });

  it('BOTH open, sibling (green today): approving `ship` runs it once and never runs `pay` again; the outcome question still holds the task', async () => {
    const { w, serve, first, taskId } = await started('mixed');
    const ship = entriesOf(first.body).find((i) => i.needs === 'confirm');
    const reply = await send(serve, [{ kind: 'data', data: { approvals: { [ship.toolCallId]: true } } }], { taskId });
    expect(w.effects, 'ship ran once; pay never again').toEqual({ pay: 1, ship: 1 });
    expect(reply.body.result?.status?.state).toBe('input-required');
    expect(entriesOf(reply.body).every(isOutcomeEntry), 'what is left is the outcome question').toBe(true);
    expect((await pendingWork(w.journal)).inDoubt).toHaveLength(1);
  });

  it('BOTH open, then `ship` approved: what is left is an outcome question and the task does not ask for an approval', async () => {
    const { serve, first, taskId } = await started('mixed');
    const ship = entriesOf(first.body).find((i) => i.needs === 'confirm');
    const reply = await send(serve, [{ kind: 'data', data: { approvals: { [ship.toolCallId]: true } } }], { taskId });
    expect(textOf(reply.body), `what is left is an outcome question, not an approval: ${textOf(reply.body)}`).not.toMatch(/approval|approvals/i);
    expect(textOf(reply.body)).toMatch(/gnl pending/);
  });

  it('after the outcome is answered, the approval entry that was waiting is presented and approved as an approval', async () => {
    const { w, serve, first, taskId } = await started('mixed');
    const pw = await pendingWork(w.journal);
    expect(pw.inDoubt, 'setup: one question to answer').toHaveLength(1);
    await declareInDoubtDone(w.journal, pw.inDoubt[0]!, { by: 'ops' });
    const ship = entriesOf(first.body).find((i) => i.needs === 'confirm');
    const reply = await send(serve, [{ kind: 'data', data: { approvals: { [ship.toolCallId]: true } } }], { taskId });
    expect(reply.body.result?.status?.state).toBe('completed');
    expect(w.effects, 'pay answered "it ran" and never ran again; ship ran once').toEqual({ pay: 1, ship: 1 });
  });

  it('DIRECT: the run\'s own call in doubt is the same `input-required` task from message/send and tasks/get, with the question and no approve affordance, and its effect stays 1', async () => {
    const { w, serve, first } = await started('direct');
    expect(first.body.error).toBeUndefined();
    const task = first.body.result;
    expect(task.status.state).toBe('input-required');
    expect(textOf(first.body)).toMatch(/^Outcome question for pay: did its effect happen\?.*gnl pending/);
    expect(textOf(first.body)).not.toMatch(/approval/i);
    expect(entriesOf(first.body)).toEqual([expect.objectContaining({ toolName: 'pay', outcome: { key: expect.any(String) } })]);
    expect(entriesOf(first.body).every(isOutcomeEntry)).toBe(true);
    const got = (await rpc(serve, 'tasks/get', { id: task.id })).body.result;
    const undated = (t: any) => ({ ...t, status: { ...t.status, timestamp: undefined } });
    expect(undated(got)).toEqual(undated(task));
    expect(w.effects.pay).toBe(1);
  });
});
