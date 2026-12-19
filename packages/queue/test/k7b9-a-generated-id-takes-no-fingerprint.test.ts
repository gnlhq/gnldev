// K-7b ruling B60: an enqueue whose job id the queue generates itself computes NO fingerprint of the payload (it can
// never be repeated, so the fingerprint would never be read). Counted, not timed: `contentFingerprint` (what the queue
// imports from @gnldev/durable) is wrapped, and a call counts when its argument carries this enqueue's marker.
// Sibling: a caller-chosen id still takes exactly one (B52). Tip c4d57cb4: one for every enqueue (verifier finding 6).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const counted = { marker: '', calls: 0 };
const carries = (v: unknown): boolean => {
  if (!counted.marker) return false;
  try { return JSON.stringify(v)?.includes(counted.marker) === true; } catch { return false; }
};
vi.mock('@gnldev/durable', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  const f = orig.contentFingerprint as ((...a: unknown[]) => unknown) | undefined;
  return typeof f === 'function' ? { ...orig, contentFingerprint: (...a: unknown[]) => { if (carries(a[0])) counted.calls++; return f(...a); } } : orig;
});

const { InMemoryStorage } = await import('@gnldev/durable');
const { enqueue, enqueueMany } = await import('../src/index.js');
const { captureWarnings } = await import('../../durable/test/k7b2/warnings.js');

let w: ReturnType<typeof captureWarnings>;
beforeEach(() => { w = captureWarnings(); });
afterEach(() => { w.restore(); counted.marker = ''; });
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
async function fingerprintsOf(marker: string, fn: () => Promise<unknown>): Promise<number> {
  counted.marker = marker; counted.calls = 0;
  await fn();
  const n = counted.calls; counted.marker = '';
  return n;
}

describe('K-7b B60: a queue-generated id takes no fingerprint', () => {
  it('enqueue with no id (an owned job: the queue makes the id) — 0 fingerprints; enqueueMany of such jobs — 0', async () => {
    const s = new InMemoryStorage();
    const A = `K7B9-GEN-A-${unique()}`; const B = `K7B9-GEN-B-${unique()}`;
    const got = {
      one: await fingerprintsOf(A, () => enqueue(s.work!, 'pay', { mark: A }, { resourceId: 'u-ayse' })),
      many: await fingerprintsOf(B, () => enqueueMany(s.work!, Array.from({ length: 5 }, (_, i) => ({ type: 'pay', payload: { i, mark: B }, options: { resourceId: 'u-ayse' } })))),
    };
    expect(got, 'B60: an id the queue generated is never repeated — no fingerprint is computed for it').toEqual({ one: 0, many: 0 });
  });

  it('SIBLING (B52): a caller-chosen id still takes exactly one fingerprint', async () => {
    const s = new InMemoryStorage(); const A = `K7B9-CALLER-${unique()}`;
    expect(await fingerprintsOf(A, () => enqueue(s.work!, 'pay', { mark: A }, { id: `k7b9-q-${unique()}` }))).toBe(1);
  });
});
