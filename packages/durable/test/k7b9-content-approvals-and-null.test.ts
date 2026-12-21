// K-7b round 9 — what counts as content (agent runs).
// B56: an approval counts as "no new content" ONLY if it answers a question this run actually asked and has not
//      answered yet. New content + an approval naming a call that asked nothing (provider alias `call_0`, or the
//      engine's own id `call_0.gnl-…`), or a question already answered, is a request WITH content: compared — warned
//      by default, refused under `strictInput`. Base (2cf7b992, MEASURED): alias → refused under strict; engine id →
//      ACCEPTED under strict (the base's own case, red on base and tip); already-answered → see the log.
// B57: nothing is written onto the caller's objects — frozen / non-extensible args start as on the base; mutating the
//      caller's `messages` while the request is in flight never stores an old fingerprint with new content. B61: the
//      in-flight cell is the one that catches N6 ("the door's fingerprint reused for any content").
// B58: `null` is the same as absent for `prompt`, `messages` and `system`, everywhere: no warning, no 409.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { z } from 'zod';
import { InMemoryStorage, toJournal, admitAgentRun } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { runDurable } from '../src/run.js';
import { createGnl } from '../src/registry.js';
import { scopeOf } from '../src/store-scope.js';
import { frozenRequestOf } from '../src/run-identity.js';
import { roleAuth } from '../../auth/src/index.js';
import { createRestApi } from '../../server/src/index.js';
// The REST door reads the store through the package's own copy of durable, so the storage it serves must be that copy's.
import { InMemoryStorage as PackageInMemoryStorage } from '@gnldev/durable';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { captureWarnings, type Captured } from './k7b2/warnings.js';

let w: Captured;
const ends: Array<() => unknown> = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });
const STORES: Array<[string, () => any]> = [
  ['in-memory', () => toJournal(new InMemoryStorage().runs)],
  ['sqlite', () => { const s = new SqliteStorage(':memory:'); ends.push(() => s.close()); return toJournal(s.runs); }],
];
const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const outcome = (p: Promise<any>) => p.then((r) => ({ ok: true as const, text: r?.text as string | undefined }), (e: { name?: string }) => ({ ok: false as const, err: e?.name ?? String(e) }));

/** A run whose first step calls `note` (no question) with the provider id `call_0`, then answers. */
function noQuestionRig() {
  const st = { model: 0 };
  const model = () => createMockModel(async ({ prompt }: any) => { st.model++; return countToolResults(prompt) === 0 ? toolCallResult('note', 'call_0', { n: 1 }) : finalTextResult('ANSWER-1'); });
  const tools = { note: { description: 'note', inputSchema: z.object({ n: z.number() }), execute: async () => ({ ok: 1 }) } };
  return { st, model, tools };
}
/** A run that asks a question (confirm) with the provider id `call_0`. */
function questionRig() {
  const st = { booked: 0 };
  const model = () => createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('book', 'call_0', { slot: 9 }) : finalTextResult('Booked.')));
  const tools = { book: { description: 'book', inputSchema: z.object({ slot: z.number() }), confirm: true as const, execute: async () => { st.booked++; return { ok: 1 }; } } };
  return { st, model, tools };
}

