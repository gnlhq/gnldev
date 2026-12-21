// The conversation-and-memory domain's races under THE INTERLEAVING STEPPER (plan §2.8 "Races", A11 DONE; stepper.ts):
// one call held before its statement N, for EVERY N of its path (counted by the recorder on a scratch call), while the
// other runs inside the window; then released. On every store (SQLite, one writer, runs the second after the window).
//   - two builders of one observation `observe:<n>`: one row, one `committed`, the counters moved once (no skipped,
//     duplicate or lost observation; P5 THE INTERLEAVING, CLOSED);
//   - a builder against a reflector: both committed, two distinct increasing `pos` (PL108d);
//   - two working-memory merges: neither update lost (P7); and concurrent merges from two connections, 0 lost;
//   - the purge's start against a turn's admission on the thread (B3): the purge refuses (the run is in flight), or the
//     turn meets `deleting`, or it lands on a new, empty thread after the purge; never a turn inside a purged thread.
import { expect } from 'vitest';
import { stepAt } from '../stepper.js';
import { countRows, eachLeg, openMemory, runOn, setRunState, threadWith, type MemoryStore } from './fixture.js';

async function statementsOf(r: MemoryStore, op: string, call: () => Promise<unknown>): Promise<number> {
  const m = r.mark();
  await call().catch(() => undefined);
  return r.since(op, m).length;
}
const value = <T>(s: PromiseSettledResult<T>): T => { if (s.status === 'rejected') throw s.reason; return s.value; };

