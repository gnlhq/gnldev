// K-7b ruling B83 at the queue: an enqueue with a caller id makes no more fingerprint computations of its payload than
// the base (2cf7b992) makes — counted with the same counter as the durable cells (durable/test/k7b13/hash-count.ts: every
// SHA-256 computation whose input carries THIS enqueue's marker).
// The base's counts (MEASURED, `.impl/t-k7b13-probe-base.log` in impl-018/t-k7b): enqueue 0 / 0 / 0, enqueueMany of 5
// jobs 0 / 0 / 0 — the base never fingerprints a payload. The comparison B11 asks for needs one per job, and B52 allowed
// exactly one, so the bound is one per job (question 37). Tip a3c1741d: 1 / 1 / 1 and 5 / 5 / 5.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { InMemoryStorage } from '@gnldev/durable';
import { enqueue, enqueueMany } from '../src/index.js';
import { captureWarnings } from '../../durable/test/k7b2/warnings.js';
import { installHashCounter, hashesOf } from '../../durable/test/k7b13/hash-count.js';

let off: () => void;
beforeAll(() => { off = installHashCounter(); });
afterAll(() => off());
let w: ReturnType<typeof captureWarnings>;
beforeEach(() => { w = captureWarnings(); });
afterEach(() => { w.restore(); });
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const BASE = { enqueue: { fresh: 0, same: 0, other: 0 }, enqueueMany: { fresh: 0, same: 0, other: 0 } };
const bound = (n: number, jobs: number) => Math.max(n, jobs);

describe('K-7b B83: no more fingerprints per enqueue than the base', () => {
  it('enqueue: a fresh caller id, the same payload again, another payload', async () => {
    const s = new InMemoryStorage(); const id = `k7b7-q-${unique()}`;
    const A = `K7B7-QMARK-A-${unique()}`; const B = `K7B7-QMARK-B-${unique()}`;
    const got = {
      fresh: await hashesOf(A, () => enqueue(s.work!, 'pay', { mark: A }, { id })),
      same: await hashesOf(A, () => enqueue(s.work!, 'pay', { mark: A }, { id })),
      other: await hashesOf(B, () => enqueue(s.work!, 'pay', { mark: B }, { id })),
    };
    process.stdout.write(`K7B7-COUNT ${JSON.stringify({ path: 'enqueue', got })}\n`);
    for (const k of ['fresh', 'same', 'other'] as const) expect(got[k].n, `B83: enqueue ${k} (base ${BASE.enqueue[k]}; bound 1); by ${JSON.stringify(got[k].by)}`).toBeLessThanOrEqual(bound(BASE.enqueue[k], 1));
  });

  it('enqueueMany of 5 jobs with caller ids: fresh, the same payloads, other payloads', async () => {
    const s = new InMemoryStorage(); const tag = unique();
    const A = `K7B7-QMARK-MA-${tag}`; const B = `K7B7-QMARK-MB-${tag}`;
    const jobs = (m: string) => Array.from({ length: 5 }, (_, i) => ({ type: 'pay', payload: { i, mark: m }, options: { id: `k7b7-qm-${tag}-${i}` } }));
    const got = { fresh: await hashesOf(A, () => enqueueMany(s.work!, jobs(A))), same: await hashesOf(A, () => enqueueMany(s.work!, jobs(A))), other: await hashesOf(B, () => enqueueMany(s.work!, jobs(B))) };
    process.stdout.write(`K7B7-COUNT ${JSON.stringify({ path: 'enqueueMany', got })}\n`);
    for (const k of ['fresh', 'same', 'other'] as const) expect(got[k].n, `B83: enqueueMany ${k} (base ${BASE.enqueueMany[k]}; bound 5); by ${JSON.stringify(got[k].by)}`).toBeLessThanOrEqual(bound(BASE.enqueueMany[k], 5));
  });
});
