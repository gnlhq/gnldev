// @vitest-environment jsdom
// The pages that count work or say how it went: every job and every run is in exactly one card, under the name of its
// state (the states are the store's schema's); a success rate names what it leaves out; a job whose outcome is not known
// cannot be started again from here; a paused trigger is not late; and what did not finish is said not to have finished.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, waitFor, cleanup, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '../src/i18n';
import { ErrorBoundary } from '../src/App';
import { Jobs } from '../src/views/Jobs';
import { Scheduler, statusTone } from '../src/views/Scheduler';
import { Observability } from '../src/views/Observability';
import { Inspector } from '../src/views/Inspector';
import { Evals } from '../src/views/Evals';
import { Agents } from '../src/views/Agents';
import en from '../src/i18n/locales/en/observability.json';
import { STORED_STATES } from '../../durable/test/stored-states';

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });

/** Answers each path with its body (the longest match), or with `{ status, body }` when it holds a status of its own. */
function serve(routes: Record<string, unknown>) {
  const keys = Object.keys(routes).sort((a, b) => b.length - a.length);
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const key = keys.find((k) => String(url).includes(k));
    const hit = key ? routes[key] : [];
    const refused = hit instanceof Refusal ? hit : undefined;
    // Through JSON, as on the wire: a hole in a list or a NaN arrives as null.
    const body = JSON.parse(JSON.stringify(refused ? refused.body : hit));
    return { ok: !refused, status: refused?.status ?? 200, statusText: '', headers: { get: () => 'application/json' }, json: async () => body, clone() { return this; } };
  }));
}
class Refusal { constructor(readonly status: number, readonly body: unknown) {} }
const wrap = (node: React.ReactNode) => render(<MemoryRouter><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><ErrorBoundary>{node}</ErrorBoundary></QueryClientProvider></MemoryRouter>);

/** The cards of the page: an element holding a label, then its value (and a line of hint). */
const cards = (container: HTMLElement) => new Map([...container.querySelectorAll<HTMLElement>('div.rounded-lg.bg-card, div.rounded-md.bg-card')]
  .filter((c) => c.children.length >= 2 && [...c.children].every((x) => x.children.length === 0))
  .map((c) => [c.children[0]!.textContent!, { value: c.children[1]!.textContent!, hint: c.children[2]?.textContent }]));
const rowOf = (text: string) => screen.getByText(text).closest('tr')!;
/** The badge that holds `text`. */
const badge = (row: HTMLElement, text: string) => within(row).getByText(text);

describe('Jobs', () => {
  /** `n` jobs in the nth state of the schema: no two counts are the same, so a job in the wrong card shows. */
  const jobs = STORED_STATES.job.flatMap((status, i) => Array.from({ length: 2 ** i }, (_, n) => ({ id: `${status}-${n}`, type: 'send', status, attempts: 1 })));
  const count = (...states: string[]) => String(jobs.filter((j) => states.includes(j.status)).length);

  it('seven cards, and every job is in exactly one of them', async () => {
    serve({ '/capabilities': { queue: true }, '/jobs': jobs });
    const { container } = wrap(<Jobs />);
    await screen.findByText('failed-0');
    const got = Object.fromEntries([...cards(container)].map(([label, c]) => [label, c.value]));
    expect(got).toEqual({
      Queued: count('waiting', 'pending'), Running: count('running'), Completed: count('done'), 'Dead-letter': count('failed'),
      'In doubt': count('in-doubt'), Cancelled: count('cancelled'), Moved: count('moved'),
    });
    expect(Object.values(got).reduce((a, v) => a + Number(v), 0)).toBe(jobs.length);
  });

  it('a state only a newer server knows has a card of its own, under its own word', async () => {
    serve({ '/capabilities': { queue: true }, '/jobs': [{ id: 'j1', type: 'send', status: 'hibernating', attempts: 0 }, { id: 'j2', type: 'send', status: 'done', attempts: 1 }] });
    const { container } = wrap(<Jobs />);
    await screen.findByText('j1');
    expect(cards(container).get('hibernating')?.value).toBe('1');
    expect(cards(container).get('Completed')?.value).toBe('1');
    expect(cards(container).size).toBe(8);
  });

  it('Retry is offered for a failed job alone: one in doubt may have done its work, and its row says so', async () => {
    serve({ '/capabilities': { queue: true, queueManage: true }, '/jobs': STORED_STATES.job.map((status) => ({ id: status, type: 'send', status, attempts: 1 })) });
    wrap(<Jobs />);
    await screen.findByRole('button', { name: /retry/i });
    const offered = STORED_STATES.job.filter((s) => within(document.querySelector('table')!).getAllByText(s).some((el) => within(el.closest('tr')!).queryByRole('button', { name: /retry/i })));
    expect(offered).toEqual(['failed']);
    const row = rowOf('in-doubt');
    expect(within(row).getByText('In doubt').className).not.toMatch(/success|warning/);
    expect(within(row).getByText('not known whether it ran')).toBeTruthy();
    expect(screen.getAllByText('not known whether it ran')).toHaveLength(1);
  });
});

