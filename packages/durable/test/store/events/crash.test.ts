// A kill at every statement of each events write path of more than one statement, on every store (plan §2.8 "Crash";
// A12 DONE "SIGKILL between numbering and commit leaves no seq reused and no gap read as an event"), by the pattern of
// tool-calls/crash.test.ts: THE STORE LAYER'S FAULT INJECTION stops the operation at statement N, before it is sent
// (`throw`) or after the server ran it (`throw-after`), for EVERY N of the path recorded on a scratch topic; the store is
// closed and the database reopened (as after a SIGKILL); THE LOG'S CLAIMS are read (no `seq` given twice or above the
// counter, no delivery row without its event, no cursor past an event without that consumer's row); the call is made
// again and the topic ends in the same state as an uninterrupted call leaves (paths of several transactions keep what
// their committed transactions wrote, and the call again finishes the rest). The kill at N + 1 must not fire.
import { expect, vi } from 'vitest';
import type { EventsOps } from '../../../src/store/events/types.js';
import type { Target } from '../harness.js';
import { ageRows, drain, eachLeg, logClaims, logState, openEvents, type EventsStore, type LogState } from './fixture.js';

interface Path {
  readonly name: string;
  readonly op: string;
  prepare(f: EventsStore, topic: string, org: string): Promise<{ eventId?: string }>;
  call(ev: EventsOps, topic: string, org: string, ctx: { eventId?: string }): Promise<unknown>;
  readonly atLeast: number;
}

const quarantine = async (ev: EventsOps, topic: string) => {
  await ev.readPage({ topic, consumer: 'c' });
  for (const row of await ev.dueDeliveries({ topic, consumer: 'c' })) {
    const t = await ev.take({ topic, consumer: 'c', due: row, maxAttempts: 1, leaseMs: 60_000 });
    if (t.outcome === 'held') await ev.fail({ holder: t.holder, maxAttempts: 1, retryDelayMs: 0, error: 'x' });
  }
};

const PATHS: readonly Path[] = [
  { name: 'an emit of a new owner (first-use rows, the event)', op: 'events.emit', atLeast: 6,
    prepare: async () => ({}),
    call: (ev, topic, org) => ev.emit({ topic, payload: { n: 1 }, id: 'k', orgId: org, resourceId: 'p', maxDepth: 10 }) },
  { name: 'a numbering step', op: 'events.numberEvents', atLeast: 6,
    prepare: async ({ events: ev }, topic) => { for (let i = 0; i < 2; i++) await ev.emit({ topic, payload: i }); return {}; },
    call: (ev, topic) => ev.numberEvents({ topic }) },
  { name: 'a page with the consumer\'s creation (numbering, the page, the cursor)', op: 'events.readPage', atLeast: 9,
    prepare: async ({ events: ev }, topic) => { for (let i = 0; i < 3; i++) await ev.emit({ topic, payload: i }); return {}; },
    call: (ev, topic) => ev.readPage({ topic, consumer: 'c' }) },
  { name: 'a release', op: 'events.retryDeadEvent', atLeast: 2,
    prepare: async ({ events: ev }, topic) => { const { id } = await ev.emit({ topic, payload: 1, orgId: 'o', resourceId: 'p' }); await quarantine(ev, topic); return { eventId: id }; },
    call: (ev, topic, _o, ctx) => ev.retryDeadEvent({ topic, consumer: 'c', eventId: ctx.eventId! }) },
  { name: 'removeConsumer (the mark, the batches, the row)', op: 'events.removeConsumer', atLeast: 5,
    prepare: async ({ events: ev }, topic) => { for (let i = 0; i < 3; i++) await ev.emit({ topic, payload: i }); await ev.readPage({ topic, consumer: 'c' }); return {}; },
    call: (ev, topic) => ev.removeConsumer({ topic, consumer: 'c', batchSize: 2 }) },
  { name: 'a sweep of delivered events', op: 'events.sweepEvents', atLeast: 8,
    prepare: async (f, topic) => { for (let i = 0; i < 3; i++) await f.events.emit({ topic, payload: i }); await drain(f.events, topic, 'c'); await ageRows(f.store, 'events', 'created_at', topic, 3_600_000); return {}; },
    call: (ev) => ev.sweepEvents({ deliveredHorizonMs: 60_000, batchSize: 2 }) },
  { name: 'the eraser of a person', op: 'events.eraseEvents', atLeast: 4,
    prepare: async ({ events: ev }, topic, org) => { for (let i = 0; i < 3; i++) await ev.emit({ topic, payload: i, orgId: org, resourceId: 'p' }); await ev.readPage({ topic, consumer: 'c' }); return {}; },
    call: (ev, _t, org) => ev.eraseEvents({ orgId: org, subjectId: 'p', batchSize: 2 }) },
];

/** The state with the round's organization written as one name, so rounds compare. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const norm = (st: LogState, org: string): LogState => ({
  ...st,
  events: st.events.map((e) => ({ ...e, org: e.org === org ? 'ORG' : e.org, id: UUID.test(e.id) ? 'UUID' : e.id })).sort((a, b) => (a.seq ?? -1) - (b.seq ?? -1)),
});

async function killEach(target: Target, path: Path, mode: 'throw' | 'throw-after'): Promise<void> {
  let f = await openEvents(target);
  // Every round's topic sorts before the last ones', so a sweep meets it first (the earlier rounds hold no events).
  const topicOf = (k: number) => `${mode}-${String(900 - k).padStart(3, '0')}`;
  const ref = topicOf(0);
  let ctx = await path.prepare(f, ref, 'ref');
  let m = f.mark();
  await path.call(f.events, ref, 'ref', ctx);
  const N = f.since(path.op, m).length;
  expect(N).toBeGreaterThanOrEqual(path.atLeast);
  const want = norm(await logState(f.store, ref), 'ref');
  expect(logClaims(want)).toEqual([]);
  for (let n = 1; ; n++) {
    const topic = topicOf(n);
    const org = `${mode}-o${n}`;
    ctx = await path.prepare(f, topic, org);
    f.arm({ operation: path.op, statement: n, mode: { kind: mode } });
    m = f.mark();
    const out = await path.call(f.events, topic, org, ctx).then((value) => ({ value }), (error: unknown) => ({ error }));
    if ('value' in out) {
      expect(n - 1, `the kill at ${n} did not fire: the path has ${f.since(path.op, m).length} statements, recorded ${N}`).toBe(N);
      expect(norm(await logState(f.store, topic), org)).toEqual(want);
      break;
    }
    expect(String(out.error)).toMatch(/injected fault/);
    await f.store.close();
    f = await openEvents(target);
    expect(logClaims(await logState(f.store, topic)), `${path.name}: after a kill at ${mode} ${n}`).toEqual([]);
    await path.call(f.events, topic, org, ctx);
    expect(norm(await logState(f.store, topic), org), `${path.name}: the call again after the kill at ${n}`).toEqual(want);
  }
  await f.store.close();
}

eachLeg('events crash', (leg, it) => {
  for (const path of PATHS) {
    for (const mode of ['throw', 'throw-after'] as const) {
      it(`a kill at every statement of ${path.name} (${mode === 'throw' ? 'before it is sent' : 'after it ran'}) keeps the log's claims; the call again ends as an uninterrupted one`, async () => {
        if (leg.memory) return; // an in-memory database cannot be reopened; the file leg runs the same case
        const quiet = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try { await killEach(await leg.fresh(), path, mode); } finally { quiet.mockRestore(); }
      }, 300_000);
    }
  }
});
