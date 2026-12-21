// Ruling T2 (K-1, round 5; finding O1 of the third verification, `.verify3/C-r31-tip.log` `*/noReadRun`): a store
// that cannot tell whether a later model step of the run is recorded (its `Journal` has no `readRun`) fails CLOSED
// where R31 needs that answer. A failed call that was attempted again only because the gate could not look
// (`typeof readRun !== 'function'` answered "not consumed") is the defect: the card was charged although the
// recorded step 2 had already paid by bank. Not sending is the safe direction; a store that wants R22's new
// attempt implements the read.
//
// Scenario (the R31 one, in process): payCard fails in step 1; step 2 pays by bank (payBank) and asks for `ship`
// (confirm) so the run suspends right after step 2 is recorded; the run is continued with the approval. The
// continuation must answer payCard with its recorded error: payCard's body 1, card charged 0, bank 1, every later
// step sees the recorded error.
//
// Why in process (InMemoryJournal): the claim is about the store's read surface (which methods the journal
// exposes), not a process boundary. The sibling file a-failure-a-later-step-consumed-is-history.test.ts pins the
// same scenario across real processes and a real SIGKILL on a store that HAS readRun. Here the store is
// InMemoryJournal behind an object that delegates every method except `readRun`, which it hides (own `get` and
// `has` traps, so neither `journal.readRun` nor `'readRun' in journal` finds it); the engine still accepts it as
// a journal (get/put/putIfAbsent/... all delegate).
//
// Classes: ToolDidNotRunError, recover() "not done", sideEffect: false.
// Stops: an approval (suspend, then continue) and an aborted continuation: the model throws in its step-3 call
// the first time, so runDurable rejects after step 2 is recorded and nothing else is recorded — the same journal
// state a crash leaves, and the next runDurable call with the same runId is a real continuation of that run
// (the sibling cells assert that it continues).
// Open-step case (R22's new attempt: the failed call's own step is still the open one, no later model step
// recorded — the model throws in its step-2 call the first time): on a store WITHOUT readRun the engine cannot
// tell it is the open step, so per T2 it fails closed here too: payCard is not attempted again and the recorded
// error answers. On a store WITH readRun (control, GREEN) the new attempt happens.
//
// PROPOSED SURFACE: none beyond today's API (the store port's `readRun` stays optional).
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { z } from 'zod';
import { gnlTool, runDurable, InMemoryJournal, ToolDidNotRunError } from '../src/index.js';
import { STORE_LINK, portOfGiven, registerMade } from '../src/store/link.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterAll(() => { vi.restoreAllMocks(); });

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const fin = (u: string) => ({ unified: u, raw: u });
const call = (id: string, name: string) => ({ type: 'tool-call', toolCallId: id, toolName: name, input: JSON.stringify({ order: 'A-1' }) });

/** The journal without its `readRun` read: every other method is the in-memory store's own. */
function withoutReadRun(j: InMemoryJournal): InMemoryJournal {
  const hidden = new Proxy(j, {
    // The link's symbol is read through unbound, as the store layer's own views do (views.ts `forwarding`).
    get(t, p) {
      if (p === STORE_LINK) return Reflect.get(t, p, t);
      if (p === 'readRun') return undefined;
      const v = Reflect.get(t, p, t); return typeof v === 'function' ? v.bind(t) : v;
    },
    has(t, p) { return p !== 'readRun' && Reflect.has(t, p); },
  });
  // A view the store layer knows: its port is its source's (a hand-made Proxy has none and is refused, PL75d).
  return registerMade(hidden, portOfGiven(j, 'the store without readRun'), { kind: 'view', maker: 'withoutReadRun' });
}

type Cls = 'dnr' | 'recover' | 'readonly';
type Stop = 'suspend' | 'abort-step-3' | 'abort-step-2';
const CLASS_LABEL: Record<Cls, string> = { dnr: 'ToolDidNotRunError', recover: 'recover() "not done"', readonly: 'a side-effect-free tool (sideEffect: false)' };

interface Scenario { runId: string; effects: string[]; seen: string[]; turn: (approvals?: Record<string, boolean>) => Promise<any>; interruptOf: (r: any, prefix: string) => string | undefined }
const count = (s: Scenario, what: string) => s.effects.filter((e) => e === what).length;

