// An organization's purge keeps 0.18's behaviour (owner / lead ruling, db16 S4): the id is NOT closed for ever. What the
// store holds of it:
//   (a) WHILE it is `purging`, a new run is refused and a registration is refused, each writing nothing;
//   (b) the readers of the owner marks never revive a purged organization (only a birth does, as a new tenancy);
//   (c) after the purge, a new run WITHOUT registration is born and the organization starts EMPTY;
//   (d) a writer that began before the purge: its own run's rows are refused after it (the run row is gone: `no-run`),
//       and a write to a thread the old tenancy knew creates that thread in the NEW tenancy only: nothing of the old
//       tenancy (a message, an owner, a run) is readable through it.
// (C3 holds that a run started after a purge executes and that a worker running through a purge is stopped.)
import { expect } from 'vitest';
import type { Store } from '../../../src/store/port.js';
import { user } from '../../../src/contract/identity.js';
import { wcall, xrun } from '../tool-calls/window-fixture.js';
import { O, countRows, dumpHits, eachLeg, openErasure, runOf } from './fixture.js';

const ANN = 'zed9ann';
const OLD_TEXT = 'OLD-TENANCY-SECRET-7731';
const THREAD = 'known-thread';

const born = (s: Store, runId: string, who: string, threadId?: string) =>
  s.admission.admit({ orgId: O, runId, caller: user(who), kind: 'agent', startedBy: 'direct', entityName: 'helper', ...(threadId ? { threadId } : {}) } as never);
const say = (s: Store, runId: string, epoch: number, threadId: string, text: string) =>
  s.messages.writeAhead({ orgId: O, runId, attemptEpoch: epoch, threadId, user: { batchKey: `mem-user-appended:${runId}`, messages: [{ role: 'user', content: text, text }] } } as never);

/** An organization with one old run of ANN on a known thread, holding a message; returns the run's epoch. */
async function oldTenancy(s: Store): Promise<number> {
  await s.owners.registerOrganization({ orgId: O });
  const epoch = await runOf(s, O, `${ANN}-run`, ANN, THREAD);
  expect((await say(s, `${ANN}-run`, epoch, THREAD, OLD_TEXT)).outcome).toBe('stored');
  return epoch;
}

