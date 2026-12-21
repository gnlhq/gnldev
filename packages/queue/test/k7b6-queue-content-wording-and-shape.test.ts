// K-7b round 6 — the queue.
// B39: the payload is compared as the store keeps it (serialised): a Date and its ISO string are the same payload
//      (a producer in-process, then the same job re-sent through a JSON door).
// B40: a `console.warn` that throws never fails `enqueue` or `enqueueMany` (in-call repeat and cross-call repeat).
// B41: the content word follows what differs — "type", "payload", or both — and the once-per-process sentence
//      says what is true (bounded memory: it may be said again).
// B42 M7: the set is bounded — after more than MAX_WARNED_IDENTITIES other identities, a forgotten one warns again.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { InMemoryStorage, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { enqueue, enqueueMany, createWorker } from '../src/index.js';
import { captureWarnings, type Captured } from '../../durable/test/k7b2/warnings.js';

let w: Captured;
const ends: Array<() => unknown> = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });
const STORES: Array<[string, () => Storage]> = [
  ['in-memory', () => new InMemoryStorage()],
  ['Sqlite', () => { const s = new SqliteStorage(':memory:') as unknown as Storage; ends.push(() => (s as any).close?.()); return s; }],
];
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const ok = (p: Promise<unknown>) => p.then(() => 'ok', (e: { message?: string }) => `THROWS ${e?.message}`);

/** B41: "once per … per process" is not the whole truth with a bounded memory; the text says it may be said again. */
function expectOnceSentenceIsTrue(message: string): void {
  if (/\bonce per\b/i.test(message)) {
    expect(message, 'B41: the memory is bounded — the text says it may be said again')
      .toMatch(/\b(may|might|can|could)\b[^.]{0,80}\bagain\b|\bagain\b[^.]{0,60}\b(after|once)\b[^.]{0,40}\b(many|other|others|more)\b/i);
  }
}
/** The phrase that says what differs: "DIFFERENT payload", "the type differs", "different type and payload"… */
const differsAbout = (m: string, word: string) => new RegExp(`\\bdiffer\\w*\\b[^.]{0,25}\\b${word}\\b|\\b${word}\\b[^.]{0,25}\\bdiffer`, 'i').test(m);

