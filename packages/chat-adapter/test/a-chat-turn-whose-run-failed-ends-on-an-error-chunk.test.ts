// The UI message stream ended on the MODEL's own `finish` chunk, so a run stopped after the model's last step
// (a limit such as maxToolCalls) reached useChat as a finished turn while the journal said `failed`.
// The `finish` chunk now waits for the run's ending: failed/canceled -> an `error` chunk and no `finish`.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { AbstractChat, DefaultChatTransport, readUIMessageStream, tool } from 'ai';
import { z } from 'zod';
import { InMemoryJournal, cancelAgentRun } from '@gnldev/durable';
import { createChatRoute, toUIMessageStream } from '../src/index.js';

const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
const mkStream = (arr: any[]) => new ReadableStream({ start(c) { for (const p of arr) c.enqueue(p); c.close(); } });
const model = (steps: (n: number) => any[]): any => {
  let n = 0;
  return {
    specificationVersion: 'v2', provider: 'mock', modelId: 'm', supportedUrls: {},
    doGenerate: async () => { throw new Error('no gen'); },
    doStream: async () => ({ stream: mkStream(steps(++n)) }),
  };
};
const toolCallStep = (n: number) => [
  { type: 'stream-start', warnings: [] },
  { type: 'tool-call', toolCallId: `c${n}`, toolName: 'sendEmail', input: JSON.stringify({ to: `customer${n}@example.com` }) },
  { type: 'finish', finishReason: 'tool-calls', usage },
];
const textStep = (finishReason: string, text = 'All done.') => [
  { type: 'stream-start', warnings: [] },
  { type: 'text-start', id: '1' }, { type: 'text-delta', id: '1', delta: text }, { type: 'text-end', id: '1' },
  { type: 'finish', finishReason, usage },
];
const sendEmail = (sent: string[]) => tool({ description: 'send', inputSchema: z.object({ to: z.string() }), execute: async ({ to }) => { sent.push(to); return { sent: to }; } });

