// The admission domain's other rows on every store: "a hold's id and start time", "record the model choice",
// "list runs by agent" (and the run list without one), THE FROZEN REQUEST'S read and `runOwnerOf`, the rules that
// read them (four eyes, the recorded-input rule, `priorWork`), and one round of "take a thread's turn".
import { expect } from 'vitest';
import { CallerSystemMessageError } from '../../../src/request-body.js';
import { fourEyes } from '../../../src/approval-authority.js';
import { STAFF, UNKNOWN, user } from '../../../src/contract/identity.js';
import { personView } from '../../../src/store/views.js';
import { ThreadNotLiveError } from '../../../src/store/errors.js';
import { priorWorkOf, recordedInputRefusal, resumeActorRefused, starterForApprovals } from '../../../src/store/admission/rules.js';
import type { AdmitRunInput, RunListItem, RunStatus } from '../../../src/store/admission/types.js';
import { withFreshStore } from '../harness.js';
import { openRecorded } from '../recorder.js';
import { eachLeg, freezeInput, rowOf, setRunState, setThreadState, storeNowMs, tick } from './fixture.js';

const O = 'org-a';
const agent = (runId: string, extra: Partial<AdmitRunInput> = {}): AdmitRunInput => ({ orgId: O, runId, caller: user('ann'), kind: 'agent', startedBy: 'direct', entityName: 'helper', ...extra });
const HOLD = { owner: 'text', token: 'text', hold_id: 'text', process_id: 'text', acquired_at: 'time', expires_at: 'time' } as const;