describe.each(STORES)('K-7b B56: an approval that answers nothing does not make new content "no content" — %s', (_s, make) => {
  for (const strictInput of [false, true]) {
    const tag = strictInput ? 'strictInput' : 'default';
    const expectCompared = (r: Awaited<ReturnType<typeof outcome>>, id: string) => {
      if (strictInput) expect(r, 'B56: a request with content under strictInput is refused').toMatchObject({ ok: false, err: 'RunInputMismatchError' });
      else { expect(r, 'UNCHANGED default: the recorded answer').toMatchObject({ ok: true }); expect(w.about(id).length, 'B56: compared — warned once').toBe(1); }
    };
    it(`[${tag}] new prompt + approval naming, by the PROVIDER alias, a finished call that asked nothing`, async () => {
      const j = make(); const id = `k7b9-alias-${unique()}`; const { model, tools } = noQuestionRig();
      await runDurable({ journal: j, model: model(), tools, runId: id, prompt: 'A', ...(strictInput ? { strictInput } : {}) } as never);
      expectCompared(await outcome(runDurable({ journal: j, model: model(), tools, runId: id, prompt: 'B', approvals: { call_0: true }, ...(strictInput ? { strictInput } : {}) } as never)), id);
    });
    it(`[${tag}] new prompt + approval naming, by the ENGINE's id, a finished call that asked nothing (base: accepted under strict)`, async () => {
      const j = make(); const id = `k7b9-gnlid-${unique()}`; const { model, tools } = noQuestionRig();
      await runDurable({ journal: j, model: model(), tools, runId: id, prompt: 'A', ...(strictInput ? { strictInput } : {}) } as never);
      const sc = await scopeOf(j, 't');
      const engineId = (await sc.store.toolCalls.listRunCalls({ ...sc.at, runId: id } as never)).map((r) => r.toolCallId).find((k: string) => k.startsWith('call_0'));
      expect(engineId, 'precondition: the call has an engine id').toBeTruthy();
      expectCompared(await outcome(runDurable({ journal: j, model: model(), tools, runId: id, prompt: 'B', approvals: { [engineId!]: true }, ...(strictInput ? { strictInput } : {}) } as never)), id);
    });
    it(`[${tag}] new prompt + approval of a question ALREADY answered`, async () => {
      const j = make(); const id = `k7b9-answered-${unique()}`; const { model, tools, st } = questionRig();
      const first: any = await runDurable({ journal: j, model: model(), tools, runId: id, prompt: 'A', ...(strictInput ? { strictInput } : {}) } as never);
      const asked = first.interrupts[0].toolCallId;
      await runDurable({ journal: j, model: model(), tools, runId: id, approvals: { [asked]: true }, ...(strictInput ? { strictInput } : {}) } as never);
      expect(st.booked, 'precondition: answered and done').toBe(1);
      w.clear();
      expectCompared(await outcome(runDurable({ journal: j, model: model(), tools, runId: id, prompt: 'B', approvals: { [asked]: true }, ...(strictInput ? { strictInput } : {}) } as never)), id);
      expect(st.booked, 'UNCHANGED: nothing runs again').toBe(1);
    });
    it(`[${tag}] SIBLING: new body + approval of a question asked and NOT yet answered — no warning, not refused`, async () => {
      const j = make(); const id = `k7b9-open-q-${unique()}`; const { model, tools, st } = questionRig();
      const first: any = await runDurable({ journal: j, model: model(), tools, runId: id, messages: [{ role: 'user', content: 'A' }], ...(strictInput ? { strictInput } : {}) } as never);
      const asked = first.interrupts[0].toolCallId;
      const r = await outcome(runDurable({ journal: j, model: model(), tools, runId: id, messages: [{ role: 'user', content: 'A' }, { role: 'assistant', content: 'May I?' }], approvals: { [asked]: true }, ...(strictInput ? { strictInput } : {}) } as never));
      expect(r).toMatchObject({ ok: true, text: 'Booked.' });
      expect(st.booked).toBe(1);
      expect(w.k7b()).toEqual([]);
    });
  }
});

