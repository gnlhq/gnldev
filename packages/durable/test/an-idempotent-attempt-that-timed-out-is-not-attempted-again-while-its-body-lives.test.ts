// Ruling X2 (K-1, round 6, from the fourth verification D2): the attempts of one call never overlap. A failure that
// leaves the body possibly still running - a tool timeout (`timeouts.toolMs` / the tool's `timeoutMs`) - ends the
// in-step attempts: the failure is handed to the model with the attempt count and the fact that it timed out. The
// in-step retry applies to a body that has SETTLED by throwing (sibling cell, GREEN).
//
// Today (RED): the timeout counts as a failed attempt and the engine starts body 2 while body 1 is still alive, then
// body 3: three live bodies carrying the same idempotency key (measured by the verifier: bodies started at about 0,
// 100 and 200 ms).
//
// In-process on InMemoryJournal: the claim is about one step's bodies overlapping, not about a process boundary.
// No sleeps as synchronisation: the body parks on a latch the test releases; the body writes "start n" / "end n" rows
// into an ordered log, and the assertions read that log (no "start" of body n+1 before the "end" of body n). The only
// timer is the tool timeout under test.
//
// PROPOSED SURFACE: none.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { stepCountIs } from 'ai';
import { InMemoryJournal, runDurable, pendingWork } from '../src/index.js';
import { createMockModel, countToolResults, finalTextResult } from './mock.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

const usage = { inputTokens: 1, outputTokens: 1 };
const call = { content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'slow', input: '{}' }], finishReason: 'tool-calls', usage, warnings: [] };
const resultsOf = (prompt: any[]) => (prompt ?? []).filter((m: any) => m.role === 'tool').flatMap((m: any) => m.content).filter((p: any) => p.type === 'tool-result').map((p: any) => JSON.stringify(p.output));

/** A body that parks on a latch (and ignores the abort signal: it keeps running after its attempt timed out). */
function parkedBody() {
  const log: string[] = [];
  const bodies: Array<Promise<unknown>> = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let n = 0;
  const execute = () => {
    const me = ++n;
    log.push(`start ${me}`);
    const p = gate.then(() => { log.push(`end ${me}`); return { late: 'ok', n: me }; });
    bodies.push(p);
    return p;
  };
  return { execute, log, release, settled: () => Promise.all(bodies), started: () => n };
}

/** Where an overlap shows: the first body that started while an earlier one had not ended. */
function overlaps(log: string[]): string[] {
  const live = new Set<number>(); const bad: string[] = [];
  for (const row of log) {
    const [what, num] = row.split(' ') as [string, string]; const k = Number(num);
    if (what === 'start') { if (live.size > 0) bad.push(`body ${k} started while body ${[...live].join(',')} had not ended`); live.add(k); } else live.delete(k);
  }
  return bad;
}

const T = { timeout: 60_000 };

describe('X2 · attempts of one call never overlap: a timed-out attempt whose body is alive ends the in-step attempts', () => {
  for (const where of ['timeouts.toolMs', 'tool.timeoutMs'] as const) {
    it(`${where}: no second body starts while the first is alive; the model gets the timeout failure with the attempt count`, T, async () => {
      const body = parkedBody();
      const tool = { description: 'slow', idempotent: true, execute: body.execute, ...(where === 'tool.timeoutMs' ? { timeoutMs: 50 } : {}) };
      const journal = new InMemoryJournal();
      const seen: string[][] = [];
      const model = createMockModel(async ({ prompt }: any) => { seen.push(resultsOf(prompt)); return countToolResults(prompt) === 0 ? call : finalTextResult('done'); });
      try {
        const r: any = await runDurable({ runId: `x2-${where}`, journal, prompt: 'x', stopWhen: stepCountIs(5), tools: { slow: tool }, model, ...(where === 'timeouts.toolMs' ? { timeouts: { toolMs: 50 } } : {}) } as any);
        // The run ended; body 1 is STILL parked (the latch is not released): nothing may have started beside it.
        expect(overlaps(body.log), `attempts overlapped while the first body was still alive (log: ${body.log.join(' | ')})`).toEqual([]);
        expect(body.started(), `exactly one body started: the attempt that timed out is not attempted again while it lives (log: ${body.log.join(' | ')})`).toBe(1);
        expect(r.text, 'the run goes on with the failure').toBe('done');
        const out = seen.at(-1)!.join(' ');
        expect(out, `the model is told it timed out: ${out}`).toMatch(/timed out|timeout/i);
        expect(out, `and with the attempt count (loose; the number of bodies that were started, ${body.started()}): ${out}`).toMatch(new RegExp(`attempt[^]{0,60}\\b${body.started()}\\b|\\b${body.started()}\\b[^]{0,30}attempt`, 'i'));
        const p = await pendingWork(journal);
        expect({ inDoubt: p.inDoubt.length, awaitingApproval: p.awaitingApproval.length }, 'nobody is asked').toEqual({ inDoubt: 0, awaitingApproval: 0 });
      } finally {
        body.release();
        await body.settled();
      }
      expect(overlaps(body.log), 'after release, nothing started beside a live body either').toEqual([]);
    });
  }

  it('SIBLING (GREEN) · a body that settles by throwing is still attempted again inside the step: 3 bodies, one after the other, the success reaches the model', T, async () => {
    const log: string[] = [];
    let n = 0;
    const tool = {
      description: 'slow', idempotent: true, timeoutMs: 30_000,
      execute: async () => { const me = ++n; log.push(`start ${me}`); await Promise.resolve(); log.push(`end ${me}`); if (me <= 2) throw new Error(`boom ${me}`); return { ok: me }; },
    };
    const seen: string[][] = [];
    const model = createMockModel(async ({ prompt }: any) => { seen.push(resultsOf(prompt)); return countToolResults(prompt) === 0 ? call : finalTextResult('done'); });
    const r: any = await runDurable({ runId: 'x2-sibling', journal: new InMemoryJournal(), prompt: 'x', stopWhen: stepCountIs(5), tools: { slow: tool }, model } as any);
    expect(n, `three bodies in the step (log: ${log.join(' | ')})`).toBe(3);
    expect(overlaps(log), 'one after the other').toEqual([]);
    expect(seen.at(-1)!.join(' '), 'the success reaches the model').toContain('"ok":3');
    expect(r.text).toBe('done');
  });
});
