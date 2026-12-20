// K-7b round 2 — the helper `k7b2/warnings.ts` itself: a warning of the kind B11/B12/B13 ask for passes for each
// place, a missing part fails on that part, and only console.warn counts as the channel (B1). Green on the base.
import { describe, it, expect } from 'vitest';
import { captureWarnings, expectWarningFor, PLACES } from './k7b2/warnings.js';

const QUEUE = [
  "@gnldev/queue: job 'job-7' was enqueued again with a different payload than the job already stored under that id.",
  'The first job was kept and runs once; the new payload was not queued.',
  'Why: a job id is the identity of one job — that is what makes a repeated enqueue idempotent.',
  "Fix: use a new job id for new content, e.g. enqueue(work, 'pay', payload, { id: 'job-7-v2' }).",
].join('\n');
const MCP = [
  "@gnldev/mcp: tool 'charge' was called again under idempotency key 'inv-7' with different arguments.",
  "The first call's result was returned; the tool did not run.",
  'Why: an idempotency key names one call, so the same key means "the same call again".',
  "Fix: send a new idempotency key for new content, e.g. _meta: { idempotencyKey: 'inv-7-b' }.",
].join('\n');

describe('K-7b round 2 helper', () => {
  it('a queue warning passes; without its example or with the payload printed it fails', () => {
    expectWarningFor(PLACES.queue, QUEUE, 'job-7', ['K7B-SECRET']);
    expect(() => expectWarningFor(PLACES.queue, QUEUE.replace(", e.g. enqueue(work, 'pay', payload, { id: 'job-7-v2' })", ''), 'job-7')).toThrow(/EXAMPLE/);
    expect(() => expectWarningFor(PLACES.queue, `${QUEUE} {"note":"K7B-SECRET"}`, 'job-7', ['K7B-SECRET'])).toThrow(/NO CONTENT/);
    expect(() => expectWarningFor(PLACES.queue, QUEUE.replace(/Why:.*\n/, ''), 'job-7')).toThrow(/WHY/);
  });

  it('an MCP warning passes; today\'s divergence line fails on WHAT', () => {
    expectWarningFor(PLACES.mcp, MCP, 'inv-7');
    expect(() => expectWarningFor(PLACES.mcp, "@gnldev/durable: divergence — 'charge' (inv-7:tool:mcp) produced different args on replay", 'inv-7')).toThrow();
  });

  it('B29: an MCP warning saying "new arguments … is ignored" fails; "… are ignored" passes', () => {
    const good = `${MCP}\nA repeat means "retry that call", so new arguments under the same idempotency key are ignored.`;
    expectWarningFor(PLACES.mcp, good, 'inv-7');
    expect(() => expectWarningFor(PLACES.mcp, good.replace('are ignored', 'is ignored'), 'inv-7')).toThrow(/B29/);
  });

  it('B1: only console.warn counts as the channel', () => {
    const w = captureWarnings();
    try { console.warn(QUEUE); console.error(MCP); } finally { w.restore(); }
    expectWarningFor(PLACES.queue, QUEUE, 'job-7', [], w.warned);
    expect(() => expectWarningFor(PLACES.mcp, MCP, 'inv-7', [], w.warned)).toThrow(/B1/);
  });
});
