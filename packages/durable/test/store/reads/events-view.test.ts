// Studio's events view (plan A14 "the events view"; §9b package 5 7, P5-3, the judge's ruling P5-16): a NEW read. Each
// organization sees, per consumer, its OWN backlog (its events above the consumer's cursor, a capped "N+" count) and
// its own dead letters; the global lag, the last poll and the topic's dead-letter count are the root operator's only.
// A store without the events package has no consumer. Rows written through the events domain's own operations.
import { expect } from 'vitest';
import { StoreViewRefusedError } from '../../../src/store/errors.js';
import { engineOf } from '../../../src/store/port.js';
import { eventsOps } from '../../../src/store/events/ops.js';
import { sqlEvents } from '../../../src/store/events/sql.js';
import { mongoEvents } from '../../../src/store/events/mongo.js';
import { orgView, personView, rootView } from '../../../src/store/views.js';
import { withFreshStore } from '../harness.js';
import { eachLeg, readsOf } from './fixture.js';

eachLeg('reads: the events view', (leg, it) => {
  it('each organization its own backlog, capped; the global lag for the root only; refused through a person', () => withFreshStore(leg, async (s) => {
    const e = engineOf(s);
    const ev = eventsOps(() => s, e.family === 'sql' ? sqlEvents(e, s.keys) : mongoEvents(e, s.keys));
    // The consumer is registered by its first poll, before any event; then the log is numbered, nothing read.
    await ev.readPage({ topic: 'orders', consumer: 'mailer' });
    for (let i = 0; i < 3; i++) await ev.emit({ topic: 'orders', orgId: 'org-a', payload: { i } });
    await ev.emit({ topic: 'orders', orgId: 'org-b', payload: { i: 9 } });
    await ev.numberEvents({ topic: 'orders' });
    const r = readsOf(s);
    const [a] = await r.eventsView({ via: orgView(s, 'org-a') });
    expect(a).toEqual({ topic: 'orders', consumer: 'mailer', status: 'active', backlog: 3, backlogMore: false, dead: 0, deadMore: false });
    expect(a).not.toHaveProperty('global');
    expect((await r.eventsView({ via: orgView(s, 'org-a'), cap: 2 }))[0]).toMatchObject({ backlog: 2, backlogMore: true });
    expect((await r.eventsView({ orgId: 'org-b' }))[0]).toMatchObject({ backlog: 1, backlogMore: false });
    // The root operator: its own backlog (none), and the global figures.
    const [root] = await r.eventsView({ via: rootView(s) });
    expect(root).toMatchObject({ backlog: 0, global: { lag: 4, dead: 0, deadMore: false, lastPolledAt: expect.any(Number) } });
    await expect(r.eventsView({ via: personView(orgView(s, 'org-a'), 'ann') })).rejects.toThrow(StoreViewRefusedError);
  }, { packages: ['events'] }));

  it('a store without the events package: no consumer, no statement on a table it does not have', () => withFreshStore(leg, async (s) => {
    expect(await readsOf(s).eventsView({ orgId: 'org-a' })).toEqual([]);
  }));
});