describe('Scheduler', () => {
  const PAST = Date.UTC(2020, 0, 1);
  const trigger = (id: string, status: string, nextRunAt = PAST) => ({ id, name: `wf-${id}`, kind: 'every', value: 60_000, nextRunAt, attempts: 0, maxAttempts: 5, fireCount: 0, status, misfire: 'latest' });

  it('of the states a trigger can be in, only a pending one is ever late', () => {
    const late = STORED_STATES.trigger.filter((status) => statusTone({ status: status as never, nextRunAt: 1 }, 1000) !== statusTone({ status: status as never, nextRunAt: 2000 }, 1000));
    expect(late).toEqual(['pending']);
    expect(statusTone({ status: 'canceled', nextRunAt: 1 }, 1000)).toBe('muted');
  });

  it('a paused trigger whose time has passed is said not to fire, with no time and no "ago"; the pending one beside it is late', async () => {
    serve({ '/capabilities': { scheduler: true }, '/scheduler/triggers': [trigger('held', 'paused'), trigger('late', 'pending'), trigger('over', 'done'), trigger('broke', 'failed')] });
    const { container } = wrap(<Scheduler />);
    await screen.findByText('held');
    expect(rowOf('held').textContent).toContain('does not fire while paused');
    expect(rowOf('held').textContent).not.toMatch(/ago/);
    expect(badge(rowOf('held'), 'Paused')).toBeTruthy();
    expect(rowOf('late').textContent).toMatch(/ago/);
    for (const id of ['over', 'broke']) expect(rowOf(id).textContent).not.toMatch(/ago|does not fire/);
    const got = cards(container);
    expect(['Schedules', 'Active', 'Paused', 'Failures'].map((l) => got.get(l)?.value)).toEqual(['4', '1', '1', '1']);
  });
});

/** Another count for each state a run can be in. */
const RUNS = Object.fromEntries(STORED_STATES.run.map((s, i) => [s, 2 ** i]));
const TOTAL = Object.values(RUNS).reduce((a, n) => a + n, 0);
const metrics = (byStatus: Record<string, number>) => ({ '/metrics/runs': { runs: [] }, '/metrics': { total: Object.values(byStatus).reduce((a, n) => a + n, 0), byStatus, costUsd: 0, tokens: 0 }, '/capabilities': {}, '/runs': { items: [], total: 0 } });

describe('Observability', () => {
  /** The cards that count runs in one state: all but the page's four other numbers. */
  const stateCards = (container: HTMLElement) => [...cards(container)].filter(([label]) => ![en.totalRuns, en.cost, en.tokens, en.durationP95].includes(label));

  it('one card for each state of a run; they add up to the total', async () => {
    serve(metrics(RUNS));
    const { container } = wrap(<Observability />);
    await waitFor(() => expect(cards(container).get('Completed')?.value).toBe(String(RUNS.completed)));
    expect(cards(container).get(en.totalRuns)?.value).toBe(String(TOTAL));
    for (const [label, state] of [['Failed', 'failed'], ['Cancelled', 'canceled'], ['Running', 'running'], ['Suspended', 'suspended'], ['Pending', 'pending']] as const) {
      expect(cards(container).get(label)?.value, label).toBe(String(RUNS[state]));
    }
    expect(stateCards(container)).toHaveLength(STORED_STATES.run.length);
    expect(stateCards(container).reduce((a, [, c]) => a + Number(c.value), 0)).toBe(TOTAL);
  });

  it('runs in a state only a newer server knows are counted too, under its word', async () => {
    serve(metrics({ ...RUNS, hibernating: 100 }));
    const { container } = wrap(<Observability />);
    await waitFor(() => expect(cards(container).get('hibernating')?.value).toBe('100'));
    expect(stateCards(container).reduce((a, [, c]) => a + Number(c.value), 0)).toBe(TOTAL + 100);
  });

  it.each([[2, true], [0, false]])('the guard\'s questions that ended without a person\'s answer (%i) are said', async (notDecided, said) => {
    serve({ ...metrics(RUNS), '/semantic-guard': { totals: { suspend: 3, warn: 0 }, byTool: {}, recent: [], precision: { approved: 1, denied: 0, pending: 0, notDecided, rate: 0 } } });
    wrap(<Observability />);
    await screen.findByText(/Human outcomes/);
    expect(!!screen.queryByText(/2 ended without a person’s answer\./)).toBe(said);
  });
});