eachLeg('memory races', (leg, it) => {
  it('two builders of one observation, stepped at every statement: one row, one committed, the counters moved once', async () => {
    const r = await openMemory(await leg.fresh());
    const m = r.memory;
    await threadWith(r.store, 'scratch', 't', 2);
    const obs = (o: string, text: string) => m.commitObservation({ orgId: o, threadId: 't', n: 0, fromSeq: 1, toSeq: 2, text, sourceSeqs: [1, 2] });
    const N = await statementsOf(r, 'memory.commitObservation', () => obs('scratch', 'x'));
    expect(N).toBeGreaterThanOrEqual(3);
    for (let n = 1; n <= N; n++) {
      const o = `o${n}`;
      await threadWith(r.store, o, 't', 2);
      const out = await stepAt(r, 'memory.commitObservation', n, () => obs(o, 'a'), () => obs(o, 'b'));
      expect(out.reachedHold).toBe(true);
      expect([value(out.first), value(out.second)].sort()).toEqual(['committed', 'moved']);
      const rows = await m.getObservations({ orgId: o, threadId: 't' });
      expect(rows.map((x) => x.id)).toEqual(['obs-0']);
      expect(await m.omState({ orgId: o, threadId: 't' })).toMatchObject({ observedSeq: 2, observeSeq: 1, nextPos: 1 });
    }
    await r.store.close();
  }, 120_000);

  it('a builder against a reflector, stepped at every statement: both committed, two distinct increasing positions', async () => {
    const r = await openMemory(await leg.fresh());
    const m = r.memory;
    const prep = async (o: string) => {
      await threadWith(r.store, o, 't', 4);
      await m.commitObservation({ orgId: o, threadId: 't', n: 0, fromSeq: 1, toSeq: 2, text: 'a', sourceSeqs: [1, 2] });
    };
    const obs = (o: string) => m.commitObservation({ orgId: o, threadId: 't', n: 1, fromSeq: 3, toSeq: 4, text: 'b', sourceSeqs: [3, 4] });
    const refl = (o: string) => m.commitReflection({ orgId: o, threadId: 't', m: 0, text: 'r', sourceIds: ['obs-0'], fromSeq: 1, toSeq: 2 });
    await prep('scratch');
    const N = await statementsOf(r, 'memory.commitObservation', () => obs('scratch'));
    for (let n = 1; n <= N; n++) {
      const o = `p${n}`;
      await prep(o);
      const out = await stepAt(r, 'memory.commitObservation', n, () => obs(o), () => refl(o));
      expect([value(out.first), value(out.second)]).toEqual(['committed', 'committed']);
      const st = (await m.omState({ orgId: o, threadId: 't' }))!;
      expect(st.nextPos).toBe(3);
      const ids = (await m.getObservations({ orgId: o, threadId: 't' })).map((x) => x.id);
      expect(ids[0]).toBe('obs-0');
      expect([...ids].sort()).toEqual(['obs-0', 'obs-1', 'obs-r0']);
    }
    await r.store.close();
  }, 120_000);

  it('two working-memory merges, stepped at every statement: neither update is lost', async () => {
    const r = await openMemory(await leg.fresh());
    const m = r.memory;
    const add = (o: string, k: string) => m.updateWorkingMemory({ orgId: o, scope: { kind: 'subject', id: 'ann' }, merge: (c) => ({ ...(c as object | undefined), [k]: true }) });
    await add('scratch', 'x');
    const N = await statementsOf(r, 'memory.updateWorkingMemory', () => add('scratch', 'y'));
    expect(N).toBeGreaterThanOrEqual(4);
    for (let n = 1; n <= N; n++) {
      const o = `w${n}`;
      await add(o, 'base');
      const out = await stepAt(r, 'memory.updateWorkingMemory', n, () => add(o, 'a'), () => add(o, 'b'));
      value(out.first); value(out.second);
      expect(await m.getWorkingMemory({ orgId: o, key: 'resource:ann' })).toEqual({ base: true, a: true, b: true });
    }
    await r.store.close();
  }, 120_000);

  it('concurrent merges from two connections of one store: 0 lost updates', async () => {
    if (leg.memory) return; // two connections need a database that can be opened twice; the file leg runs it
    const t = await leg.fresh();
    const a = await openMemory(t);
    const b = await openMemory(t);
    const inc = (x: MemoryStore) => x.memory.updateWorkingMemory({ orgId: 'o', scope: { kind: 'subject', id: 'ann' }, merge: (c) => ({ n: ((c as { n?: number } | undefined)?.n ?? 0) + 1 }) });
    const K = 40;
    const out = await Promise.allSettled([...Array.from({ length: K }, () => inc(a)), ...Array.from({ length: K }, () => inc(b))]);
    const lost = out.filter((x) => x.status === 'rejected');
    // A merge that lost eight races in a row is refused whole (retryable) and wrote nothing: never a lost update.
    expect(lost.every((x) => (x as PromiseRejectedResult).reason?.name === 'WorkingMemoryContendedError')).toBe(true);
    expect(await a.memory.getWorkingMemory({ orgId: 'o', key: 'resource:ann' })).toEqual({ n: 2 * K - lost.length });
    await a.store.close(); await b.store.close();
  }, 120_000);

  it('the purge\'s start against a turn\'s admission on the thread, stepped at every statement: refused, or the turn refused, or a new empty thread; never a turn in a purged thread', async () => {
    const r = await openMemory(await leg.fresh());
    const m = r.memory;
    const prep = async (o: string) => { await threadWith(r.store, o, 't', 2); await setRunState(r.store, o, 'run-t', { outcome: 'completed' }); };
    await prep('scratch');
    const N = await statementsOf(r, 'memory.purgeThread', () => m.purgeThread({ orgId: 'scratch', threadId: 't' }));
    expect(N).toBeGreaterThanOrEqual(10);
    for (let n = 1; n <= N; n++) {
      const o = `q${n}`;
      await prep(o);
      const out = await stepAt(r, 'memory.purgeThread', n, () => m.purgeThread({ orgId: o, threadId: 't' }), () => runOn(r.store, o, 'turn', 't'));
      const purged = out.first.status === 'fulfilled';
      const admitted = out.second.status === 'fulfilled';
      if (!purged) expect(String((out.first as PromiseRejectedResult).reason)).toMatch(/in flight/);
      if (!admitted) expect(String((out.second as PromiseRejectedResult).reason)).toMatch(/being deleted|not there/);
      expect(purged || admitted).toBe(true);
      if (purged) expect(await countRows(r.store, 'messages', { org_id: o, thread_id: 't' })).toBe(0);
      if (admitted) {
        expect(await countRows(r.store, 'runs', { org_id: o, run_id: 'turn' })).toBe(1);
        expect((await m.getThread({ orgId: o, threadId: 't' }))).toBeDefined();
      }
    }
    await r.store.close();
  }, 300_000);
});