const ask = (text: string) => ({ id: 'c1', messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text }] }] });
function route(journal: InMemoryJournal, agent: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return createChatRoute({ journal, agents: { a: agent }, ...extra } as any, { allowOpenAccess: true } as any) as any;
}
const post = (app: any, body: object = ask('go')) =>
  app.request('http://localhost/agents/a/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) as Promise<Response>;
const chunksOf = (raw: string): any[] =>
  raw.split('\n\n').map((s) => s.trim().replace(/^data:\s*/, '')).filter((d) => d && d !== '[DONE]').map((d) => JSON.parse(d));
const turn = async (app: any) => { const raw = await (await post(app)).text(); return { raw, chunks: chunksOf(raw) }; };
const statuses = async (j: InMemoryJournal) => (await j.listRuns()).map((r) => [r.runId, r.status]);

/** ONE error ends a turn: exactly one `error` chunk on the whole wire, it is the last chunk, and no `finish` exists. */
const endsOnOneError = (chunks: any[]) => {
  expect(chunks.filter((c) => c.type === 'error')).toHaveLength(1);
  expect(chunks.at(-1).type).toBe('error');
  expect(chunks.some((c) => c.type === 'finish')).toBe(false);
};

afterEach(() => vi.restoreAllMocks());
const quiet = () => { vi.spyOn(console, 'error').mockImplementation(() => {}); vi.spyOn(console, 'warn').mockImplementation(() => {}); };

describe('a chat turn whose run failed after the model\'s last step', () => {
  async function limitTurn(extra: Record<string, unknown> = {}) {
    quiet();
    const journal = new InMemoryJournal(); const sent: string[] = [];
    const app = route(journal, { model: model(toolCallStep), tools: { sendEmail: sendEmail(sent) }, maxSteps: 20 }, { limits: { maxToolCalls: 2 }, ...extra });
    return { journal, sent, ...(await turn(app)) };
  }

  it('maxToolCalls: the journal says failed, and the wire ends on one error chunk with the code, no finish', async () => {
    const { journal, chunks, sent } = await limitTurn();
    expect(await statuses(journal)).toEqual([['c1:u1', 'failed']]);
    expect(sent).toHaveLength(2);
    expect(chunks.map((c) => c.type)).toEqual([
      'start',
      'start-step', 'tool-input-available', 'tool-output-available', 'finish-step',
      'start-step', 'tool-input-available', 'tool-output-available', 'finish-step',
      'start-step', 'tool-input-available', 'tool-output-available', 'finish-step',
      'error',
    ]);
    endsOnOneError(chunks);
    const last = chunks.at(-1);
    expect(last.type).toBe('error');
    expect(last.errorText).toMatch(/^\[[a-z_]*limit[a-z_]*\] /);
    expect(last.errorText).toContain('maxToolCalls');
  });

  it('the internal sentinel text appears nowhere on the wire', async () => {
    const { raw } = await limitTurn();
    expect(raw).not.toContain('__gnl');
    expect(raw).not.toContain('run ended failed');
  });

  it('the failure text goes through onError of the stream options when the host sets one (toUIMessageStream)', async () => {
    const seen: unknown[] = [];
    const result = {
      toUIMessageStream: () => mkStream([{ type: 'start' }, { type: 'finish', finishReason: 'tool-calls' }]) as any,
      ended: Promise.resolve({ state: 'failed', error: { message: 'too many tool calls', code: 'limit_exceeded', name: 'GnlLimitError' } }),
    };
    const out: any[] = [];
    for await (const c of toUIMessageStream(result as any, { onError: (e) => { seen.push(e); return 'custom: stopped by a limit'; } })) out.push(c);
    expect(out).toEqual([{ type: 'start' }, { type: 'error', errorText: 'custom: stopped by a limit' }]);
    endsOnOneError(out);
    expect(seen).toHaveLength(1);
  });

  it('a failed ending with no error record still ends on an error chunk (default text names nothing internal)', async () => {
    quiet();
    const result = { toUIMessageStream: () => mkStream([{ type: 'start' }, { type: 'finish', finishReason: 'stop' }]) as any, ended: Promise.resolve({ state: 'failed' }) };
    const out: any[] = [];
    for await (const c of toUIMessageStream(result as any)) out.push(c);
    expect(out.map((c) => c.type)).toEqual(['start', 'error']);
    endsOnOneError(out);
    expect(out[1].errorText).toBe('An error occurred.');
  });

  it('a canceled ending without a record is rendered as the canceled-run error', async () => {
    quiet();
    const result = { runId: 'r9', toUIMessageStream: () => mkStream([{ type: 'start' }, { type: 'finish', finishReason: 'stop' }]) as any, ended: Promise.resolve({ state: 'canceled' }) };
    const out: any[] = [];
    for await (const c of toUIMessageStream(result as any)) out.push(c);
    expect(out.map((c) => c.type)).toEqual(['start', 'error']);
    endsOnOneError(out);
    expect(out[1].errorText).toContain('[run_canceled]');
    expect(out[1].errorText).toContain("'r9'");
  });
});

describe('a turn that did end well still ends on finish', () => {
  it('completed run: finish with the model\'s reason, no error, journal completed', async () => {
    const journal = new InMemoryJournal();
    const { chunks } = await turn(route(journal, { model: model(() => textStep('stop')) }));
    expect(await statuses(journal)).toEqual([['c1:u1', 'completed']]);
    expect(chunks.map((c) => c.type)).toEqual(['start', 'start-step', 'text-start', 'text-delta', 'text-end', 'finish-step', 'finish']);
    expect(chunks.at(-1)).toEqual({ type: 'finish', finishReason: 'stop' });
  });

  it('a turn cut by the model\'s length limit ends on finish with finishReason length (not an error)', async () => {
    const journal = new InMemoryJournal();
    const { chunks } = await turn(route(journal, { model: model(() => textStep('length', 'Half an ans')) }));
    expect(chunks.some((c) => c.type === 'error')).toBe(false);
    expect(chunks.at(-1)).toEqual({ type: 'finish', finishReason: 'length' });
    expect(await statuses(journal)).toEqual([['c1:u1', 'completed']]);
  });

  it('a result that cannot say how its run ended (no `ended`) behaves as before: the model\'s finish passes through', async () => {
    const out: any[] = [];
    for await (const c of toUIMessageStream({ toUIMessageStream: () => mkStream([{ type: 'start' }, { type: 'finish', finishReason: 'stop' }]) as any } as any)) out.push(c);
    expect(out).toEqual([{ type: 'start' }, { type: 'finish', finishReason: 'stop' }]);
    expect(out.some((c) => c.type === 'error')).toBe(false);
  });

  it('a result whose `ended` is undefined or completed keeps the finish too', async () => {
    for (const ended of [undefined, { state: 'completed' }]) {
      const out: any[] = [];
      for await (const c of toUIMessageStream({ toUIMessageStream: () => mkStream([{ type: 'start' }, { type: 'finish', finishReason: 'stop' }]) as any, ended: Promise.resolve(ended) } as any)) out.push(c);
      expect(out.map((c) => c.type)).toEqual(['start', 'finish']);
      expect(out.some((c) => c.type === 'error')).toBe(false);
    }
  });

  it('a rejected `ended` is read as unknown: the finish passes through', async () => {
    const ended = Promise.reject(new Error('follow broke')); ended.catch(() => {});
    const out: any[] = [];
    for await (const c of toUIMessageStream({ toUIMessageStream: () => mkStream([{ type: 'start' }, { type: 'finish', finishReason: 'stop' }]) as any, ended } as any)) out.push(c);
    expect(out.map((c) => c.type)).toEqual(['start', 'finish']);
    expect(out.some((c) => c.type === 'error')).toBe(false);
  });
});

describe('a CANCELED run behind a chat turn', () => {
  const cancelAfterLastStep = () => {
    const journal = new InMemoryJournal();
    // The cancel lands while the model's LAST step is generating: the step is already past its gate, so the
    // model's stream finishes normally and only the run's ending says `canceled`.
    const m = model((n) => textStep('stop', 'after'));
    const inner = m.doStream;
    m.doStream = async (o: any) => { await cancelAgentRun(journal, 'c1:u1'); return inner(o); };
    return { journal, m };
  };

  const RUN_CANCELED = "[run_canceled] run 'c1:u1' was canceled — a canceled run never resumes; fork the completed prefix into a new runId (forkRun) to continue the work";

  it('canceled while the last step generates: the exact chunks, one run_canceled error last, no finish', async () => {
    quiet();
    const { journal, m } = cancelAfterLastStep();
    const { chunks } = await turn(route(journal, { model: m }));
    expect(await statuses(journal)).toEqual([['c1:u1', 'canceled']]);
    expect(chunks.map((c) => c.type)).toEqual(['start', 'start-step', 'text-start', 'text-delta', 'text-end', 'finish-step', 'error']);
    endsOnOneError(chunks);
    expect(chunks.at(-1).errorText).toBe(RUN_CANCELED);
  });

  const cancelBetweenSteps = () => {
    const journal = new InMemoryJournal();
    const stopper = tool({ description: 's', inputSchema: z.object({}), execute: async () => { await cancelAgentRun(journal, 'c1:u1'); return { ok: 1 }; } });
    const m = model((n) => n === 1
      ? [{ type: 'stream-start', warnings: [] }, { type: 'tool-call', toolCallId: 'c1', toolName: 'stopMe', input: '{}' }, { type: 'finish', finishReason: 'tool-calls', usage }]
      : textStep('stop'));
    return { journal, app: route(journal, { model: m, tools: { stopMe: stopper }, maxSteps: 5 }) };
  };

  it('canceled between steps: the exact chunks, exactly one run_canceled error on the whole wire, last', async () => {
    quiet();
    const { journal, app } = cancelBetweenSteps();
    const { chunks } = await turn(app);
    expect(await statuses(journal)).toEqual([['c1:u1', 'canceled']]);
    expect(chunks.map((c) => c.type)).toEqual(['start', 'start-step', 'tool-input-available', 'tool-output-available', 'finish-step', 'error']);
    endsOnOneError(chunks);
    expect(chunks.at(-1).errorText).toBe(RUN_CANCELED);
  });

  it('a reader that only reports (readUIMessageStream + onError) is called exactly once for a canceled turn, in both shapes', async () => {
    quiet();
    const { journal, m } = cancelAfterLastStep();
    const wires = [(await turn(route(journal, { model: m }))).chunks, (await turn(cancelBetweenSteps().app)).chunks];
    for (const chunks of wires) {
      const reported: unknown[] = [];
      const stream = new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(x); c.close(); } });
      for await (const _m of readUIMessageStream({ stream: stream as any, onError: (e) => reported.push(e) })) { /* drain */ }
      expect(reported).toHaveLength(1);
      expect(String((reported[0] as Error).message ?? reported[0])).toContain(RUN_CANCELED);
    }
  });
});