eachLeg('admission paths', (leg, it) => {
  it('a hold\'s id and start time: `acquired_at` from the store\'s clock, `hold_id` with a process only; a renewal moves `expires_at` only; a takeover of an expired hold writes both again', () => withFreshStore(leg, async (s) => {
    const before = await storeNowMs(s);
    expect(await s.admission.takeHold({ orgId: O, runId: 'h1', kind: 'lease', owner: 'w1', token: 't1', ttlMs: 60_000, processId: 'p1', holdId: 'hold-1' })).toBe('taken');
    const key = { org_id: O, run_id: 'h1', kind: 'lease', holder_slot: '' };
    const a = (await rowOf(s, 'run_holds', key, HOLD))!;
    expect(a).toMatchObject({ owner: 'w1', token: 't1', hold_id: 'hold-1', process_id: 'p1' });
    expect(a.acquired_at as number).toBeGreaterThanOrEqual(before - 1);
    expect((a.expires_at as number) - (a.acquired_at as number)).toBeGreaterThanOrEqual(59_000);
    await tick(5);
    expect(await s.admission.renewHold({ orgId: O, runId: 'h1', kind: 'lease', token: 't1', ttlMs: 120_000 })).toBe(true);
    const b = (await rowOf(s, 'run_holds', key, HOLD))!;
    expect(b).toMatchObject({ acquired_at: a.acquired_at, hold_id: 'hold-1', token: 't1' });
    expect(b.expires_at as number).toBeGreaterThan(a.expires_at as number);
    expect(await s.admission.renewHold({ orgId: O, runId: 'h1', kind: 'lease', token: 'not-mine', ttlMs: 1 })).toBe(false);
    // A live hold refuses another taker; an expired one is taken over, with a fresh start and the taker's hold id.
    expect(await s.admission.takeHold({ orgId: O, runId: 'h1', kind: 'lease', owner: 'w2', token: 't2', ttlMs: 1000, processId: 'p2', holdId: 'hold-2' })).toBe('held');
    await s.admission.takeHold({ orgId: O, runId: 'h2', kind: 'lock', owner: 'w1', token: 'x1', ttlMs: 1 });
    await tick(10);
    expect(await s.admission.takeHold({ orgId: O, runId: 'h2', kind: 'lock', owner: 'w2', token: 'x2', ttlMs: 1000, processId: 'p2', holdId: 'hold-2' })).toBe('taken-over');
    const c = (await s.admission.readHold({ orgId: O, runId: 'h2', kind: 'lock' }))!;
    expect(c).toMatchObject({ owner: 'w2', token: 'x2', holdId: 'hold-2', processId: 'p2' });
    // Without a process the hold id is not written; a host row (one per process) never writes one.
    await s.admission.takeHold({ orgId: O, runId: 'h3', kind: 'waker', owner: 'w', token: 'y', ttlMs: 1000, holdId: 'ignored' });
    expect((await s.admission.readHold({ orgId: O, runId: 'h3', kind: 'waker' }))!.holdId).toBeUndefined();
    await s.admission.takeHold({ orgId: O, runId: 'h3', kind: 'host', owner: 'w', token: 'z', ttlMs: 1000, processId: 'p9', holdId: 'ignored' });
    expect(await s.admission.readHold({ orgId: O, runId: 'h3', kind: 'host', processId: 'p9' })).toMatchObject({ processId: 'p9' });
    expect((await s.admission.readHold({ orgId: O, runId: 'h3', kind: 'host', processId: 'p9' }))!.holdId).toBeUndefined();
  }));

  it('the model choice: a stored value naming no candidate is no choice; one candidate writes nothing; no run_details row writes nothing; no runs row is touched', async () => {
    const r = await openRecorded(await leg.fresh());
    const s = r.store;
    await s.admission.admit(agent('mc'));
    expect(await s.admission.recordModelChoice({ orgId: O, runId: 'mc', spec: 'gone-model', candidates: ['gone-model', 'b'] })).toBe('written');
    expect(await s.admission.readModelChoice({ orgId: O, runId: 'mc', candidates: ['a', 'b'] })).toBeUndefined();
    expect(await s.admission.readModelChoice({ orgId: O, runId: 'mc', candidates: ['gone-model', 'b'] })).toBe('gone-model');
    expect(await s.admission.recordModelChoice({ orgId: O, runId: 'mc', spec: 'b', candidates: ['gone-model', 'b'] })).toBe('kept');
    await s.admission.admit(agent('one'));
    const m = r.mark();
    expect(await s.admission.recordModelChoice({ orgId: O, runId: 'one', spec: 'only', candidates: ['only'] })).toBe('kept');
    expect(r.since('admission.recordModelChoice', m)).toEqual([]);
    expect(await s.admission.recordModelChoice({ orgId: O, runId: 'no-row', spec: 'a', candidates: ['a', 'b'] })).toBe('kept');
    expect(await s.admission.readModelChoice({ orgId: O, runId: 'no-row', candidates: ['a', 'b'] })).toBeUndefined();
    // The feed's exception: the choice is not a `runs` write, so it writes no `run_changes` row.
    expect(r.since('admission.recordModelChoice', m).some((x) => x.tables.includes('runs') || x.tables.includes('run_changes'))).toBe(false);
    await s.close();
  });

  it('the run list by agent: the status filter before the page is cut, in both orders; a workflow of the same name and a row whose kind is NULL are not in it; the list without an agent shows a birth record as completed', () => withFreshStore(leg, async (s) => {
    const statuses: Array<RunStatus> = [];
    for (let i = 0; i < 9; i++) {
      const id = `r${i}`;
      await s.admission.admit(agent(id));
      if (i % 3 === 0) await setRunState(s, O, id, { outcome: 'completed' });
      statuses.push(i % 3 === 0 ? 'completed' : 'running');
      await tick(2);
    }
    await s.admission.admit({ orgId: O, runId: 'wf', caller: user('ann'), kind: 'workflow', startedBy: 'direct', entityName: 'helper' });
    await s.admission.birthIfMissing({ orgId: O, runId: 'birth', caller: user('ann') });
    await s.admission.admit(agent('other-agent', { entityName: 'someone-else' }));
    const all = async (order: 'asc' | 'desc', status?: RunStatus, agentName: string | null = 'helper') => {
      const out: RunListItem[] = [];
      let after;
      for (;;) {
        const page = await s.admission.listRuns({ orgId: O, ...(agentName !== null ? { agent: agentName } : {}), ...(status ? { status } : {}), order, limit: 2, ...(after ? { after } : {}) });
        out.push(...page.items);
        if (!page.next) break;
        after = page.next;
      }
      return out;
    };
    // Today's contract: filter, then slice. The same result as filtering the whole list in its order.
    const want = (order: 'asc' | 'desc', st?: RunStatus) => {
      const ids = statuses.map((x, i) => [`r${i}`, x] as const).filter(([, x]) => st === undefined || x === st).map(([id]) => id);
      return order === 'asc' ? ids : ids.reverse();
    };
    for (const order of ['asc', 'desc'] as const) {
      for (const st of [undefined, 'completed', 'running'] as const) {
        expect((await all(order, st)).map((x) => x.runId), `${order}/${st}`).toEqual(want(order, st));
      }
    }
    const first = await s.admission.listRuns({ orgId: O, agent: 'helper', status: 'completed', limit: 1 });
    expect(first.items.map((x) => x.runId)).toEqual(['r0']);
    const unfiltered = await all('asc', undefined, null);
    expect(unfiltered.find((x) => x.runId === 'birth')).toMatchObject({ status: 'completed', admitted: false });
    expect(unfiltered.map((x) => x.runId)).toContain('wf');
    // A person's view lists that person's runs only.
    await s.admission.admit(agent('bobs', { caller: user('bob') }));
    const bob = await s.admission.listRuns({ via: personView(s, 'bob'), orgId: O });
    expect(bob.items.map((x) => x.runId)).toEqual(['bobs']);
  }));

  it('THE FROZEN REQUEST and runOwnerOf: the stamp, the owner, the kind once frozen, the rebuilt record; a missing run', () => withFreshStore(leg, async (s) => {
    expect(await s.admission.runOwnerOf({ orgId: O, runId: 'none' })).toEqual({ state: 'missing' });
    await s.admission.admit(agent('fr', { threadId: 'th', details: { actor: 'act', starter: 'ann', workKey: 'k', workKeyHash: 'cd'.repeat(32), workScope: 'ann', workScopeKind: 'resource' } }));
    let owner = await s.admission.runOwnerOf({ orgId: O, runId: 'fr' });
    // Before the freeze an agent run reads `other`, as today's birth record (no prompt) does.
    expect(owner).toMatchObject({ state: 'owned', owner: { kind: 'user', id: 'ann', orgId: O }, kind: 'other', recorded: true });
    expect((owner as { record: Record<string, unknown> }).record).toEqual({ resourceId: 'ann', orgId: O, threadId: 'th', agent: 'helper', workKey: 'k', workScope: { kind: 'resource', value: 'ann' }, actor: 'act', startedBy: 'ann' });
    expect(await s.admission.readFrozenRequest({ orgId: O, runId: 'fr' })).toEqual({ actor: 'act', starter: 'ann', hasInput: false, ownerRecorded: true, kind: 'agent' });
    await freezeInput(s, O, 'fr', { prompt: 'hello' }, 'door');
    owner = await s.admission.runOwnerOf({ orgId: O, runId: 'fr' });
    expect(owner).toMatchObject({ kind: 'agent', recorded: true });
    const rec = (owner as { record: Record<string, unknown> }).record;
    expect(rec).toMatchObject({ prompt: 'hello', origin: 'door' });
    expect(typeof rec.at).toBe('number');
    // A staff-owned run in the root scope names no organization.
    await s.admission.admit(agent('root-run', { orgId: '', caller: STAFF }));
    expect(await s.admission.runOwnerOf({ orgId: '', runId: 'root-run' })).toMatchObject({ owner: { kind: 'staff' }, record: { ownerKind: 'staff' } });
    // A decision refuses a person's port, with today's message; a read through it reaches that person's runs only.
    await expect(s.admission.runOwnerOf({ via: personView(s, 'ann'), orgId: O, runId: 'fr' })).rejects.toThrow(/end user's VIEW/);
    expect(await s.admission.readFrozenRequest({ via: personView(s, 'bob'), orgId: O, runId: 'fr' })).toBeUndefined();
  }));

  it('the rules that read the frozen request: four eyes refuses the starter, the recorded-input rule refuses a caller system message where today\'s origin test does, priorWork reads an unstamped or frozen run as prior work', () => withFreshStore(leg, async (s) => {
    await s.admission.admit(agent('fe', { details: { starter: 'ann' } }));
    await freezeInput(s, O, 'fe', { prompt: 'p' });
    const frozen = await s.admission.readFrozenRequest({ orgId: O, runId: 'fe' });
    const startedBy = starterForApprovals(frozen, 'someone-entering');
    expect(startedBy).toBe('ann');
    const rule = fourEyes();
    expect(await rule({ answeredAs: 'staff', answeredBy: 'ann', startedBy } as never)).toBe(false);
    expect(await rule({ answeredAs: 'staff', answeredBy: 'operator', startedBy } as never)).toBe(true);
    // The recorded-input rule: a system message with no origin is refused; `host` or `door` is trusted.
    const sys = { messages: [{ role: 'system', content: 'x' }, { role: 'user', content: 'y' }] };
    await s.admission.admit(agent('sys-none'));
    await freezeInput(s, O, 'sys-none', sys, null);
    expect(recordedInputRefusal('sys-none', await s.admission.readFrozenRequest({ orgId: O, runId: 'sys-none' }))).toBeInstanceOf(CallerSystemMessageError);
    await s.admission.admit(agent('sys-host'));
    await freezeInput(s, O, 'sys-host', sys, 'host');
    expect(recordedInputRefusal('sys-host', await s.admission.readFrozenRequest({ orgId: O, runId: 'sys-host' }))).toBeUndefined();
    // priorWork: none for a missing run and a run with nothing frozen; yes once frozen.
    const pw = async (id: string) => priorWorkOf(await s.admission.runOwnerOf({ orgId: O, runId: id }), await s.admission.readFrozenRequest({ orgId: O, runId: id }));
    expect(await pw('missing')).toBe(false);
    await s.admission.admit(agent('fresh'));
    expect(await pw('fresh')).toBe(false);
    expect(await pw('fe')).toBe(true);
    expect(priorWorkOf({ state: 'owned', owner: STAFF, kind: 'other', recorded: false }, undefined)).toBe(true);
    // The server's resume lock reads `actor` at any stage.
    await s.admission.admit(agent('act', { details: { actor: 'end-1' } }));
    expect(resumeActorRefused(await s.admission.readFrozenRequest({ orgId: O, runId: 'act' }), 'operator')).toBe(true);
    expect(resumeActorRefused(await s.admission.readFrozenRequest({ orgId: O, runId: 'act' }), 'end-1')).toBe(false);
  }));

  it('a primitive\'s first write: no identity births an `unknown` run with its family\'s started_by; a stranger losing to the winner is refused; an existing run writes nothing', () => withFreshStore(leg, async (s) => {
    expect(await s.admission.birthIfMissing({ orgId: O, runId: 'job:j1', caller: UNKNOWN })).toMatchObject({ outcome: 'born' });
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'job:j1' }, { started_by: 'text', owner_kind: 'text' })).toEqual({ started_by: 'job', owner_kind: 'unknown' });
    let gated = 0;
    expect(await s.admission.birthIfMissing({ orgId: O, runId: 'job:j1', caller: user('ann'), gate: async () => { gated++; } })).toEqual({ outcome: 'existed' });
    expect(gated).toBe(0);
    await expect(s.admission.birthIfMissing({ orgId: O, runId: 'bad', caller: UNKNOWN, gate: async () => { throw new Error('refused by the gate'); } })).rejects.toThrow(/gate/);
    expect(await rowOf(s, 'runs', { org_id: O, run_id: 'bad' }, { owner_kind: 'text' })).toBeUndefined();
  }));

  it('take a thread\'s turn: taken on a quiet live thread, held by another until its run has an outcome, waits while a run of the thread executes, refused on a thread that is not live', () => withFreshStore(leg, async (s) => {
    await s.admission.admit(agent('parent', { threadId: 'th' }));
    await setRunState(s, O, 'parent', { execStatus: 'running' });
    const turn = (runId: string) => s.admission.takeThreadTurn({ orgId: O, threadId: 'th', runId, parentRunId: 'parent' });
    expect(await turn('cont:parent:a')).toEqual({ outcome: 'wait', why: 'executing' });
    await setRunState(s, O, 'parent', { execStatus: null, outcome: 'completed' });
    expect(await turn('cont:parent:a')).toEqual({ outcome: 'taken' });
    // Another continuation: the holder has no runs row and no tombstone: not free.
    expect(await turn('cont:parent:b')).toEqual({ outcome: 'wait', why: 'held' });
    await s.admission.admit(agent('cont:parent:a', { threadId: 'th', startedBy: 'continuation', threadAccess: 'continuation' }));
    await setRunState(s, O, 'cont:parent:a', { outcome: 'completed' });
    expect(await turn('cont:parent:b')).toEqual({ outcome: 'taken' });
    await setThreadState(s, O, 'th', 'deleting');
    await expect(turn('cont:parent:c')).rejects.toBeInstanceOf(ThreadNotLiveError);
    expect((await rowOf(s, 'threads', { org_id: O, thread_id: 'th' }, { turn_run_id: 'text' }))!.turn_run_id).toBe('cont:parent:b');
  }));
});
