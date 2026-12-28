// A retry's attempts count per START of the run: they come back when a FAILED run is started again (whoever starts it), never after
// a wait, and a fallback that has begun stays the way. (After a crash they do not come back either: a-restart-after-a-kill... and
// workflow/test/retry.test.ts, on a real killed process.)
// ORDER, NOT TIMING: no gates needed, each start ends before the next.
import { describe, it, expect } from 'vitest';
import { workflow, step, retry, suspendWorkflow } from '@gnldev/workflow';
import { STORES } from './cancel-test-stores.js';
import { rigOf, caught } from './karar-a/rig.js';

describe.each(STORES)('a retry\'s attempts — %s', (_name, make) => {
  it('every start of a FAILED run has its three attempts: 3, 6, 9; the stored count never passes the policy', async () => {
    const r = await rigOf(make); let tries = 0;
    const wf = workflow<any>().then(retry(step('t', async () => { tries++; throw new Error('down'); }), { attempts: 3, backoffMs: 0 }));
    for (const total of [3, 6, 9]) {
      expect(await caught(wf.runResumable({}, { runId: 'x', journal: r.journal }))).toMatchObject({ name: 'RetryExhaustedError', attempts: 3 });
      expect(tries).toBe(total);
      expect(await r.row('x', 'wf:t')).toMatchObject({ attempts: 3 });
    }
  });

  it('a wait gives nothing back: two failed tries, a wait, and after the answer one try is left', async () => {
    const r = await rigOf(make); let calls = 0;
    const wf = workflow<any>().then(retry(step('t', async (_i: unknown, ctx: any) => {
      calls++;
      if (calls <= 2) throw new Error(`down ${calls}`);
      const said = ctx.resumeData ? await ctx.resumeData('ok') : undefined;
      if (said === undefined) suspendWorkflow('ok');
      throw new Error('down after the answer');
    }), { attempts: 3, backoffMs: 0 }));
    expect(await wf.runResumable({}, { runId: 'x', journal: r.journal })).toMatchObject({ status: 'suspended', waitId: 'ok' });
    expect(calls).toBe(3);
    expect(await r.row('x', 'wf:t')).toMatchObject({ attempts: 2 }); // the wait spent none
    expect(await caught(wf.runResumable({}, { runId: 'x', journal: r.journal }, { resume: { ok: 1 } }))).toMatchObject({ name: 'RetryExhaustedError' });
    expect(calls).toBe(4); // the one that was left, not three more
  });

  it('a fallback that has begun stays the way: the next start goes to the fallback again, the step is not tried again', async () => {
    const r = await rigOf(make); let tries = 0; let fb = 0;
    const wf = workflow<any>().then(retry(step('t', async () => { tries++; throw new Error('down'); }), {
      attempts: 2, backoffMs: 0, fallback: step('fb', async () => { fb++; if (fb === 1) throw new Error('fallback down'); return 'saved'; }),
    }));
    expect(await caught(wf.runResumable({}, { runId: 'x', journal: r.journal }))).toMatchObject({ message: expect.stringContaining('fallback down') });
    expect({ tries, fb }).toEqual({ tries: 2, fb: 1 });
    expect(await wf.runResumable({}, { runId: 'x', journal: r.journal })).toMatchObject({ status: 'completed', output: 'saved' });
    expect({ tries, fb }).toEqual({ tries: 2, fb: 2 }); // restarted: the fallback again, never the asked step
  });

  it('a step that already has its output is not given attempts: only the unfinished ones come back', async () => {
    const r = await rigOf(make); let first = 0; let second = 0;
    const wf = workflow<any>()
      .then(retry(step('a', async () => { first++; return 'a'; }), { attempts: 3, backoffMs: 0 }))
      .then(retry(step('b', async () => { second++; throw new Error('down'); }), { attempts: 2, backoffMs: 0 }));
    await caught(wf.runResumable({}, { runId: 'x', journal: r.journal }));
    await caught(wf.runResumable({}, { runId: 'x', journal: r.journal }));
    expect({ first, second }).toEqual({ first: 1, second: 4 });
  });
});
