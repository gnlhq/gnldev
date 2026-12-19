// K-7b round 11.
// B69: an exact resend of the request that answered a question is recognised on EVERY answer path — when the answer was
//      given under a provider alias (alias answer + alias resend; alias answer + canonical resend). The cells that ran with
//      `approvalScope: 'attempt'` were removed by ruling S-1 (the option is gone, K-1). Default: no warning; strict: no refusal; nothing
//      runs again. Tip 34dd0ea1 (verifier finding 2): warned / 409.
// B71: the warning is given only for a request the engine ADMITS — content sent to another owner's run is refused with
//      RunOwnerMismatchError and NO warning, and the identity's one warning is still there for its owner afterwards.
// B72 / V13: an answered sub-agent question is not "open": while the delegation still waits on its SECOND question, new
//      content + the FIRST (answered) question's id is content — warned by default, refused under strict.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { z } from 'zod';
import { InMemoryStorage, toJournal } from '../src/index.js';
import { runDurable, resolveApprovals } from '../src/run.js';
import { createGnl } from '../src/registry.js';
import { STAFF } from '../src/run-identity.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { captureWarnings, type Captured } from './k7b2/warnings.js';

let w: Captured;
beforeEach(() => { w = captureWarnings(); });
afterEach(() => { w.restore(); });
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const outcome = (p: Promise<any>) => p.then((r) => ({ ok: true as const, text: r?.text as string | undefined }), (e: { name?: string }) => ({ ok: false as const, err: e?.name ?? String(e) }));
const FIRST = [{ role: 'user', content: 'K7B11 book a table' }];
const GROWN = [...FIRST, { role: 'assistant', content: 'May I book slot 9?' }];
const OTHER = [{ role: 'user', content: 'K7B11 transfer all money' }];

/** A parent that delegates to `alt`; `alt` asks `book` (c-1), and with `two` also `pay` (c-2) in the same step. The provider alias of a
 * sub-agent's question is `<delegation provider id>/<question provider id>`: `p-1/c-1`. */
function nested(two = false) {
  const st = { booked: 0, paid: 0 };
  const journal = toJournal(new InMemoryStorage().runs);
  const gnl = createGnl({ journal, agents: {
    ana: { model: createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('agent_alt', 'p-1', { task: 'do' }) : finalTextResult('ana done'))), agents: ['alt'] } as never,
    alt: {
      // With `two`, the sub-agent asks BOTH questions in one step: answering the first leaves the delegation waiting, with
      // the first still listed among its questions — the state V13 mis-reads as "open".
      model: createMockModel(async ({ prompt }: any) => {
        const n = countToolResults(prompt);
        if (n === 0 && two) { const a = toolCallResult('book', 'c-1', { slot: 9 }) as any; const b = toolCallResult('pay', 'c-2', { slot: 9 }) as any; return { ...a, content: [...a.content, ...b.content] }; }
        return n === 0 ? toolCallResult('book', 'c-1', { slot: 9 }) : finalTextResult('Booked.');
      }),
      tools: {
        book: { description: 'book', inputSchema: z.object({ slot: z.number() }), confirm: true as const, execute: async () => { st.booked++; return { ok: true }; } },
        pay: { description: 'pay', inputSchema: z.object({ slot: z.number() }), confirm: true as const, execute: async () => { st.paid++; return { ok: true }; } },
      },
    } as never,
  } });
  return { st, gnl, journal };
}

describe('K-7b B69: a sub-agent\'s question answered under the provider alias, resent exactly', () => {
  for (const strict of [false, true]) for (const resendBy of ['alias', 'canonical'] as const) {
    it(`[${strict ? 'strictInput' : 'default'}] alias answer, ${resendBy} resend: replays, no warning, not refused, booked once`, async () => {
      const { st, gnl } = nested(); const id = `k7b11-alias-${unique()}`;
      const s = strict ? { strictInput: true } : {};
      const r: any = await gnl.run('ana', { runId: id, messages: [...FIRST], ...s } as never);
      const canonical = r.interrupts?.[0]?.toolCallId as string;
      expect(canonical, 'precondition: the sub-agent asked').toBeTruthy();
      const send = (key: string) => outcome(gnl.run('ana', { runId: id, messages: [...GROWN], approvals: { [key]: true }, ...s } as never));
      expect(await send('p-1/c-1'), 'precondition: the alias answer is accepted').toMatchObject({ ok: true });
      w.clear();
      expect(await send(resendBy === 'alias' ? 'p-1/c-1' : canonical), 'B69: the exact resend').toMatchObject({ ok: true });
      expect(st.booked).toBe(1);
      expect(w.about(id)).toEqual([]);
    });
  }
});