describe('what the AI SDK\'s own chat core does with the wire', () => {
  /** The class `useChat` is built on, over the SDK's own HTTP transport reading the route's real response. */
  class MemoryState {
    status: any = 'ready'; error: Error | undefined = undefined; messages: any[] = [];
    pushMessage = (m: any) => { this.messages = [...this.messages, m]; };
    popMessage = () => { this.messages = this.messages.slice(0, -1); };
    replaceMessage = (i: number, m: any) => { this.messages = this.messages.map((x, j) => (j === i ? m : x)); };
    snapshot = <T,>(t: T): T => structuredClone(t);
  }
  function chatOver(app: any) {
    const state = new MemoryState();
    const errors: Error[] = []; let finished: any;
    const chat = new (AbstractChat as any)({
      id: 'c1', state,
      transport: new DefaultChatTransport({ api: 'http://localhost/agents/a/chat', fetch: ((u: any, init: any) => app.request(u, init)) as any }),
      onError: (e: Error) => errors.push(e),
      onFinish: (o: any) => { finished = o; },
    });
    return { chat, state, errors, finished: () => finished };
  }

  it('a failed turn: status error, the error carries the code, and the turn is not reported finished without it', async () => {
    quiet();
    const journal = new InMemoryJournal();
    const app = route(journal, { model: model(toolCallStep), tools: { sendEmail: sendEmail([]) }, maxSteps: 20 }, { limits: { maxToolCalls: 2 } });
    const { chat, state, errors, finished } = chatOver(app);
    await chat.sendMessage({ text: 'email all five' });
    expect(chat.status).toBe('error');
    expect(chat.error?.message).toMatch(/maxToolCalls/);
    expect(errors).toHaveLength(1);
    expect(finished()?.isError).toBe(true);
    expect(state.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('a completed turn: status ready, no error, the assistant text is the answer', async () => {
    const { chat, errors, finished } = chatOver(route(new InMemoryJournal(), { model: model(() => textStep('stop')) }));
    await chat.sendMessage({ text: 'hi' });
    expect(chat.status).toBe('ready');
    expect(chat.error).toBeUndefined();
    expect(errors).toEqual([]);
    expect(finished()?.isError).toBe(false);
    expect(chat.messages.at(-1).parts.find((p: any) => p.type === 'text').text).toBe('All done.');
  });

  it('readUIMessageStream over the failed wire: reports the error to onError', async () => {
    quiet();
    const app = route(new InMemoryJournal(), { model: model(toolCallStep), tools: { sendEmail: sendEmail([]) }, maxSteps: 20 }, { limits: { maxToolCalls: 2 } });
    const { chunks } = await turn(app);
    const reported: unknown[] = [];
    const stream = new ReadableStream({ start(c) { for (const x of chunks) c.enqueue(x); c.close(); } });
    for await (const _m of readUIMessageStream({ stream: stream as any, onError: (e) => reported.push(e) })) { /* drain */ }
    expect(reported).toHaveLength(1);
    expect(String((reported[0] as Error).message ?? reported[0])).toMatch(/maxToolCalls/);
  });
});
