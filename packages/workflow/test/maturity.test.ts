// Phase 13B — workflow maturity: foreach/loop (control flow, journaled) + sleep (scheduled) +
// waitFor (evented) suspend/resume. (waitFor's `check` in real usage hooks into @gnldev/events.)
import { describe, it, expect, vi } from 'vitest';
import { workflow, sleep, waitFor } from '../src/index.js';
import { storeJournal } from './fixtures/store-journal.js';

const memJournal = storeJournal;

describe('@gnldev/workflow maturity', () => {
  it('foreach: journaled per item → completed ones do not run again on resume', async () => {
    const journal = memJournal();
    const seen: number[] = [];
    const wf = workflow<number[]>().foreach(
      (input) => input,
      async (item: number) => {
        seen.push(item);
        return item * 2;
      },
      'double',
    );
    const out = await wf.run([1, 2, 3], { runId: 'f1', journal });
    expect(out).toEqual([2, 4, 6]);
    expect(seen).toEqual([1, 2, 3]);

    // resume (same runId): all journaled → none of them run again.
    const out2 = await wf.run([1, 2, 3], { runId: 'f1', journal });
    expect(out2).toEqual([2, 4, 6]);
    expect(seen).toEqual([1, 2, 3]); // unchanged
  });

  it('loop: repeats until the condition is satisfied', async () => {
    const journal = memJournal();
    const wf = workflow<number>().loop(
      async (n: number) => n + 1,
      (out) => out < 3,
      { id: 'inc' },
    );
    expect(await wf.run(0, { runId: 'l1', journal })).toBe(3);
  });

  it('sleep: suspends before time elapses → resumes completed once time elapses', async () => {
    // The clock is held: on real time, a loaded host spent the 40 ms before the first run reached the step,
    // which then rightly did not wait — the test read that as a sleep that did not suspend.
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'], now: t0 });
    try {
      const journal = memJournal();
      const wf = workflow<{ ok: boolean }>().then(sleep('wait', t0 + 40) as any);

      vi.setSystemTime(t0 + 39);
      const r1 = await wf.runResumable({ ok: true }, { runId: 's1', journal });
      expect(r1.status).toBe('suspended');

      vi.setSystemTime(t0 + 40);
      const r2 = await wf.runResumable({ ok: true }, { runId: 's1', journal });
      expect(r2.status).toBe('completed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('waitFor: suspends while no event, resumes completed once the event arrives (events synergy)', async () => {
    const journal = memJournal();
    const bus = { approved: false }; // in reality @gnldev/events listLog/consume
    const wf = workflow<{ id: string }>()
      .then({ id: 'prepare', run: async (i: any) => i })
      .then(waitFor('approval', async () => (bus.approved ? { ok: true } : null)) as any);

    const r1 = await wf.runResumable({ id: 'x' }, { runId: 'w1', journal });
    expect(r1.status).toBe('suspended');
    expect((r1 as any).stepId).toBe('approval');

    bus.approved = true; // the event arrived (e.g. an approval was published)
    const r2 = await wf.runResumable({ id: 'x' }, { runId: 'w1', journal });
    expect(r2.status).toBe('completed');
    expect((r2 as any).output).toEqual({ ok: true });
  });
});

describe('sleep takes an absolute time and refuses anything else', () => {
  // Measured before: NaN, undefined and a string date made `Date.now() < untilMs`
  // false, so the step did not wait and the workflow went straight on; Infinity slept forever.
  it('a value that is not a time is refused when the step is built, naming it and the way out', () => {
    for (const bad of [NaN, undefined, '2099-01-01', Infinity, -Infinity, new Date('nope')]) {
      expect(() => sleep('wait', bad as any), String(bad)).toThrow(/sleep\('wait'\) needs an absolute time.*Date\.now\(\) \+ ms/s);
    }
  });
  it('epoch milliseconds and a Date both wait until that time', async () => {
    for (const until of [Date.now() + 60_000, new Date(Date.now() + 60_000)]) {
      const journal = memJournal();
      const wf = workflow<unknown>().then(sleep('wait', until) as any);
      const r = await wf.runResumable({}, { runId: 'z' + Math.random(), journal });
      expect(r.status).toBe('suspended');
      expect((r as any).reason).toEqual({ kind: 'time', untilMs: +until });
    }
  });
});
