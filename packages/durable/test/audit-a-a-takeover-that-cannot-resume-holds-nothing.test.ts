// AUDIT A (red): the sweep takes a dead process's run over (compare-and-set to "running, owner: me") and only
// THEN asks how to continue it (`resume`). When `resume` throws — the agent the record names is not in this
// deployment, the run has no readable owner, a background spec is missing — the sweep logs it and moves on:
// the record stays "running" under this LIVE process, which never executes it. No other process may take it
// (its owner is alive), and this one's sweep skips its own runs. A failed launch (`execute`'s catch) parks the
// run with its reason; a failed resume does not.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, DetachedRuns, inMemoryLiveness, type Journal } from '../src/index.js';
import { seedExec, execRowOf } from './fixtures/exec-store.js';
import { readRunEvents } from '../src/run-events.js';

describe('a takeover that cannot resume a run does not keep it', () => {
  it('a process that failed to resume a run does not hold it as running', async () => {
    const journal = new InMemoryStorage().runs as unknown as Journal;
    // (fix/m1) The dead process's run had begun (a model step of it is recorded): a record with no such past is a run
    // that never began, and its record goes — a-failed-resume-gives-the-run-back.test.ts.
    await seedExec(journal, 'r', { agent: 'support', past: true });
    const warn = console.warn; console.warn = () => {};
    // B: a newer deployment that has no agent 'support'.
    const b = new DetachedRuns({ journal, liveness: inMemoryLiveness('process-b'), resume: () => { throw new Error("no agent 'support' here"); }, sweepMs: 0 });
    await b.sweep();
    console.warn = warn;
    const rec = await execRowOf(journal, 'r');
    // C: a process that can continue it.
    let continuedByC = false;
    const c = new DetachedRuns({ journal, liveness: inMemoryLiveness('process-c'), sweepMs: 0, resume: () => async () => { continuedByC = true; return { fullStream: (async function* () { /* nothing more */ })() }; } });
    await c.sweep();
    await new Promise((r) => setTimeout(r, 50));
    const after = await execRowOf(journal, 'r');
    // Either outcome keeps the run moving or visible: C continued it, or B parked it with its reason
    // (`pending` names it). "running under B, executed by nobody" is neither.
    const parkedWithReason = after?.execStatus === 'parked' && typeof after?.parkedReason === 'string';
    expect(rec?.holderProcessId?.startsWith('process-b') === true && rec?.execStatus === 'running', `B left the record ${JSON.stringify(rec)} (C continued: ${continuedByC}; events: ${JSON.stringify(await readRunEvents(journal, 'r'))})`).toBe(false);
    expect(continuedByC || parkedWithReason).toBe(true);
    await b.close(); await c.close();
  });
});