describe.each(STORES)('K-7b round 6: queue — %s', (_s, make) => {
  it('B39: a Date payload, then the same job with its ISO string (a JSON door) — the same payload, no warning', async () => {
    const s = make(); const id = `k7b6-qd-${unique()}`;
    const at = new Date('2026-11-15T10:00:00.000Z');
    await enqueue(s.work!, 'pay', { at }, { id });
    await enqueue(s.work!, 'pay', JSON.parse(JSON.stringify({ at })), { id });
    expect(w.k7b(), 'B39: compared as the store keeps it').toEqual([]);
  });

  it('B40: a throwing console.warn never fails enqueue or enqueueMany (in-call and cross-call repeats); the first job still wins', async () => {
    const s = make(); const id = `k7b6-qt-${unique()}`; const id2 = `k7b6-qt2-${unique()}`; const id3 = `k7b6-qt3-${unique()}`;
    await enqueue(s.work!, 'pay', { v: 1 }, { id });
    await enqueue(s.work!, 'pay', { v: 1 }, { id: id3 });
    const orig = console.warn; console.warn = () => { throw new Error('logger down'); };
    let r: string[];
    try {
      r = [
        await ok(enqueue(s.work!, 'pay', { v: 2 }, { id })),
        await ok(enqueueMany(s.work!, [{ type: 'pay', payload: { v: 1 }, options: { id: id2 } }, { type: 'pay', payload: { v: 2 }, options: { id: id2 } }])),
        await ok(enqueueMany(s.work!, [{ type: 'pay', payload: { v: 9 }, options: { id: id3 } }])),
      ];
    } finally { console.warn = orig; }
    expect(r, 'B40: the warning is best effort').toEqual(['ok', 'ok', 'ok']);
    const seen: unknown[] = [];
    const wk = createWorker(s, { pay: async (p: unknown) => { seen.push(p); } } as never, { retryDelayMs: 0 } as never);
    ends.push(() => (wk as any).close?.());
    for (let i = 0; i < 4; i++) await wk.runOnce();
    expect(seen.sort((a: any, b: any) => a.v - b.v), 'UNCHANGED: the first job of each id').toEqual([{ v: 1 }, { v: 1 }, { v: 1 }]);
  });

  it('B41: only the TYPE differs — the text says the type differs, not the payload; and the once sentence is true', async () => {
    const s = make(); const id = `k7b6-qty-${unique()}`;
    await enqueue(s.work!, 'pay', { v: 1 }, { id });
    await enqueue(s.work!, 'refund', { v: 1 }, { id });
    const said = w.about(id);
    expect(said.length).toBe(1);
    expect(differsAbout(said[0]!, 'type'), `B41: names the type (${said[0]})`).toBe(true);
    expect(differsAbout(said[0]!, 'payload'), 'B41: the payload is the same — it must not be said to differ').toBe(false);
    expectOnceSentenceIsTrue(said[0]!);
  });

  it('B41: only the PAYLOAD differs — the text says the payload differs, not the type', async () => {
    const s = make(); const id = `k7b6-qpl-${unique()}`;
    await enqueue(s.work!, 'pay', { v: 1 }, { id });
    await enqueue(s.work!, 'pay', { v: 2 }, { id });
    const said = w.about(id);
    expect(said.length).toBe(1);
    expect(differsAbout(said[0]!, 'payload')).toBe(true);
    expect(differsAbout(said[0]!, 'type'), 'B41: the type is the same').toBe(false);
  });

  it('B41: BOTH differ — the text names the type and the payload', async () => {
    const s = make(); const id = `k7b6-qbo-${unique()}`;
    await enqueue(s.work!, 'pay', { v: 1 }, { id });
    await enqueue(s.work!, 'refund', { v: 2 }, { id });
    const said = w.about(id);
    expect(said.length).toBe(1);
    expect(/\btype\b/i.test(said[0]!) && /\bpayload\b/i.test(said[0]!), `B41: both words (${said[0]})`).toBe(true);
    expect(differsAbout(said[0]!, 'type') || differsAbout(said[0]!, 'payload')).toBe(true);
  });
});

describe('K-7b B42 M7: the set of warned identities is bounded; a forgotten identity warns again', () => {
  it('after more than MAX_WARNED_IDENTITIES other identities, the first one, repeated again, warns once more', async () => {
    const mod: any = await import('@gnldev/durable').catch(() => ({}));
    const MAX: number = typeof mod.MAX_WARNED_IDENTITIES === 'number' ? mod.MAX_WARNED_IDENTITIES
      : typeof (await import('../../durable/src/run-input-warning.js').catch(() => ({} as any))).MAX_WARNED_IDENTITIES === 'number'
        ? (await import('../../durable/src/run-input-warning.js')).MAX_WARNED_IDENTITIES : 1000;
    // B61 (N20): the loop is bounded — a bound that is not a small number fails here at once instead of looping
    // for ever (an unbounded set, or a constant raised past any memory, is the defect this cell exists to catch).
    expect(Number.isSafeInteger(MAX) && MAX > 0 && MAX <= 10_000, `B17/B61: MAX_WARNED_IDENTITIES is a documented, bounded constant (got ${MAX})`).toBe(true);
    const s = new InMemoryStorage(); const first = `k7b6-m7-first-${unique()}`;
    await enqueue(s.work!, 'pay', { v: 1 }, { id: first });
    await enqueue(s.work!, 'pay', { v: 2 }, { id: first });
    expect(w.about(first).length).toBe(1);
    for (let i = 0; i < MAX + 50; i++) { const id = `k7b6-m7-${i}`; await enqueue(s.work!, 'pay', { v: 1 }, { id }); await enqueue(s.work!, 'pay', { v: 2 }, { id }); }
    await enqueue(s.work!, 'pay', { v: 3 }, { id: first });
    expect(w.about(first).length, `B17: the oldest are forgotten when ${MAX} is reached — the first identity is told once more`).toBe(2);
  }, 60_000);
});