describe('K-7b B57: nothing is written onto the caller\'s objects; an in-flight mutation never pairs an old fingerprint with new content', () => {
  it('frozen and non-extensible args are admitted as on the base', async () => {
    const j = toJournal(new InMemoryStorage().runs);
    const model = () => createMockModel(async () => finalTextResult('OK'));
    const frozen = Object.freeze({ journal: j, runId: `k7b9-fz-${unique()}`, model: model(), prompt: 'hi' });
    const nonExt = Object.preventExtensions({ journal: j, runId: `k7b9-ne-${unique()}`, model: model(), prompt: 'hi' });
    const r = await admitAgentRun(frozen as never).then(() => 'ok', (e: any) => `${e?.name}: ${String(e?.message).slice(0, 90)}`);
    const r2 = await admitAgentRun(nonExt as never).then(() => 'ok', (e: any) => `${e?.name}: ${String(e?.message).slice(0, 90)}`);
    expect({ frozen: r, nonExtensible: r2 }, 'B57: no property is added to the caller\'s args').toEqual({ frozen: 'ok', nonExtensible: 'ok' });
  });

  // The old key-value `:input` reads are the store's admission operations now: the first read of the frozen request, then each admit.
  for (const [op, at] of [['readFrozenRequest', 1], ['admit', 1], ['admit', 2]] as const) {
    it(`gnl.run: the caller's messages grow in place at the ${op} #${at} — the stored fingerprint is the stored content's, so the original content later IS warned about`, async () => {
      const base = toJournal(new InMemoryStorage().runs);
      const runId = `k7b9-fr-${unique()}`;
      const msgs: any[] = [{ role: 'user', content: 'A' }];
      let reads = 0;
      // The engine's reads of the run's frozen request (the store's admission read), watched on the store itself.
      const sc = await scopeOf(base, 't');
      const admission = sc.store.admission as unknown as Record<string, (i: any) => Promise<unknown>>;
      const real = admission[op]!.bind(admission);
      admission[op] = async (i: any) => { if (i?.runId === runId) { reads++; if (reads === at) msgs.push({ role: 'user', content: 'INJECTED' }); } return real(i); };
      const gnl = createGnl({ journal: base as never, agents: { a: { model: createMockModel(async () => finalTextResult('OK')) as never } } });
      await gnl.run('a', { runId, messages: msgs } as never);
      expect(reads, 'precondition: the engine made this many calls of that operation, so the caller\'s messages grew in flight').toBeGreaterThanOrEqual(at);
      const rec: any = (await frozenRequestOf(base, runId))?.input;
      const stored: any[] = (rec?.messages as any[] | undefined) ?? [];
      w.clear();
      // The original content, if it differs from what was stored, must be warned about (its fingerprint ≠ the record's).
      await gnl.run('a', { runId, messages: [{ role: 'user', content: 'A' }] } as never);
      const differs = JSON.stringify(stored) !== JSON.stringify([{ role: 'user', content: 'A' }]);
      expect(w.about(runId).length, `B57/N6: stored ${JSON.stringify(stored)}; the original [A] ${differs ? 'differs, so it is warned about' : 'is what was stored, so it is not'}`).toBe(differs ? 1 : 0);
      w.clear();
      await gnl.run('a', { runId, messages: JSON.parse(JSON.stringify(stored)) } as never);
      expect(w.about(runId), 'B57: the stored content itself is never a mismatch').toEqual([]);
    });
  }
});

describe.each(STORES)('K-7b B58: null is the same as absent for prompt, messages and system — %s', (_s, make) => {
  for (const strictInput of [false, true]) {
    for (const [label, extra] of [
      ['prompt: null', { prompt: null }], ['messages: null', { messages: null }], ['system: null', { system: null }],
      ['prompt: null, messages: null', { prompt: null, messages: null }],
    ] as const) {
      it(`[${strictInput ? 'strictInput' : 'default'}] runDurable on a finished run with { ${label} }: the recorded answer, no warning, not refused`, async () => {
        const j = make(); const id = `k7b9-null-${unique()}`;
        const model = () => createMockModel(async () => finalTextResult('PLAIN'));
        await runDurable({ journal: j, model: model(), runId: id, prompt: 'hello', ...(strictInput ? { strictInput } : {}) } as never);
        const r = await outcome(runDurable({ journal: j, model: model(), runId: id, ...extra, ...(strictInput ? { strictInput } : {}) } as never));
        expect(r, 'B58: null is absent — no content, no comparison').toMatchObject({ ok: true, text: 'PLAIN' });
        expect(w.k7b()).toEqual([]);
      });
    }
  }
});

describe('K-7b B58 at REST: JSON null content on /run and /resume', () => {
  for (const preset of [undefined, 'critical'] as const) {
    it(`[${preset ?? 'default'}] prompt null, messages null, both null, nothing, resume with prompt null: 200 each, no warning`, async () => {
      const api: any = createRestApi({ storage: new PackageInMemoryStorage(), memory: false, ...(preset ? { preset } : {}), agents: { p: { model: createMockModel(async () => finalTextResult('PLAIN')) } } } as never, { auth: roleAuth({ admin: { token: 'STAFF', orgId: 'acme' } })!, org: {}, protectionsBanner: false } as never);
      const post = async (path: string, body: unknown) => { const r = await api(new Request(`http://x${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer STAFF' }, body: JSON.stringify(body) })); return r.status; };
      const id = `k7b9-rn-${unique()}`;
      await post('/agents/p/run', { runId: id, prompt: 'hello' });
      const got = {
        promptNull: await post('/agents/p/run', { runId: id, prompt: null }),
        messagesNull: await post('/agents/p/run', { runId: id, messages: null }),
        bothNull: await post('/agents/p/run', { runId: id, prompt: null, messages: null }),
        nothing: await post('/agents/p/run', { runId: id }),
        resumePromptNull: await post('/agents/p/resume', { runId: id, prompt: null }),
      };
      expect(got, 'B58: null is absent at every door').toEqual({ promptNull: 200, messagesNull: 200, bothNull: 200, nothing: 200, resumePromptNull: 200 });
      expect(w.k7b()).toEqual([]);
    });
  }
});
