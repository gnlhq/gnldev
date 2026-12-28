// @vitest-environment jsdom
// The Workflows page: the history names each run's state, a run on the canvas paints as done only the steps that finished,
// and the run's own state is written beside it with the reason. A canceled run was a green "ok" with every step done.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '../src/i18n';
import { Workflows } from '../src/views/Workflows';
import { STORED_STATES } from '../../durable/test/stored-states';

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

const STEPS = ['prepare', 'approval', 'act'];
const sse = (events: Array<[string, unknown]>) => events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');

/** The page over one workflow, its `history`, what each run reads (`states`), and what the run just started answers. */
async function page(o: { history?: unknown[]; states?: Record<string, object>; stream?: Array<[string, unknown]>; stepwise?: object } = {}) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const u = String(url);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.endsWith('/run-stream')) return new Response(sse(o.stream ?? []), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    if (u.endsWith('/workflows/refund/run')) return json(o.stepwise);
    if (u.endsWith('/capabilities')) return json({ workflows: true, workflowExec: true });
    if (u.endsWith('/workflows')) return json([{ name: 'refund', steps: STEPS.map((id) => ({ id, kind: 'step' })) }]);
    if (u.endsWith('/workflows/refund/runs')) return json(o.history ?? []);
    const one = /\/workflows\/run\/([^/?]+)$/.exec(u);
    if (one) return json({ runId: one[1], steps: [], suspended: false, ...o.states?.[one[1]!] });
    return json([]);
  }));
  const { container } = render(<MemoryRouter><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Workflows /></QueryClientProvider></MemoryRouter>);
  await waitFor(() => expect(container.querySelectorAll('.react-flow__node')).toHaveLength(STEPS.length));
  /** Each step as the graph paints it: the theme colour of its frame, by what the page calls that colour. */
  const NAMED: Record<string, string> = { success: 'done', warning: 'waits', destructive: 'failed', info: 'running' };
  const painted = () => Object.fromEntries(STEPS.map((id) => {
    const node = container.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)!;
    const style = node.getAttribute('style') ?? '';
    const colour = /border:[^;]*var\(--([\w-]+)\)/.exec(style)?.[1];
    return [id, NAMED[colour!] ?? (/background:[^;]*--muted/.test(style) ? 'canceled' : 'not run')];
  }));
  const open = async (runId: string) => {
    fireEvent.click(await screen.findByText(/^History \(/));
    fireEvent.click(await screen.findByText(runId));
  };
  return { container, painted, open, run: () => fireEvent.click(screen.getByRole('button', { name: 'Run' })) };
}
const started = { runId: 'r1' };
const did = (stepId: string) => ['step', { stepId, output: 1, ts: 1 }] as [string, unknown];
const green = (el: Element) => /success/.test(el.className);

