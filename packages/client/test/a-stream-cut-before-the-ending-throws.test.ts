// A response body that closes before done / error / interrupt is a CUT stream, not a finished answer.
// It used to end the loop like one: nothing thrown, streamTo returned {runId}.
import { describe, it, expect } from 'vitest';
import { GnlClient, GnlStreamIncompleteError, parseSSEStream } from '../src/index.js';

const sse = (events: [string, object][]) => events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join('');

function clientServing(bodies: string[], headers: Record<string, string> = {}) {
  let i = 0;
  const fetch = (async () =>
    new Response(bodies[i++]!, { status: 200, headers: { 'content-type': 'text/event-stream', ...headers } })) as typeof globalThis.fetch;
  return new GnlClient({ baseUrl: 'http://x', fetch });
}

const TEXT: [string, object][] = [['step-start', {}], ['text-delta', { text: 'Your order has been ' }]];

async function drain(it: AsyncIterable<{ event: string; data: any }>) {
  const seen: string[] = [];
  let thrown: unknown;
  try { for await (const e of it) seen.push(e.event); } catch (e) { thrown = e; }
  return { seen, thrown };
}

describe('a stream that closes before the run ending', () => {
  it('stream(): events already received are delivered, then GnlStreamIncompleteError with the caller runId', async () => {
    const client = clientServing([sse(TEXT)]);
    const { seen, thrown } = await drain(client.stream('a', { runId: 'r1', prompt: 'x' }));
    expect(seen).toEqual(['step-start', 'text-delta']);
    expect(thrown).toBeInstanceOf(GnlStreamIncompleteError);
    expect((thrown as GnlStreamIncompleteError).code).toBe('stream_incomplete');
    expect((thrown as GnlStreamIncompleteError).runId).toBe('r1');
    expect((thrown as Error).name).toBe('GnlStreamIncompleteError');
    expect((thrown as Error).message).toContain('stream run r1 again');
  });

  it('stream(): a body with no event at all throws too', async () => {
    const client = clientServing(['']);
    const { seen, thrown } = await drain(client.stream('a', { runId: 'r0', prompt: 'x' }));
    expect(seen).toEqual([]);
    expect(thrown).toBeInstanceOf(GnlStreamIncompleteError);
    expect((thrown as GnlStreamIncompleteError).runId).toBe('r0');
  });

  it('stream(): the id the client generated is on the error when the caller gave none', async () => {
    const client = clientServing([sse(TEXT)]);
    const { thrown } = await drain(client.stream('a', { prompt: 'x' }));
    expect(thrown).toBeInstanceOf(GnlStreamIncompleteError);
    expect((thrown as GnlStreamIncompleteError).runId).toMatch(/\S/);
  });

  it('stream(): with a workKey and no runId the id comes from the X-Gnl-Run-Id header', async () => {
    const client = clientServing([sse(TEXT)], { 'X-Gnl-Run-Id': 'derived-7' });
    const { thrown } = await drain(client.stream('a', { workKey: 'job-1', prompt: 'x' } as any));
    expect(thrown).toBeInstanceOf(GnlStreamIncompleteError);
    expect((thrown as GnlStreamIncompleteError).runId).toBe('derived-7');
  });

  it('stream(): a workKey with no header leaves the runId undefined and the message without a run hint', async () => {
    const client = clientServing([sse(TEXT)]);
    const { thrown } = await drain(client.stream('a', { workKey: 'job-1', prompt: 'x' } as any));
    expect(thrown).toBeInstanceOf(GnlStreamIncompleteError);
    expect((thrown as GnlStreamIncompleteError).runId).toBeUndefined();
    expect((thrown as Error).message).not.toContain('again');
  });

  it('streamTo(): handlers get the text received, then the call rejects instead of returning {runId}', async () => {
    const client = clientServing([sse(TEXT)]);
    const calls: string[] = [];
    const err = await client
      .streamTo('a', { runId: 'r1', prompt: 'x' }, { onText: (t) => calls.push(`text:${t}`), onDone: () => calls.push('done'), onError: () => calls.push('error') })
      .then(() => undefined, (e) => e);
    expect(err).toBeInstanceOf(GnlStreamIncompleteError);
    expect(err.runId).toBe('r1');
    expect(calls).toEqual(['text:Your order has been ']);
  });

  it('streamTo(): a stream cut before any event rejects', async () => {
    const client = clientServing(['']);
    const err = await client.streamTo('a', { runId: 'r1', prompt: 'x' }, {}).then(() => undefined, (e) => e);
    expect(err).toBeInstanceOf(GnlStreamIncompleteError);
    expect(err.code).toBe('stream_incomplete');
  });

  it('streaming the same run again after a cut delivers only what is new (what was handed out is not handed out twice)', async () => {
    const client = clientServing([
      sse(TEXT),
      sse([...TEXT, ['text-delta', { text: 'cancelled.' }], ['step-finish', {}], ['done', { runId: 'r1' }]]),
    ]);
    const first = await drain(client.stream('a', { runId: 'r1', prompt: 'x' }));
    expect(first.thrown).toBeInstanceOf(GnlStreamIncompleteError);
    const out: [string, any][] = [];
    for await (const e of client.stream('a', { runId: 'r1', prompt: 'x' })) out.push([e.event, e.data]);
    expect(out).toEqual([['text-delta', { text: 'cancelled.' }], ['step-finish', {}], ['done', { runId: 'r1' }]]);
  });

  it('after the re-stream finished, the run is forgotten: the next stream of that id is whole', async () => {
    const whole: [string, object][] = [['step-start', {}], ['text-delta', { text: 'hi' }], ['done', { runId: 'r1' }]];
    const client = clientServing([sse(TEXT), sse(whole), sse(whole)]);
    await drain(client.stream('a', { runId: 'r1', prompt: 'x' }));
    await drain(client.stream('a', { runId: 'r1', prompt: 'x' }));
    expect((await drain(client.stream('a', { runId: 'r1', prompt: 'x' }))).seen).toEqual(['step-start', 'text-delta', 'done']);
  });
});