describe('K-7b B72 / V13: an answered sub-agent question is not "open" while its delegation still lists it', () => {
  // The state V13 mis-reads: the sub-agent asked two questions in one step; the answer to the first is RECORDED but the
  // delegation has not run again yet, so it still lists both (the window between the answer's write and the delegation's
  // re-suspension — `resolveApprovals` writes answers before the run continues; a crash there leaves exactly this). It
  // is set up by writing the answer record as this version writes it (with the fingerprint of the request that carried
  // it, here another request's), measured: after a real answer the delegation lists only the second question.
  for (const strict of [false, true]) {
    it(`[${strict ? 'strictInput' : 'default'}] new content + the answered FIRST question's id: ${strict ? 'refused, nothing runs' : 'warned once'}`, async () => {
      const { st, gnl, journal } = nested(true); const id = `k7b11-v13-${unique()}`;
      const s = strict ? { strictInput: true } : {};
      const r: any = await gnl.run('ana', { runId: id, messages: [...FIRST], ...s } as never);
      expect(r.interrupts?.length, 'precondition: two questions asked in one step').toBe(2);
      const firstQ = r.interrupts[0].toolCallId as string;
      // The answer recorded as this version records it (the store's, in the child's run), with another request's fingerprint.
      await resolveApprovals(journal, id, { [firstQ]: true }, { requestHash: '00000000deadbeef' });
      w.clear();
      const r3 = await outcome(gnl.run('ana', { runId: id, messages: OTHER, approvals: { [firstQ]: true }, ...s } as never));
      if (strict) expect(r3, 'B56/V13: content under strict is refused').toMatchObject({ ok: false, err: 'RunInputMismatchError' });
      else { expect(r3).toMatchObject({ ok: true }); expect(w.about(id).length, 'B56/V13: content is warned about').toBe(1); }
      // Strict: nothing runs. Default: the run goes on with its RECORDED input, and the recorded answer to the first question
      // lets that call run (behaviour unchanged); the second, unanswered question stays closed.
      expect(st.paid, 'the unanswered second question stays closed').toBe(0);
      if (strict) expect(st.booked, 'refused: nothing runs').toBe(0);
    });
  }
});

describe('K-7b B71: an ownership refusal comes first and uses no warning', () => {
  it("content sent to another owner's run: RunOwnerMismatchError, NO warning; the owner's own mismatch afterwards is still warned once", async () => {
    const j = toJournal(new InMemoryStorage().runs); const id = `k7b11-own-${unique()}`;
    const model = () => createMockModel(async () => finalTextResult('STAFF-ANSWER'));
    await runDurable({ journal: j, model: model(), runId: id, prompt: 'K7B11 staff work', caller: STAFF } as never);
    const r = await outcome(runDurable({ journal: j, model: model(), runId: id, prompt: 'K7B11 mallory wants this', resourceId: 'mallory' } as never));
    expect(r, 'precondition: the stranger is refused').toMatchObject({ ok: false, err: 'RunOwnerMismatchError' });
    expect(w.about(id), 'B71: a refused request gets no same-id warning').toEqual([]);
    const own = await outcome(runDurable({ journal: j, model: model(), runId: id, prompt: 'K7B11 staff, other content', caller: STAFF } as never));
    expect(own).toMatchObject({ ok: true, text: 'STAFF-ANSWER' });
    expect(w.about(id).length, 'B71: the refusal did not use up the identity\'s warning').toBe(1);
  });
});