eachLeg('an organization purge keeps 0.18: the id starts a new tenancy', (leg, it) => {
  it('(a) while `purging`, a new run and a registration are refused, writing nothing', async () => {
    const s = (await openErasure(await leg.fresh())).store;
    await oldTenancy(s);
    expect(await s.owners.beginOrganizationPurge({ orgId: O })).toEqual({ started: true, status: 'purging' });
    const runs = await countRows(s, 'runs', { org_id: O });
    await expect(born(s, 'late', 'bob')).rejects.toThrow(/being purged/);
    expect(await s.owners.registerOrganization({ orgId: O })).toEqual({ kind: 'refused', status: 'purging' });
    expect(await countRows(s, 'runs', { org_id: O }), 'a refused birth wrote a run').toBe(runs);
    expect((await s.owners.readOrganization({ orgId: O }))?.status).toBe('purging');
    await s.close();
  }, 120_000);

  it('(b) reading the owner marks never revives a purged organization', async () => {
    const s = (await openErasure(await leg.fresh())).store;
    await oldTenancy(s);
    await s.erasure.purgeOrganization({ orgId: O });
    const row = await s.owners.readOrganization({ orgId: O });
    expect(row).toMatchObject({ status: 'purged' });
    for (const subjectId of [undefined, ANN, 'bob']) {
      expect((await s.owners.readOwnerMarks({ orgId: O, ...(subjectId ? { subjectId } : {}) })).organization).toEqual({ status: 'purged', adoptedRoot: false });
    }
    expect(await s.owners.readOrganization({ orgId: O }), 'a read changed the organization row').toEqual(row);
    await s.close();
  }, 120_000);

  it('(c) after the purge a new run without registration is born, and the organization starts empty', async () => {
    const s = (await openErasure(await leg.fresh())).store;
    await oldTenancy(s);
    await s.erasure.purgeOrganization({ orgId: O });
    const out = await born(s, 'new-run', 'bob') as { outcome?: string };
    expect(out.outcome).toBe('born');
    expect(await s.owners.readOrganization({ orgId: O })).toMatchObject({ status: 'active' });
    expect(await countRows(s, 'runs', { org_id: O }), 'the new tenancy holds more than its own run').toBe(1);
    expect(await dumpHits(s, ANN), 'something of the old tenancy is readable in the store').toEqual({});
    expect(await dumpHits(s, OLD_TEXT)).toEqual({});
    await s.close();
  }, 120_000);

  it('(d) a writer that began before the purge: its own run\'s rows are refused after it (no-run), and nothing is written', async () => {
    const s = (await openErasure(await leg.fresh())).store;
    const epoch = await oldTenancy(s);
    await s.erasure.purgeOrganization({ orgId: O });
    const runId = `${ANN}-run`;
    const call = { callId: 'c-late', toolCallId: 'late', toolName: 't', callAddress: `${runId}:tool:late`, argsHash: '0000000000000007', sideEffect: false };
    expect((await s.steps.claimModelStep({ orgId: O, runId, step: 0, attemptEpoch: epoch, holdId: 'h' } as never)).outcome).toBe('no-run');
    expect((await s.toolCalls.takeClaim({ orgId: O, runId, attemptEpoch: epoch, call, claimTtlMs: 60_000, holdId: 'h2' } as never)).outcome).toBe('no-run');
    const owner = { kind: 'user' as const, subjectId: ANN, orgId: null };
    const taken = await s.toolCalls.takeWindow({ orgId: O, call: wcall(runId, epoch, 'late-w'), key: xrun(), owner, holdId: 'h3', claimTtlMs: 60_000 } as never);
    expect(taken.outcome).toBe('no-run');
    expect((await say(s, runId, epoch, THREAD, 'LATE-WRITE')).outcome).toBe('no-run');
    for (const table of ['runs', 'tool_calls', 'call_claims', 'messages']) expect(await countRows(s, table, { org_id: O }), `a refused write left a row in ${table}`).toBe(0);
    expect(await dumpHits(s, 'LATE-WRITE')).toEqual({});
    await s.close();
  }, 120_000);

  it('(d) pinned: a message written to a thread the old tenancy knew creates it in the NEW tenancy only', async () => {
    const s = (await openErasure(await leg.fresh())).store;
    await oldTenancy(s);
    await s.erasure.purgeOrganization({ orgId: O });
    expect(await s.messages.readMessages({ orgId: O, threadId: THREAD }), 'the old thread was readable after the purge').toEqual([]);
    // The new tenancy's own run, on the same thread id.
    const epoch = ((await born(s, 'new-run', 'bob', THREAD)) as { attemptEpoch: number }).attemptEpoch;
    const wrote = await say(s, 'new-run', epoch, THREAD, 'NEW-TENANT-TEXT');
    expect(wrote).toMatchObject({ outcome: 'stored', seqFrom: 1, seqTo: 1 }); // the sequence starts over: no old message below it
    const msgs = await s.messages.readMessages({ orgId: O, threadId: THREAD });
    expect(msgs.map((m) => m.text)).toEqual(['NEW-TENANT-TEXT']);
    expect(msgs.every((m) => m.runId === 'new-run')).toBe(true);
    // The thread is the new tenant's: nobody of the old tenancy owns it, nothing of the old tenancy is in any table.
    expect(await countRows(s, 'threads', { org_id: O, thread_id: THREAD, owner_subject_id: 'bob' })).toBe(1);
    expect(await countRows(s, 'threads', { org_id: O, owner_subject_id: ANN })).toBe(0);
    expect(await dumpHits(s, OLD_TEXT)).toEqual({});
    expect(await dumpHits(s, ANN)).toEqual({});
    await s.close();
  }, 120_000);
});