describe('a stream that ends on one of its three ending events does NOT throw', () => {
  const cases: [string, [string, object][]][] = [
    ['done', [...TEXT, ['done', { runId: 'r1' }]]],
    ['error', [...TEXT, ['error', { error: 'boom' }]]],
    ['interrupt', [...TEXT, ['interrupt', { interrupts: [{ toolCallId: 'c1', toolName: 'refund' }] }]]],
  ];
  for (const [ending, events] of cases) {
    it(`stream() ends on ${ending}`, async () => {
      const { seen, thrown } = await drain(clientServing([sse(events)]).stream('a', { runId: 'r1', prompt: 'x' }));
      expect(thrown).toBeUndefined();
      expect(seen.at(-1)).toBe(ending);
    });
    it(`streamTo() ends on ${ending} and resolves`, async () => {
      const out = await clientServing([sse(events)]).streamTo('a', { runId: 'r1', prompt: 'x' }, {});
      expect(out).toEqual({ runId: 'r1' });
    });
  }
});

// ---------------------------------------------------------------------------------------------------------
// A frame the connection cut is not an event. The server ends every frame with a blank line, so bytes left
// when the body ends are a cut frame: they used to be yielded (raw text as `data` when the JSON did not parse)
// and an ending event name was counted as the run's ending.
const enc = new TextEncoder();
const bytesBody = (chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({ start(c) { for (const x of chunks) c.enqueue(x); c.close(); } });
const clientOverChunks = (chunks: Uint8Array[]) =>
  new GnlClient({ baseUrl: 'http://x', fetch: (async () => new Response(bytesBody(chunks), { status: 200, headers: { 'content-type': 'text/event-stream' } })) as typeof globalThis.fetch });
const whole = (s: string) => [enc.encode(s)];
const TEXT_FRAMES = sse(TEXT);
const collectParsed = async (chunks: Uint8Array[]) => { const out: { event: string; data: any }[] = []; for await (const f of parseSSEStream(bytesBody(chunks))) out.push(f); return out; };

describe('a frame cut by the connection is not an event and does not end a stream', () => {
  const cuts: [string, string][] = [
    ['done', 'event: done\ndata: {"runId":"r1","fin'],
    ['error', 'event: error\ndata: {"error":"boo'],
    ['interrupt', 'event: interrupt\ndata: {"interrupts":[{"toolCallId":"c'],
  ];
  for (const [name, partial] of cuts) {
    it(`${name} cut mid-JSON: no event for the partial frame, stream() throws GnlStreamIncompleteError`, async () => {
      const { seen, thrown } = await drain(clientOverChunks(whole(TEXT_FRAMES + partial)).stream('a', { runId: 'r1', prompt: 'x' }));
      expect(seen).toEqual(['step-start', 'text-delta']);
      expect(thrown).toBeInstanceOf(GnlStreamIncompleteError);
      expect((thrown as GnlStreamIncompleteError).runId).toBe('r1');
    });
    it(`${name} cut mid-JSON: streamTo() rejects and no handler sees the partial frame`, async () => {
      const calls: string[] = [];
      const err = await clientOverChunks(whole(TEXT_FRAMES + partial))
        .streamTo('a', { runId: 'r1', prompt: 'x' }, { onText: () => calls.push('text'), onDone: () => calls.push('done'), onError: () => calls.push('error'), onInterrupt: () => calls.push('interrupt') })
        .then(() => undefined, (e) => e);
      expect(err).toBeInstanceOf(GnlStreamIncompleteError);
      expect(calls).toEqual(['text']);
    });
  }

  it('a final frame whose JSON is complete but has no closing blank line is cut too (one newline, or none)', async () => {
    for (const tail of ['event: done\ndata: {"runId":"r1"}\n', 'event: done\ndata: {"runId":"r1"}']) {
      const { seen, thrown } = await drain(clientOverChunks(whole(TEXT_FRAMES + tail)).stream('a', { runId: 'r1', prompt: 'x' }));
      expect(seen).toEqual(['step-start', 'text-delta']);
      expect(thrown).toBeInstanceOf(GnlStreamIncompleteError);
    }
    await expect(clientOverChunks(whole(TEXT_FRAMES + 'event: done\ndata: {"runId":"r1"}')).streamTo('a', { runId: 'r1', prompt: 'x' }, {})).rejects.toBeInstanceOf(GnlStreamIncompleteError);
  });

  it('a COMPLETE frame whose data is not an object does not count as the ending: plain text and null throw; the frame itself is still delivered', async () => {
    for (const data of ['finished', 'null']) {
      const { seen, thrown } = await drain(clientOverChunks(whole(`${TEXT_FRAMES}event: done\ndata: ${data}\n\n`)).stream('a', { runId: 'r1', prompt: 'x' }));
      expect(seen).toEqual(['step-start', 'text-delta', 'done']);
      expect(thrown, `data: ${data}`).toBeInstanceOf(GnlStreamIncompleteError);
    }
  });

  it('frames split across chunk boundaries parse to the same events: at EVERY byte offset, byte by byte, and at the awkward places', async () => {
    const full = sse([['step-start', {}], ['text-delta', { text: 'çay ☕ ve 日本語' }], ['step-finish', {}], ['done', { runId: 'r1' }]]);
    const bytes = enc.encode(full);
    const expected = await collectParsed([bytes]);
    expect(expected.map((f) => f.event)).toEqual(['step-start', 'text-delta', 'step-finish', 'done']);
    expect(expected[1]!.data.text).toBe('çay ☕ ve 日本語');
    for (let i = 1; i < bytes.length; i++) expect(await collectParsed([bytes.slice(0, i), bytes.slice(i)]), `split at ${i}`).toEqual(expected);
    expect(await collectParsed(Array.from(bytes, (b) => Uint8Array.of(b)))).toEqual(expected);
    // named places: inside an event name, between the two newlines of a frame end, inside a multi-byte character
    const at = (needle: string, plus: number) => enc.encode(full.slice(0, full.indexOf(needle))).length + plus;
    for (const cut of [at('text-delta', 4), at('}\n\nevent: step-finish', 2), at('ç', 1), at('☕', 1), at('☕', 2)]) {
      expect(await collectParsed([bytes.slice(0, cut), bytes.slice(cut)]), `split at ${cut}`).toEqual(expected);
    }
    // and through the client: a stream cut into one-byte chunks still ends properly
    expect(await clientOverChunks(Array.from(bytes, (b) => Uint8Array.of(b))).streamTo('a', { runId: 'r1', prompt: 'x' }, {})).toEqual({ runId: 'r1' });
  });

  it('parseSSEStream on its own yields complete frames only', async () => {
    expect(await collectParsed(whole('event: a\ndata: {"n":1}\n\nevent: b\ndata: {"n":2}'))).toEqual([{ event: 'a', data: { n: 1 } }]);
    expect(await collectParsed(whole('event: a\ndata: {"n":1}\n'))).toEqual([]);
    expect(await collectParsed(whole('event: a\ndata: {"n":'))).toEqual([]);
    expect(await collectParsed(whole(''))).toEqual([]);
    expect(await collectParsed(whole('event: a\ndata: {"n":1}\n\n'))).toEqual([{ event: 'a', data: { n: 1 } }]);
    // a complete frame whose data is not JSON is still a frame (its text is the data)
    expect(await collectParsed(whole('event: a\ndata: plain\n\n'))).toEqual([{ event: 'a', data: 'plain' }]);
  });
});