function scenario(journal: InMemoryJournal, cls: Cls, stop: Stop, runId: string): Scenario {
  const effects: string[] = []; const seen: string[] = [];
  let aborted = false;
  const model: any = {
    specificationVersion: 'v3', provider: 'scripted', modelId: 'r31-no-readrun', supportedUrls: {},
    doGenerate: async ({ prompt }: any) => {
      const results = (prompt ?? []).filter((m: any) => m.role === 'tool').flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((p: any) => p?.type === 'tool-result');
      seen.push(JSON.stringify(Object.fromEntries(results.map((r: any) => [r.toolName, r.output]))));
      if (results.length === 0) return { content: [call('call-card', 'payCard')], finishReason: fin('tool-calls'), usage, warnings: [] };
      if (results.length === 1) {
        if (stop === 'abort-step-2' && !aborted) { aborted = true; throw new Error('the model call is cut (step 2)'); }
        return { content: stop === 'suspend' ? [call('call-bank', 'payBank'), call('call-ship', 'ship')] : [call('call-bank', 'payBank')], finishReason: fin('tool-calls'), usage, warnings: [] };
      }
      if (stop === 'abort-step-3' && !aborted) { aborted = true; throw new Error('the model call is cut (step 3)'); }
      return { content: [{ type: 'text', text: 'final' }], finishReason: fin('stop'), usage, warnings: [] };
    },
  };
  const payCard = gnlTool({
    description: 'Pays by card.', inputSchema: z.object({ order: z.string() }),
    execute: async () => {
      effects.push('payCard-body');
      if (effects.filter((e) => e === 'payCard-body').length === 1) {
        if (cls === 'dnr') throw new ToolDidNotRunError('payCard did not run: the card network refused before charging');
        throw new Error('payCard failed before charging: the card network refused');
      }
      effects.push('card-charged');
      return { paid: 'card' };
    },
  } as any, (cls === 'readonly' ? { sideEffect: false } : { sideEffect: true, ...(cls === 'recover' ? { recover: async () => { effects.push('payCard-recover'); return { done: false }; } } : {}) }) as any);
  const payBank = gnlTool({ description: 'Pays by bank.', inputSchema: z.object({ order: z.string() }), execute: async () => { effects.push('bank-charged'); return { paid: 'bank' }; } } as any, { sideEffect: true } as any);
  const ship = gnlTool({ description: 'Ships.', inputSchema: z.object({ order: z.string() }), execute: async () => { effects.push('shipped'); return { shipped: true }; } } as any, { sideEffect: true, confirm: true } as any);
  return {
    runId, effects, seen,
    turn: (approvals) => runDurable({ runId, journal, model, tools: { payCard, payBank, ship }, prompt: 'pay order A-1', maxSteps: 6, ...(approvals ? { approvals } : {}) } as any),
    interruptOf: (r, prefix) => (r?.interrupts ?? []).map((i: any) => i.toolCallId).find((id: string) => String(id).startsWith(prefix)),
  };
}

/** Runs to the stop (step 2 recorded), then continues the run once. */
async function consumed(journal: InMemoryJournal, cls: Cls, stop: 'suspend' | 'abort-step-3', runId: string) {
  const s = scenario(journal, cls, stop, runId);
  let first: any; let firstError: unknown;
  try { first = await s.turn(); } catch (e) { firstError = e; }
  let approvals: Record<string, boolean> | undefined;
  if (stop === 'suspend') {
    const ship = s.interruptOf(first, 'call-ship');
    expect(ship, `setup: the run suspends on ship after step 2 is recorded: ${JSON.stringify(first)}`).toBeDefined();
    approvals = { [ship!]: true };
  } else {
    expect(String((firstError as Error)?.message), 'setup: the model call of step 3 is cut after step 2 is recorded').toMatch(/cut \(step 3\)/);
  }
  expect(count(s, 'payCard-body'), 'setup: payCard\'s body ran once and failed').toBe(1);
  expect(count(s, 'bank-charged'), 'setup: step 2 paid by bank').toBe(1);
  const recoversBefore = count(s, 'payCard-recover');
  let second: any; let secondError: unknown;
  try { second = await s.turn(approvals); } catch (e) { secondError = e; }
  return { s, second, secondError, recoversBefore };
}

