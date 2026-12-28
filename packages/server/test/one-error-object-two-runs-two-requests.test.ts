// One error object thrown by two runs behind two requests: each request is answered its own run's class (`hearRunFailures`), and the object
// carries nothing of the first run when it is thrown again outside any run.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { workflow, step } from '@gnldev/workflow';
import { createGnl, hearRunFailures, endAnswerOf, InMemoryJournal } from '@gnldev/durable';
import { createRestApi } from '../src/index.js';
import { latch, signal } from '../../durable/test/karar-a/rig.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); vi.spyOn(console, 'log').mockImplementation(() => undefined); });

describe('one error object, two runs', () => {
  it('the same object thrown in a call is that run\'s failure; outside any call it says nothing; a thrown string is a failure too', async () => {
    const E = new Error('gateway down');
    const gnl = createGnl({ journal: new InMemoryJournal(), workflows: { flow: workflow().then(step('s', async () => { throw E; })), text: workflow().then(step('s', async () => { throw 'plain text'; })) } } as never) as any;
    let inside: unknown; let own: boolean | undefined;
    await hearRunFailures(async (failed) => { try { await gnl.runWorkflow('flow', {}, { runId: 'r1' }); } catch (e) { inside = endAnswerOf(e); own = e === E && failed(e); } });
    expect(inside).toMatchObject({ status: 500, code: 'run_failed' });
    expect(own).toBe(true);
    expect(endAnswerOf(E), 'the same object, outside any call').toBeUndefined();
    expect(Reflect.ownKeys(E).filter((k) => typeof k === 'symbol')).toEqual([]);
    let text: unknown;
    await hearRunFailures(async () => { try { await gnl.runWorkflow('text', {}, { runId: 'r2' }); } catch (e) { text = endAnswerOf(e); } });
    expect(text).toMatchObject({ status: 500, code: 'run_failed' });
  });

  it('REST: two requests at once whose two runs throw one object are each answered 500 run_failed for their own run', async () => {
    const E = new Error('gateway down'); const g = latch(); const both = signal(); let inside = 0;
    const mk = () => workflow().then(step('s', async () => { if (++inside === 2) both.fire(); await g.opened; throw E; }));
    const api: any = createRestApi({ journal: new InMemoryJournal(), workflows: { one: mk(), two: mk() } } as never, { allowOpenAccess: true, protectionsBanner: false } as never);
    const post = (name: string, runId: string) => api(new Request(`http://localhost/workflows/${name}/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: {}, runId }) }))
      .then(async (r: Response) => ({ status: r.status, body: await r.json() }));
    const a = post('one', 'r1'); const b = post('two', 'r2');
    await both.fired; g.open();
    const [x, y] = await Promise.all([a, b]);
    for (const got of [x, y]) expect(got).toMatchObject({ status: 500, body: { error: 'gateway down', code: 'run_failed' } });
  });
});
