// @vitest-environment jsdom
// Ruling Y8(c) (K-1 round 6; X7's door, studio-ui side): an inbox row that is an OUTCOME question ("did this call's
// effect happen?", the Studio API row carries `outcome: { key }`, see packages/studio/test/an-outcome-question-is-not-
// an-approval-studio.test.ts) is not an approval: no approval answers it, so the view must not offer Approve / Deny
// for it. Today `Approvals.tsx` ignores `outcome` (and `needs`): every row gets the same Approve / Deny pair, and
// pressing Approve posts a resume that runs nothing.
//
// Component test in this package's own style (approvals-owner-badge.test.tsx: jsdom, testing-library, stubbed fetch).
// Pinned: an outcome row is still LISTED (the tool name is shown) but has no Approve button. Control (GREEN): an
// ordinary row without `outcome` keeps its Approve. The Deny button is not pinned (the ruling names Approve).
//
// PROPOSED SURFACE: the row's field `outcome?: { key: string }` (the interrupt's own field, as the Studio API row
// copies it); the UI's wording for an outcome row is not pinned.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import '../src/i18n';
import { Approvals } from '../src/views/Approvals';
import en from '../src/i18n/locales/en/approvals.json';

afterEach(() => { cleanup(); localStorage.clear(); });

vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });

function stubFetch(routes: Record<string, unknown>) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const u = String(url);
    const key = Object.keys(routes).find((k) => u.endsWith(k));
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => (key ? routes[key] : []) };
  }));
}
function show(items: unknown[]) {
  stubFetch({ '/approvals': { items }, '/capabilities': { approvals: true } });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<MemoryRouter><QueryClientProvider client={qc}>{<Approvals />}</QueryClientProvider></MemoryRouter>);
}
const approveButtons = () => screen.queryAllByRole('button', { name: new RegExp(en.approve) });

describe('Approvals: an outcome question row is not offered as an approval', () => {
  it('an outcome row is listed but has no Approve button', async () => {
    show([{ runId: 'r-out', toolCallId: 'call-1/call-2', toolName: 'pay', outcome: { key: 'r-out:tool:call-2' }, reason: 'did pay\'s effect happen?' }]);
    await waitFor(() => expect(screen.getByText('pay')).toBeTruthy());
    expect(approveButtons().length, 'an Approve for a question no approval answers').toBe(0);
  });

  it('CONTROL (green): an ordinary approval row keeps its Approve', async () => {
    show([{ runId: 'r-ok', toolCallId: 'call-3', toolName: 'chargeCard' }]);
    await waitFor(() => expect(screen.getByText('chargeCard')).toBeTruthy());
    expect(approveButtons().length).toBe(1);
  });

  it('a mixed inbox: only the ordinary row has an Approve', async () => {
    show([
      { runId: 'r-out', toolCallId: 'call-1/call-2', toolName: 'pay', outcome: { key: 'r-out:tool:call-2' } },
      { runId: 'r-ok', toolCallId: 'call-3', toolName: 'chargeCard' },
    ]);
    await waitFor(() => expect(screen.getByText('chargeCard')).toBeTruthy());
    expect(approveButtons().length, 'one Approve, for chargeCard only').toBe(1);
  });
});