for (const [store, hide] of [['a store WITHOUT readRun', true], ['a store WITH readRun (control)', false]] as const) {
  describe(`T2 · R31 on ${store}: a failure a later recorded model step consumed is history`, () => {
    for (const cls of ['dnr', 'recover', 'readonly'] as const) {
      for (const stop of ['suspend', 'abort-step-3'] as const) {
        const label = `${CLASS_LABEL[cls]} · ${stop === 'suspend' ? 'stopped by an approval (suspend) and continued with it' : 'the model call of step 3 is cut, the run is continued'}`;
        it(`${label}: payCard's body does not run again, the card is not charged, later steps see the recorded error`, async () => {
          const journal0 = new InMemoryJournal();
          const journal = hide ? withoutReadRun(journal0) : journal0;
          if (hide) {
            expect((journal as any).readRun, 'setup: the wrapped store hides readRun').toBeUndefined();
            expect('readRun' in (journal as any), 'setup: the wrapped store does not list readRun').toBe(false);
          }
          const { s, second, secondError, recoversBefore } = await consumed(journal, cls, stop, `t2-${cls}-${stop}-${hide ? 'hidden' : 'plain'}`);
          expect(secondError, `the continuation finishes the run: ${String((secondError as Error)?.message)}`).toBeUndefined();
          expect(String(second?.text), 'the continuation finished the run').toBe('final');
          console.log(`[t2] ${store} · ${label}: effects=${JSON.stringify(s.effects)} last seen=${s.seen.at(-1)}`);
          expect(count(s, 'payCard-body'), 'a failure a later recorded step consumed was executed again (a store that cannot read the run must fail CLOSED: not sending is the safe direction)').toBe(1);
          expect(count(s, 'card-charged'), 'the card was charged although the recorded step 2 had already paid by bank').toBe(0);
          expect(count(s, 'bank-charged'), 'the bank payment of the recorded step 2 is not repeated').toBe(1);
          const lastSeen = JSON.parse(s.seen.at(-1)!);
          expect(JSON.stringify(lastSeen.payCard), 'the last step sees the recorded error of payCard, not a card payment').toMatch(/refused/);
          expect(JSON.stringify(lastSeen.payCard)).not.toContain('"paid":"card"');
          if (cls === 'recover' && hide) expect(count(s, 'payCard-recover'), 'U5: on a store without readRun the recorded error answers and recover() is NOT asked by the continuation (the ask at throw time is allowed)').toBe(recoversBefore);
        });
      }
    }
  });

  describe(`T2 · the open step on ${store}: the failed call's own step is still the open one (no later model step recorded)`, () => {
    for (const cls of ['dnr', 'recover'] as const) {
      it(`${CLASS_LABEL[cls]} · the model call of step 2 is cut, the run is continued: ${hide ? 'fails CLOSED — payCard is not attempted again, the recorded error answers' : 'R22: payCard is attempted again, the card is charged once'}`, async () => {
        const journal0 = new InMemoryJournal();
        const journal = hide ? withoutReadRun(journal0) : journal0;
        const s = scenario(journal, cls, 'abort-step-2', `t2-open-${cls}-${hide ? 'hidden' : 'plain'}`);
        await expect(s.turn(), 'setup: the model call of step 2 is cut').rejects.toThrow(/cut \(step 2\)/);
        expect(count(s, 'payCard-body'), 'setup: payCard failed once').toBe(1);
        const recoversBefore = count(s, 'payCard-recover');
        const second = await s.turn();
        console.log(`[t2] open step · ${store} · ${CLASS_LABEL[cls]}: effects=${JSON.stringify(s.effects)} last seen=${s.seen.at(-1)}`);
        expect(String(second?.text), 'the continuation finishes the run').toBe('final');
        const lastSeen = JSON.parse(s.seen.at(-1)!);
        if (hide) {
          expect(count(s, 'payCard-body'), 'a store without readRun cannot tell the step is the open one: the failed call must not be attempted again (fail CLOSED)').toBe(1);
          expect(count(s, 'card-charged'), 'the card was charged on a store that cannot read the run').toBe(0);
          expect(JSON.stringify(lastSeen.payCard), 'the recorded error answers').toMatch(/refused/);
          if (cls === 'recover') expect(count(s, 'payCard-recover'), 'U5: on a store without readRun the continuation does NOT ask recover() (the ask at throw time is allowed)').toBe(recoversBefore);
        } else {
          expect(count(s, 'payCard-body'), 'R22: the open step\'s failed call is attempted again on the continuation').toBe(2);
          expect(count(s, 'card-charged'), 'the new attempt charged the card once').toBe(1);
          if (cls === 'recover') expect(count(s, 'payCard-recover'), 'recover() is asked before the new attempt').toBeGreaterThanOrEqual(1);
          expect(JSON.stringify(lastSeen.payCard), 'the step decided after the new attempt sees its success').toContain('"paid":"card"');
        }
      });
    }
  });
}
