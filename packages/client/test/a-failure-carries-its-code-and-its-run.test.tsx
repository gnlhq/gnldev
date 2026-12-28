// @vitest-environment jsdom
// What a failed turn says to a program: its code, whether asking again may help, which run it was, and when to ask. The same
// in `run`, `stream`, `streamTo`'s `onError` and the `error` of both hooks. The server is scripted here; the real doors are in
// test/doors-tell-how-a-run-ended.test.ts.
import { describe, it, expect } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { GnlClient, GnlHttpError, GnlRunError, GnlStreamIncompleteError } from '../src/index.js';
import { useGnlAgent, useChat } from '../src/react/index.js';

const frames = (...events: Array<[string, object]>) => events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
const sse = (body: string, headers: Record<string, string> = {}) => new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream', ...headers } });
const refused = (status: number, body: object, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
function serving(...answers: Response[]) {
  const sent: any[] = [];
  const fetch = (async (_u: string, i: RequestInit) => { sent.push(JSON.parse(String(i.body))); return answers.shift()!; }) as never;
  return { client: new GnlClient({ baseUrl: 'http://x', fetch }), sent };
}
const facts = (e: any) => ({ code: e.code, retryable: e.retryable, runId: e.runId, wait: 'retryAfter' in e ? e.retryAfter : undefined });
const FAILED = { error: 'card declined', code: 'run_failed', runId: 'r1', resumable: true };

describe('the hooks\' `error`', () => {
  it.each<[string, () => Response, object]>([
    ['the run failed', () => sse(frames(['error', FAILED])), { code: 'run_failed', retryable: true, runId: 'r1', wait: undefined }],
    ['the provider said when to ask again', () => sse(frames(['error', { ...FAILED, code: 'upstream_rate_limited', retryAfter: 7 }])), { code: 'upstream_rate_limited', retryable: true, runId: 'r1', wait: 7 }],
    ['a limit', () => sse(frames(['error', { ...FAILED, code: 'run_limit_exceeded' }])), { code: 'run_limit_exceeded', retryable: false, runId: 'r1', wait: undefined }],
    ['a code this client does not know', () => sse(frames(['error', { ...FAILED, code: 'of_a_later_server' }])), { code: 'of_a_later_server', retryable: false, runId: 'r1', wait: undefined }],
  ])('useGnlAgent().stream() and useChat().send(): %s', async (_what, answer, want) => {
    const agent = renderHook(() => useGnlAgent(serving(answer()).client, 'a')).result;
    await act(async () => { await agent.current.stream({ prompt: 'p' }); });
    expect(agent.current.error).toBeInstanceOf(GnlRunError);
    expect(facts(agent.current.error)).toEqual(want);

    const { client } = serving(answer());
    const chat = renderHook(() => useChat(client, 'a')).result;
    act(() => { chat.current.setInput('p'); });
    await act(async () => { await chat.current.send(); });
    expect(chat.current.error).toBeInstanceOf(GnlRunError);
    expect(facts(chat.current.error)).toEqual(want);
  });

  it('a call that named its work and no run: the run is the one the response names', async () => {
    const { client } = serving(sse(frames(['error', { error: 'x', code: 'run_failed' }]), { 'X-Gnl-Run-Id': 'r2' }));
    const { result } = renderHook(() => useGnlAgent(client, 'a'));
    await act(async () => { await result.current.stream({ prompt: 'p', workKey: 'w' }); });
    expect(facts(result.current.error)).toEqual({ code: 'run_failed', retryable: true, runId: 'r2', wait: undefined });
  });

  it('useGnlAgent().run(): a refused run is a GnlRunError with the same facts', async () => {
    const { client } = serving(refused(500, FAILED));
    const { result } = renderHook(() => useGnlAgent(client, 'a'));
    await act(async () => { await result.current.run({ prompt: 'p' }); });
    expect(result.current.error).toBeInstanceOf(GnlRunError);
    expect(result.current.error!.message).toBe('card declined');
    expect(facts(result.current.error)).toEqual({ code: 'run_failed', retryable: true, runId: 'r1', wait: undefined });
  });

  it('resume() after a question, by stream: its failure carries them too', async () => {
    const { client } = serving(
      sse(frames(['interrupt', { interrupts: [{ toolCallId: 'c1', toolName: 'refund' }] }], ['done', { runId: 'r1' }])),
      sse(frames(['error', { ...FAILED, code: 'run_canceled' }])),
    );
    const { result } = renderHook(() => useGnlAgent(client, 'a'));
    await act(async () => { await result.current.stream({ prompt: 'p', runId: 'r1' }); });
    await act(async () => { await result.current.resume({ c1: true }); });
    expect(facts(result.current.error)).toEqual({ code: 'run_canceled', retryable: false, runId: 'r1', wait: undefined });
  });

  it('a turn that goes well after one that failed clears it', async () => {
    const { client } = serving(sse(frames(['error', FAILED])), sse(frames(['text-delta', { text: 'ok' }], ['done', { runId: 'r1' }])));
    const { result } = renderHook(() => useGnlAgent(client, 'a'));
    await act(async () => { await result.current.stream({ prompt: 'p' }); });
    expect(result.current.error).not.toBeNull();
    await act(async () => { await result.current.stream({ prompt: 'p', runId: result.current.error!.runId! }); });
    expect(result.current.error).toBeNull();
  });
});

describe('Retry-After: absent when the server sent none, never 0', () => {
  it.each<[string, Record<string, string>, number | undefined]>([['none', {}, undefined], ['given', { 'retry-after': '12' }, 12], ['0', { 'retry-after': '0' }, 0]])('%s', async (_what, headers, want) => {
    const body = { error: 'busy', code: 'run_busy', runId: 'r1' };
    const r = await serving(refused(409, body, headers)).client.run('a', { prompt: 'p', runId: 'r1' });
    expect('retryAfter' in r).toBe(want !== undefined);
    expect((r as { retryAfter?: number }).retryAfter).toBe(want);
    const e = await serving(refused(409, body, headers)).client.streamTo('a', { prompt: 'p', runId: 'r1' }, {}).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(GnlHttpError);
    expect(e).toMatchObject({ status: 409, code: 'run_busy', retryable: true, runId: 'r1' });
    expect((e as GnlHttpError).retryAfter).toBe(want);
  });
});

it('a stream cut before its ending is retryable when the run is known, and not when it is not', () => {
  expect(new GnlStreamIncompleteError('r1')).toMatchObject({ code: 'stream_incomplete', retryable: true, runId: 'r1' });
  expect(new GnlStreamIncompleteError(undefined).retryable).toBe(false);
});
