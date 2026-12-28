// @vitest-environment jsdom
// The hooks over a REAL GnlClient whose response body is cut before done/error/interrupt: loading ends,
// `error` is set (GnlStreamIncompleteError), and the text received so far stays in `messages`.
import { describe, it, expect } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { GnlClient, GnlStreamIncompleteError } from '../src/index.js';
import { useGnlAgent, useChat } from '../src/react/index.js';

const sse = (events: [string, object][]) => events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');
const CUT = sse([['step-start', {}], ['text-delta', { text: 'Your order has been ' }]]);
const WHOLE = sse([['step-start', {}], ['text-delta', { text: 'All done.' }], ['done', { runId: 'r1' }]]);

function clientServing(...bodies: string[]) {
  let i = 0;
  const fetch = (async () => new Response(bodies[i++]!, { status: 200, headers: { 'content-type': 'text/event-stream' } })) as typeof globalThis.fetch;
  return new GnlClient({ baseUrl: 'http://x', fetch });
}

describe('a cut stream in the React hooks', () => {
  it('useGnlAgent.stream(): error set, loading false, half text kept', async () => {
    const client = clientServing(CUT);
    const { result } = renderHook(() => useGnlAgent(client, 'a'));
    await act(async () => { await result.current.stream({ prompt: 'cancel my order', runId: 'r1' }); });
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeInstanceOf(GnlStreamIncompleteError);
    expect((result.current.error as GnlStreamIncompleteError).runId).toBe('r1');
    expect(result.current.messages).toEqual([
      { role: 'user', content: 'cancel my order' },
      { role: 'assistant', content: 'Your order has been ' },
    ]);
  });

  it('useGnlAgent.stream(): a properly ended stream leaves error null', async () => {
    const client = clientServing(WHOLE);
    const { result } = renderHook(() => useGnlAgent(client, 'a'));
    await act(async () => { await result.current.stream({ prompt: 'x', runId: 'r1' }); });
    expect(result.current.error).toBeNull();
    expect(result.current.messages.at(-1)).toEqual({ role: 'assistant', content: 'All done.' });
  });

  it('useGnlAgent.resume() on the stream entry point: a cut continuation sets error too', async () => {
    const approvalPause = sse([['step-start', {}], ['interrupt', { interrupts: [{ toolCallId: 'c1', toolName: 'refund' }] }], ['done', { runId: 'r1' }]]);
    const client = clientServing(approvalPause, CUT);
    const { result } = renderHook(() => useGnlAgent(client, 'a'));
    await act(async () => { await result.current.stream({ prompt: 'refund', runId: 'r1' }); });
    expect(result.current.error).toBeNull();
    expect(result.current.runId).toBe('r1');
    await act(async () => { await result.current.resume({ c1: true }); });
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeInstanceOf(GnlStreamIncompleteError);
    expect(result.current.messages.at(-1)).toEqual({ role: 'assistant', content: 'Your order has been ' });
  });

  it('useChat.send(): error set, loading false, half text kept', async () => {
    const client = clientServing(CUT);
    const { result } = renderHook(() => useChat(client, 'a'));
    act(() => { result.current.setInput('cancel my order'); });
    await act(async () => { await result.current.send(); });
    expect(result.current.loading).toBe(false);
    expect(result.current.error).toBeInstanceOf(GnlStreamIncompleteError);
    expect((result.current.error as GnlStreamIncompleteError).code).toBe('stream_incomplete');
    expect(result.current.messages.map((m) => m.content)).toEqual(['cancel my order', 'Your order has been ']);
  });

  it('useChat.send(): a properly ended stream leaves error null', async () => {
    const client = clientServing(WHOLE);
    const { result } = renderHook(() => useChat(client, 'a'));
    act(() => { result.current.setInput('x'); });
    await act(async () => { await result.current.send(); });
    expect(result.current.error).toBeNull();
  });
});
