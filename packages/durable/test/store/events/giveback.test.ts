// The events domain's GIVE-BACK (a handler's own store write refused by an upgrade gives the attempt back, today's
// `events/src/index.ts:617-624`): a held row goes back to `pending` with one attempt fewer, conditioned on the row's hold
// token, in ONE statement. Here: its rule, a kill at every statement of it (before it is sent, after it ran), and a race
// against the holder's own acknowledgement under THE INTERLEAVING STEPPER. On every store.
import { expect, vi } from 'vitest';
import type { EventsOps, DeliveryHolder } from '../../../src/store/events/types.js';
import { stepAt } from '../stepper.js';
import { drain, eachLeg, logClaims, logState, openEvents, type EventsStore } from './fixture.js';

async function held(ev: EventsOps, topic: string): Promise<DeliveryHolder> {
  await ev.emit({ topic, payload: 1 });
  await ev.readPage({ topic, consumer: 'c' });
  const [row] = await ev.dueDeliveries({ topic, consumer: 'c' });
  const t = await ev.take({ topic, consumer: 'c', due: row!, maxAttempts: 5, leaseMs: 60_000 });
  if (t.outcome !== 'held') throw new Error('expected a held row');
  return t.holder;
}
const row = async (r: EventsStore, topic: string) => (await logState(r.store, topic)).deliveries[0]!;
const value = <T>(s: PromiseSettledResult<T>): T => { if (s.status === 'rejected') throw s.reason; return s.value; };

eachLeg('events giveBack', (leg, it) => {
  it('returns a held row to pending with one attempt fewer; a second call, a stale token and a delivered row are lost; the row is due again', async () => {
    const r = await openEvents(await leg.fresh());
    const h = await held(r.events, 't');
    expect(await row(r, 't')).toMatchObject({ status: 'held', attempts: 1 });
    expect(await r.events.giveBack({ holder: { ...h, holdToken: 'f'.repeat(32) } })).toBe(false);
    expect(await row(r, 't')).toMatchObject({ status: 'held', attempts: 1 });
    expect(await r.events.giveBack({ holder: h })).toBe(true);
    expect(await row(r, 't')).toMatchObject({ status: 'pending', attempts: 0 });
    expect(await r.events.giveBack({ holder: h })).toBe(false);
    expect(await row(r, 't')).toMatchObject({ status: 'pending', attempts: 0 });
    // Due again, and a take counts the attempt anew.
    expect(await drain(r.events, 't', 'c')).toBe(1);
    expect(await row(r, 't')).toMatchObject({ status: 'delivered', attempts: 1 });
    expect(await r.events.giveBack({ holder: h })).toBe(false);
    expect(logClaims(await logState(r.store, 't'))).toEqual([]);
    await r.store.close();
  });

  for (const mode of ['throw', 'throw-after'] as const) {
    it(`a kill at the statement of giveBack (${mode === 'throw' ? 'before it is sent' : 'after it ran'}) leaves the row held or given back whole; the call again ends as an uninterrupted one`, async () => {
      const quiet = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const r = await openEvents(await leg.fresh());
        const h = await held(r.events, 't');
        const m = r.mark();
        await r.events.giveBack({ holder: h }); // the scratch call counts the statements, and gives the row back
        const N = r.since('events.giveBack', m).length;
        expect(N).toBe(1);
        for (let n = 1; n <= N + 1; n++) {
          const topic = `k${n}`;
          const hk = await held(r.events, topic);
          r.arm({ operation: 'events.giveBack', statement: n, mode: { kind: mode } });
          const killed = await r.events.giveBack({ holder: hk }).then(() => false, () => true);
          expect(killed, `the kill at ${n}`).toBe(n <= N);
          const after = await row(r, topic);
          if (n > N) expect(after).toMatchObject({ status: 'pending', attempts: 0 });
          else if (mode === 'throw') expect(after).toMatchObject({ status: 'held', attempts: 1 });
          else expect(after).toMatchObject({ status: 'pending', attempts: 0 });
          expect(logClaims(await logState(r.store, topic))).toEqual([]);
          // The call again: given back once, or already given back (lost), never twice (attempts never below 0).
          const again = await r.events.giveBack({ holder: hk });
          expect(again).toBe(n <= N && mode === 'throw');
          expect(await row(r, topic)).toMatchObject({ status: 'pending', attempts: 0 });
        }
        await r.store.close();
      } finally { quiet.mockRestore(); }
    }, 120_000);
  }

  it('against the holder\'s own acknowledgement, stepped at its statement: acknowledged-first loses the give-back; give-back-first, the acknowledgement still delivers', async () => {
    const r = await openEvents(await leg.fresh());
    const ev = r.events;
    for (const first of ['giveBack', 'acknowledge'] as const) {
      const topic = `race-${first}`;
      const h = await held(ev, topic);
      const out = first === 'giveBack'
        ? await stepAt(r, 'events.giveBack', 1, () => ev.giveBack({ holder: h }), () => ev.acknowledge({ holder: h }))
        : await stepAt(r, 'events.acknowledge', 1, () => ev.acknowledge({ holder: h }), () => ev.giveBack({ holder: h }));
      expect(out.reachedHold).toBe(true);
      const results = first === 'giveBack' ? { giveBack: value(out.first), ack: value(out.second) } : { ack: value(out.first), giveBack: value(out.second) };
      const st = await row(r, topic);
      // Whichever ran first (the stepper's window decides, and SQLite serializes), the end is a serial order of the two:
      // acknowledged first: the give-back is lost and the attempt stays spent; given back first: the acknowledgement
      // (not conditioned on the token) still delivers, with the attempt back. Never a row held or pending afterwards.
      expect(results.ack).toBe(true);
      expect(st.status).toBe('delivered');
      if (results.giveBack) expect(st.attempts).toBe(0);
      else expect(st.attempts).toBe(1);
      expect(logClaims(await logState(r.store, topic))).toEqual([]);
    }
    await r.store.close();
  }, 120_000);
});