describe('the history', () => {
  it('names each run by its state, for every state the store holds and one it does not; only a completed one is green', async () => {
    const states = [...STORED_STATES.workflow, 'hibernating'];
    await page({ history: states.map((status) => ({ runId: `run-${status}`, startedAt: 1, steps: 1, status, suspended: status === 'suspended' })) });
    fireEvent.click(await screen.findByText(/^History \(/));
    const shown = Object.fromEntries(states.map((s) => { const b = screen.getByText(`run-${s}`).previousElementSibling!; return [s, { word: b.textContent, green: green(b) }]; }));
    expect(shown).toEqual({
      suspended: { word: 'Suspended', green: false }, paused: { word: 'Paused', green: false }, completed: { word: 'Completed', green: true },
      failed: { word: 'Failed', green: false }, canceled: { word: 'Cancelled', green: false }, forked: { word: 'Forked', green: false },
      hibernating: { word: 'hibernating', green: false },
    });
  });
});

describe('a run started here', () => {
  it('canceled after its first step: that step alone is done, the next is canceled, the last did not run; the reason is told', async () => {
    const p = await page({ stream: [['start', started], did('prepare'), ['canceled', { ...started, canceled: true, suspended: false, stepId: 'approval', reason: 'wrong customer', steps: [] }]] });
    p.run();
    const badge = await screen.findByText('Cancelled');
    expect(green(badge)).toBe(false);
    expect(screen.getByText('wrong customer')).toBeTruthy();
    expect(p.painted()).toEqual({ prepare: 'done', approval: 'canceled', act: 'not run' });
    expect(screen.queryByText('Completed')).toBeNull();
  });

  it('paused: the steps before it are done and it says Paused', async () => {
    const p = await page({ stream: [['start', started], did('prepare'), ['paused', { ...started, paused: true, suspended: false, stepId: 'approval', steps: [] }]] });
    p.run();
    expect(green(await screen.findByText('Paused'))).toBe(false);
    expect(p.painted()).toEqual({ prepare: 'done', approval: 'waits', act: 'not run' });
    expect(screen.queryByText('Completed')).toBeNull();
  });

  it('refused because it was canceled before: it is a canceled run, not a failed one to try again', async () => {
    const p = await page({ stream: [['start', started], did('prepare'), ['error', { error: 'run r1 was canceled', code: 'run_canceled' }]] });
    p.run();
    await screen.findByText('Cancelled');
    expect(p.painted()).toEqual({ prepare: 'done', approval: 'canceled', act: 'not run' });
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull();
  });

  it('failed: the step that ran is failed; completed: every step is done', async () => {
    const failed = await page({ stream: [['start', started], did('prepare'), ['error', { error: 'boom' }]] });
    failed.run();
    await screen.findByText('boom');
    expect(failed.painted()).toEqual({ prepare: 'done', approval: 'failed', act: 'not run' });
    expect(screen.queryByText('Completed')).toBeNull();
    cleanup();
    const done = await page({ stream: [['start', started], ...STEPS.map(did), ['done', { ...started, output: 1, steps: [] }]] });
    done.run();
    expect(green(await screen.findByText('Completed'))).toBe(true);
    expect(done.painted()).toEqual({ prepare: 'done', approval: 'done', act: 'done' });
  });
});

describe('a run opened from the history', () => {
  const FINISHED = [{ stepId: 'prepare', output: 1 }];
  const READS: Array<[string, object, string, string]> = [
    ['canceled', { stepId: 'approval', reason: 'wrong customer' }, 'Cancelled', 'canceled'],
    ['failed', { stepId: 'approval', error: 'boom' }, 'Failed', 'failed'],
    ['paused', { stepId: 'approval' }, 'Paused', 'waits'],
    ['suspended', { stepId: 'approval', suspended: true, suspend: { stepId: 'approval' } }, 'Suspended', 'waits'],
    ['running', { stepId: 'approval' }, 'Running', 'running'],
    ['forked', {}, 'Forked', 'not run'],
  ];
  const history = [{ runId: 'past', startedAt: 1, steps: 1, status: 'canceled', suspended: false }];

  it.each(READS)('%s: its state is written, its finished step is done, and no other', async (status, more, word, next) => {
    const p = await page({ history, states: { past: { status, steps: FINISHED, ...more } } });
    await p.open('past');
    expect(green(await screen.findByText(word))).toBe(false);
    expect(p.painted()).toEqual({ prepare: 'done', approval: next, act: 'not run' });
    const why = (more as { reason?: string; error?: string }).reason ?? (more as { error?: string }).error;
    if (why) expect(screen.getByText(why)).toBeTruthy();
    expect(screen.queryByText('Completed')).toBeNull();
  });

  it('completed: green, and every step it recorded is done', async () => {
    const p = await page({ history, states: { past: { status: 'completed', steps: STEPS.map((stepId) => ({ stepId, output: 1 })) } } });
    await p.open('past');
    expect(green(await screen.findByText('Completed'))).toBe(true);
    expect(p.painted()).toEqual({ prepare: 'done', approval: 'done', act: 'done' });
  });

  it('from an older server, which tells no state: none is made up', async () => {
    const p = await page({ history, states: { past: { steps: FINISHED } } });
    await p.open('past');
    await waitFor(() => expect(p.painted().prepare).toBe('done'));
    for (const word of ['Completed', 'Failed', 'Cancelled', 'Running']) expect(screen.queryByText(word)).toBeNull();
  });

  // The paused run's banner stayed over the run opened after it: a canceled one read "paused → approval", beside a Continue
  // button that went on with the other run.
  it('while a run started step by step is paused: the page tells the state of the run it shows', async () => {
    const p = await page({
      history, states: { past: { status: 'canceled', steps: FINISHED, stepId: 'approval', reason: 'wrong customer' } },
      stepwise: { ok: true, runId: 'r1', paused: true, suspended: false, stepId: 'approval', steps: [{ id: 'prepare', kind: 'step', output: 1 }] },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: /step.by.step/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start step-by-step' }));
    await screen.findByText('paused → approval');
    await p.open('past');
    await screen.findByText('wrong customer');
    expect(screen.queryByText('Cancelled')).toBeTruthy();
    expect(screen.queryByText('paused → approval')).toBeNull();
  });
});

describe('the graph', () => {
  it('stands in a column that takes the page\'s height, so it is not drawn 0 high', async () => {
    const { container } = await page();
    // jsdom lays nothing out, so the class is what can be read: without a height of its own the column was as high as its
    // toolbar, and the graph, which takes what is left, had nothing.
    const column = container.querySelector('.react-flow')!.parentElement!.parentElement!.parentElement!;
    expect(within(column as HTMLElement).getByText('refund')).toBeTruthy();
    expect(column.className.split(' ')).toEqual(expect.arrayContaining(['flex', 'flex-col', 'h-full']));
  });
});