describe('Inspector: the success rate', () => {
  it('completed over completed and failed, with every other state named beside it', async () => {
    serve(metrics({ completed: 3, failed: 1, running: 2, canceled: 5, suspended: 0 }));
    const { container } = wrap(<Inspector />);
    await waitFor(() => expect(cards(container).get('Success rate')?.value).toBe('75.0%'));
    const hint = cards(container).get('Success rate')!.hint!;
    expect(hint).toContain('Running 2');
    expect(hint).toContain('Cancelled 5');
    expect(hint).not.toMatch(/Suspended|Completed|Failed/);
  });

  it('no run has ended: no rate, not 0% and not 100%', async () => {
    serve(metrics({ running: 2, canceled: 1 }));
    const { container } = wrap(<Inspector />);
    await waitFor(() => expect(cards(container).get('Runs')?.value).toBe('3'));
    expect(cards(container).get('Success rate')?.value).toBe('—');
  });
});

const scored = (caseId: string) => ({ caseId, output: `answer of ${caseId}`, scores: { exact: { score: 1 } } });
const unfinishedCase = { caseId: 'c2', output: '', scores: {}, error: 'eval case timed out after 1000ms' };

describe('Evals', () => {
  const suite = async (cases: unknown[]) => {
    serve({ '/capabilities': { datasets: true }, '/datasets': [{ id: 'answers', cases: cases.length }], '/datasets/answers/run': { datasetId: 'answers', cases, aggregate: { exact: 0.5 } } });
    wrap(<Evals />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run' }));
    await screen.findByText('c1');
  };

  it('a case that did not finish says so with the reason, and the suite is said not to have passed', async () => {
    await suite([scored('c1'), unfinishedCase]);
    expect(within(rowOf('c2')).getByText('did not finish')).toBeTruthy();
    expect(rowOf('c2').textContent).toContain('eval case timed out after 1000ms');
    expect(rowOf('c1').textContent).not.toContain('did not finish');
    expect(screen.getByRole('alert').textContent).toBe('1 of 2 cases did not finish. The suite has not passed; each counts as 0 in the averages.');
  });

  it('every case finished: nothing of the kind is said', async () => {
    await suite([scored('c1'), scored('c3')]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('did not finish')).toBeNull();
  });

  // `evalDataset` stopped by its `signal` leaves a hole for each case it never started; over the wire a hole is null, and the
  // whole page was lost to the error of reading it.
  it('a suite stopped before every case ran (the ones that did not run arrive as null) is shown, not a broken page', async () => {
    // What a page throws while it draws is also an error of the window; taken here and by the app's own boundary (`wrap`), so
    // that it is this test that fails, not the run.
    const taken = (e: ErrorEvent) => e.preventDefault();
    window.addEventListener('error', taken);
    try {
      await suite([scored('c1'), null]);
      expect(screen.getByRole('alert').textContent).toContain('1 of 2 cases did not run');
    } finally { window.removeEventListener('error', taken); }
  });
});

describe('Agents: a promotion the gate rejected', () => {
  const reject = async (body: Record<string, unknown>) => {
    serve({
      '/capabilities': { agentVersions: true, evalGate: true }, '/agents': [{ name: 'writer', model: 'm/1', hasTools: false }],
      '/managed-agents': { agents: [{ name: 'writer', active: 1, versions: [{ version: 1, model: 'm/1', createdAt: 1 }, { version: 2, model: 'm/2', createdAt: 2 }] }] },
      '/managed-agents/writer/promote': new Refusal(412, body),
    });
    wrap(<Agents />);
    fireEvent.click(await screen.findByRole('button', { name: /Promote/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Yes, promote/ }));
  };

  it('for cases that did not finish: they are named with the reason, beside an average that did pass', async () => {
    await reject({
      error: 'eval gate FAILED: case c5: did not finish — boom — promote rejected', aggregate: { exact: 0.8 }, minAvg: 0.7,
      unfinished: [{ caseId: 'c5', reason: 'boom' }, { caseId: 'c6', reason: 'cut off' }],
    });
    await screen.findByText('Cases that did not finish: 2');
    expect(screen.getByText('c5').closest('li')!.textContent).toBe('c5: boom');
    expect(screen.getByText('c6').closest('li')!.textContent).toBe('c6: cut off');
    expect(rowOf('exact').textContent).toBe('exact0.80≥ 0.70passed'); // the gate's own threshold, not a guess
  });

  it('for an average that is not a number: it failed, and no number is made up', async () => {
    await reject({ error: 'eval gate FAILED: exact=NaN<0.5 — promote rejected', aggregate: { exact: Number.NaN, tone: 0.9 }, minAvg: 0.5, unfinished: [] });
    await screen.findByText('exact');
    expect(rowOf('exact').textContent).toBe('exact—≥ 0.50failed');
    expect(rowOf('tone').textContent).toBe('tone0.90≥ 0.50passed');
    expect(screen.queryByText(/did not finish:/)).toBeNull();
  });
});
