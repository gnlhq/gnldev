// What a client is told at the end of a run, through every door that serves one. AN ERROR IS A STREAM'S LAST WORD: a run that
// failed is told once, by the door's own error event, and no `done`, `finish` or `RUN_FINISHED` follows it (they did, so a
// client took a failed run for a finished one). THE ANSWER IS WHAT THE OUTPUT PROCESSORS RETURNED: a removed text is in no
// answer of any door, and one a processor refused is in none either. A RUN ITS STEP BOUND STOPPED has no answer, so it is one that
// failed. AN ANSWER CUT at the model's output limit is an answer, and every door that has a place for it says it was cut.
// WHY A RUN FAILED is told with a code and a status: its own work's failure is a 500 `run_failed` and never the caller's bad
// request, a call whose effect is unknown is a question, an undone run is `run_compensated`; another deployment's agent (A2A) is
// told the code and a sentence gnl wrote, never a provider's or a tool's own text.
// The live text of a stream is the model's own, as documented (it leaves before the turn ends): every other event is held to it.
import { createHmac } from 'node:crypto';
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { BasicMemory, compensateRun, createGnl, InMemoryStorage, ProcessorTripwire, readRunOutcome, toJournal } from '../packages/durable/dist/index.js';
import { scopeOf } from '../packages/durable/dist/store-scope.js';
import { engineOf } from '../packages/durable/dist/store/port.js';
import { LIMIT_COLUMNS } from '../packages/durable/dist/store/admission/rules.js';
import { workflow, step as workflowStep } from '../packages/workflow/dist/index.js';
import { createRestApi } from '../packages/server/src/index.js';
import { createStudioApi, createStudioRunner } from '../packages/studio/src/index.js';
import { createChatRoute } from '../packages/chat-adapter/src/index.js';
import { createAguiRoute } from '../packages/agui/src/index.js';
import { createA2AServer } from '../packages/a2a/src/server.js';
import { createA2ATool } from '../packages/a2a/src/index.js';
import { slackChannel, telegramChannel } from '../packages/channels/src/index.js';
import { GnlClient, GnlRunError } from '../packages/client/src/index.js';
import { lookTool, scriptedModel, type Turn } from '../packages/durable/test/scripted-model.js';

beforeAll(() => { for (const k of ['warn', 'error', 'log'] as const) vi.spyOn(console, k).mockImplementation(() => {}); });
afterAll(() => { vi.restoreAllMocks(); });

const SECRET = 'jane@example.com';
const RAW = `write to ${SECRET} today`;
const CLEAN = 'write to [removed] today';
const OPEN = { allowOpenAccess: true, protectionsBanner: false } as never;

function world(script: (results: number) => Turn, processors: unknown[] = []): any {
  const storage = new InMemoryStorage();
  return { storage, memory: new BasicMemory(storage.runs as never), agents: { a: { model: scriptedModel(script), tools: lookTool(), processors, maxSteps: 6 } } };
}
const post = (path: string, body: unknown, headers: Record<string, string> = {}) => new Request(`http://localhost${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost', host: 'localhost', ...headers }, body: JSON.stringify(body) });
/** A door is a fetch handler, or an app that has one. */
const ask = (door: any, req: Request): Promise<Response> => (typeof door === 'function' ? door(req) : door.fetch(req));
const studio = (c: any) => createStudioApi({
  reader: c.storage.runs, gnl: createStudioRunner(createGnl(c), c, { toJsonSchema: () => ({}) } as never),
  auth: { authenticate: () => ({ kind: 'operator', roles: ['admin'], id: 'op' }), authorize: () => ({ allow: true }), capabilities: () => ({ sso: false, rbac: false, audit: false, multiOrganization: false, users: false }) },
} as never);
const chatBody = { id: 'c1', messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'go' }] }] };

const LIVE_TEXT = ['text-delta', 'TEXT_MESSAGE_CONTENT', 'onText'];
/** A stream's events by name (the `event:` line, else the data's `type`), and all it said but the live text. */
const told = (events: Array<[string, unknown]>) => ({ events: events.map(([e]) => e), rest: JSON.stringify(events.filter(([e]) => !LIVE_TEXT.includes(e))) });
const stream = async (door: unknown, path: string, body: unknown) => {
  const text = await (await ask(door, post(path, body))).text();
  return told(text.split('\n\n').flatMap((frame): Array<[string, unknown]> => {
    const data = frame.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
    if (!data || data === '[DONE]') return [];
    const value = JSON.parse(data);
    return [[/^event: ?(.*)$/m.exec(frame)?.[1] ?? value.type, value]];
  }));
};

interface StreamDoor { name: string; error: string; finished: string; read: (c: any) => Promise<{ events: string[]; rest: string }> }
const STREAMS: StreamDoor[] = [
  { name: 'REST /stream', error: 'error', finished: 'done', read: (c) => stream(createRestApi(c, OPEN), '/agents/a/stream', { runId: 'x', prompt: 'p' }) },
  { name: 'Studio /stream', error: 'error', finished: 'done', read: (c) => stream(studio(c), '/agents/a/stream', { runId: 'x', prompt: 'p' }) },
  { name: 'AG-UI', error: 'RUN_ERROR', finished: 'RUN_FINISHED', read: (c) => stream(createAguiRoute(c, OPEN), '/agents/a/run', { runId: 'x', prompt: 'p' }) },
  { name: 'chat', error: 'error', finished: 'finish', read: (c) => stream(createChatRoute(c, OPEN), '/agents/a/chat', chatBody) },
  {
    name: 'client streamTo', error: 'onError', finished: 'onDone', read: async (c) => {
      const api = createRestApi(c, OPEN);
      const events: Array<[string, unknown]> = [];
      const on = (name: string) => (v: unknown) => { events.push([name, v]); };
      const client = new GnlClient({ baseUrl: 'http://localhost', fetch: ((u: string, i: RequestInit) => ask(api, new Request(u, i))) as never });
      await client.streamTo('a', { runId: 'x', prompt: 'p' }, { onText: on('onText'), onError: on('onError'), onDone: on('onDone') } as never);
      return told(events);
    },
  },
];

const step = (last: () => Turn) => (results: number): Turn => (results === 0 ? { say: 'looking', call: true } : last());
const declined = () => Object.assign(new Error('declined'), { name: 'DeclinedError' });
const gate = { name: 'gate', processOutput: () => { throw new ProcessorTripwire('blocked', 'gate'); } };
const FAILURES: ReadonlyArray<readonly [string, (results: number) => Turn, unknown[]]> = [
  ['its first model call fails', () => ({ fails: declined() }), []],
  ['its second model call fails', step(() => ({ fails: declined() })), []],
  ['the provider sends an error part', () => ({ say: RAW, errorPart: declined(), end: 'error' }), []],
  ["its call ends with finishReason 'error' and no error part", step(() => ({ say: RAW, end: 'error' })), []],
  ['its answer is cut', () => ({ say: RAW, end: 'cut' }), []],
  ['its step bound stops it while its model still asks', () => ({ say: RAW, call: true }), []],
  ['an output processor refuses the answer', () => ({ say: RAW }), [gate]],
  ['a per-step hook of a processor refuses it', () => ({ say: RAW }), [{ name: 'gate', processOutputStep: gate.processOutput }]],
];
const count = (events: string[], name: string) => events.filter((e) => e === name).length;

describe.each(STREAMS)('$name', (door) => {
  it.each(FAILURES)('a run that failed because %s: the error, once, and nothing after it', async (_why, script, processors) => {
    const { events, rest } = await door.read(world(script, processors));
    expect(count(events, door.error), events.join(' > ')).toBe(1);
    expect(events.at(-1)).toBe(door.error);
    expect(events).not.toContain(door.finished);
    expect(rest).not.toContain(SECRET);
  });

  it('a run its step bound stopped: the error names the limit', async () => {
    const { rest } = await door.read(world(() => ({ call: true })));
    expect(rest).toContain('reached its step bound (maxSteps: 6)');
  });

  it("an answer cut at the model's output limit: finished, and its ending says it was cut", async () => {
    const { events, rest } = await door.read(world(() => ({ say: 'HALF an ans', end: 'length' })));
    expect(events.at(-1)).toBe(door.finished);
    expect(events).not.toContain(door.error);
    expect(rest).toMatch(/"finishReason":"length"/);
  });

  it('a run that finished: its ending, once and last, and no error', async () => {
    const { events, rest } = await door.read(world(step(() => ({ say: RAW })), [{ name: 'redactor', processOutput: (o: any) => ({ ...o, text: CLEAN, messages: [{ role: 'assistant', content: CLEAN }] }) }]));
    expect(count(events, door.finished), events.join(' > ')).toBe(1);
    expect(events.at(-1)).toBe(door.finished);
    expect(events).not.toContain(door.error);
    expect(rest).not.toContain(SECRET);
  });
});

/** The doors that answer with the whole run: what each gives, as text. */
const ANSWERS: ReadonlyArray<readonly [string, (c: any) => Promise<string>]> = [
  ['REST /run', async (c) => (await ask(createRestApi(c, OPEN), post('/agents/a/run', { runId: 'x', prompt: 'p' }))).text()],
  ['Studio /run', async (c) => (await ask(studio(c), post('/agents/a/run', { runId: 'x', prompt: 'p' }))).text()],
  ['A2A message/send', async (c) => a2a(c).send()],
  ['A2A tasks/get', async (c) => { const p = a2a(c); await p.send(); return p.get(); }],
  ['Telegram', async (c) => {
    const sent: unknown[] = [];
    const fetch = async (_u: string, i: RequestInit) => { sent.push(JSON.parse(String(i.body))); return Response.json({ ok: true, result: { message_id: 1 } }); };
    const ch = telegramChannel(c, { botToken: '1:x', secretToken: 's_1', agent: 'a', chats: () => ({}), worker: false, workerOptions: { retryDelayMs: 0, maxAttempts: 1 }, apiUrl: 'https://tg.test', fetch } as never) as any;
    await ch.handle(post('/telegram', { update_id: 1, message: { message_id: 10, from: { id: 5 }, chat: { id: 77, type: 'private' }, text: 'go' } }, { 'x-telegram-bot-api-secret-token': 's_1' }));
    await ch.worker().drain();
    await ch.close();
    return JSON.stringify(sent);
  }],
  ['Slack', async (c) => {
    const sent: unknown[] = [];
    const fetch = async (url: string, i: RequestInit) => {
      if (String(url).endsWith('conversations.replies')) return Response.json({ ok: true, messages: [] });
      sent.push(JSON.parse(String(i.body)));
      return Response.json({ ok: true, ts: '1.000' });
    };
    const ch = slackChannel(c, { signingSecret: 'test-secret', botToken: 'test-bot', agent: 'a', workspaces: { T1: {} }, worker: false, workerOptions: { retryDelayMs: 0, maxAttempts: 1 }, apiUrl: 'https://slack.test/api', fetch } as never) as any;
    const body = { type: 'event_callback', team_id: 'T1', event_id: 'Ev1', event: { type: 'app_mention', user: 'U1', text: '<@UBOT> go', channel: 'C1', ts: '100.1' } };
    const at = String(Math.floor(Date.now() / 1000));
    await ch.handle(post('/slack', body, { 'x-slack-request-timestamp': at, 'x-slack-signature': `v0=${createHmac('sha256', 'test-secret').update(`v0:${at}:${JSON.stringify(body)}`).digest('hex')}` }));
    await ch.worker().drain();
    await ch.close();
    return JSON.stringify(sent);
  }],
];
const isChannel = (name: string) => name === 'Telegram' || name === 'Slack';
function a2a(c: any) {
  const serve = createA2AServer(c, OPEN);
  const rpc = async (method: string, params: unknown) => (await ask(serve, post('/agents/a', { jsonrpc: '2.0', id: 1, method, params }))).text();
  return { send: () => rpc('message/send', { message: { kind: 'message', role: 'user', messageId: 'm1', parts: [{ kind: 'text', text: 'go' }] } }), get: () => rpc('tasks/get', { id: 'a2a:m1' }) };
}

describe.each(ANSWERS)('%s', (name, answer) => {
  it('answers with what the output processors returned, and never with what they removed', async () => {
    const body = await answer(world(() => ({ say: RAW }), [{ name: 'redactor', processOutput: (o: any) => ({ ...o, text: CLEAN, messages: [{ role: 'assistant', content: CLEAN }] }) }]));
    expect(body).toContain(CLEAN);
    expect(body).not.toContain(SECRET);
  });

  it.each([['refuses the answer', gate], ['refuses it from its per-step hook', { name: 'gate', processOutputStep: gate.processOutput }]] as const)('an output processor %s: the caller is told of a failure and given no text', async (_what, processor) => {
    const body = await answer(world(() => ({ say: RAW }), [processor]));
    expect(body).not.toContain(SECRET);
    expect(body).not.toContain('write to');
    if (name === 'A2A tasks/get') expect(JSON.parse(body).result.status.state).toBe('failed');
    else if (name === 'A2A message/send') expect(JSON.parse(body).error.data).toMatchObject({ code: 'blocked_by_processor', status: 422 });
    else if (!isChannel(name)) expect(body).toContain('blocked');
  });

  it('a run its step bound stopped: the caller is told of the limit, and given no text as an answer', async () => {
    const c = world(() => ({ say: RAW, call: true }));
    const body = await answer(c);
    const journal = toJournal(c.storage.runs) as any;
    const run = (await journal.listRuns() as Array<{ runId: string }>).find((r) => !r.runId.startsWith('job:'))!; // a channel's job is listed beside its run
    expect(await readRunOutcome(journal, run.runId)).toMatchObject({ status: 'failed', errorName: 'RunLimitExceededError', errorCode: 'run_limit_exceeded' });
    if (isChannel(name)) { expect(body).toBe('[]'); return; } // a failed job: the person is sent no answer
    expect(body).not.toContain(SECRET);
    const told = JSON.parse(body);
    if (name === 'A2A tasks/get') expect(told.result.status.state).toBe('failed');
    else if (name === 'A2A message/send') { expect(told.result).toBeUndefined(); expect(told.error.message).toContain('reached its step bound (maxSteps: 6)'); }
    else expect(told).toMatchObject({ code: 'run_limit_exceeded', detail: { kind: 'maxSteps', value: 6, limit: 6 } });
  });

  it("an answer cut at the model's output limit is given, and said to be cut where the door has a place for it", async () => {
    const body = await answer(world(() => ({ say: 'HALF an ans', end: 'length' })));
    expect(body).toContain('HALF an ans');
    if (isChannel(name)) return; // a message to a person has no such field; the run's record has it
    const told = JSON.parse(body);
    if (name.startsWith('A2A')) expect(told.result).toMatchObject({ status: { state: 'completed' }, metadata: { finishReason: 'length' } });
    else expect(told.finishReason).toBe('length');
  });
});

describe("a limit's status over HTTP", () => {
  it.each([['REST', (c: any) => createRestApi(c, OPEN)], ['Studio', (c: any) => studio(c)]] as const)('%s /run answers 422 for a run its step bound stopped', async (_name, door) => {
    expect((await ask(door(world(() => ({ call: true }))), post('/agents/a/run', { runId: 'x', prompt: 'p' }))).status).toBe(422);
  });
});

describe('the client', () => {
  const clientOf = (c: any) => { const api = createRestApi(c, OPEN); return new GnlClient({ baseUrl: 'http://localhost', fetch: ((u: string, i: RequestInit) => ask(api, new Request(u, i))) as never }); };

  it.each(['length', 'stop'] as const)('run() and streamTo() give the finish reason: %s', async (end) => {
    const client = clientOf(world(() => ({ say: 'an answer', end })));
    expect(await client.run('a', { runId: 'x', prompt: 'p' })).toMatchObject({ text: 'an answer', finishReason: end });
    expect(await client.streamTo('a', { runId: 'y', prompt: 'p' }, {})).toEqual({ runId: 'y', finishReason: end });
  });
});

/** The tool that hands a task to an agent elsewhere, in both its modes, over the real servers. */
const REMOTES: ReadonlyArray<readonly [string, (c: any) => any]> = [
  ["createA2ATool, the server's own protocol", (c) => { const api = createRestApi(c, OPEN); return createA2ATool({ endpoint: 'http://localhost', agentName: 'a', fetchImpl: ((u: string, i: RequestInit) => ask(api, new Request(u, i))) as never }); }],
  ["createA2ATool, protocol 'a2a'", (c) => { const serve = createA2AServer(c, OPEN); return createA2ATool({ protocol: 'a2a', endpoint: 'http://localhost/agents/a', agentName: 'a', fetchImpl: ((u: string, i: RequestInit) => ask(serve, new Request(u, i))) as never }); }],
];
describe.each(REMOTES)('%s', (_name, remote) => {
  const call = (script: (results: number) => Turn) => remote(world(script)).execute({ task: 'go' }, { toolCallId: 't1', messages: [] });

  it("the remote's answer was cut: the calling model is told", async () => {
    expect(await call(() => ({ say: 'HALF an ans', end: 'length' }))).toMatchObject({ text: 'HALF an ans', finishReason: 'length' });
  });

  it('the remote answered in full: no finish reason', async () => {
    const r = await call(() => ({ say: 'THE ANSWER' }));
    expect(r.text).toBe('THE ANSWER');
    expect(r).not.toHaveProperty('finishReason');
  });

  it("the remote's step bound stopped it: the call fails with the limit, not with an empty answer", async () => {
    await expect(call(() => ({ call: true }))).rejects.toThrow(/step bound \(maxSteps: 6\)/);
  });
});

// ── Why it failed, or what it waits for ─────────────────────────────────────────────────────────────────────────────────────

const KEY = 'sk-live-not-a-real-key';
const hostBug = () => new Error(`db password=${KEY} refused`);
const refused401 = () => Object.assign(new Error(`Incorrect API key ${KEY}`), { name: 'AI_APICallError', statusCode: 401, url: `https://p.invalid/v1?key=${KEY}`, responseBody: `{"error":"bad key ${KEY}"}`, isRetryable: false });
const throwing = { name: 'broken', processOutput: () => { throw hostBug(); } };
/** A world whose tool did its work, or not: it threw after its body started. */
const inDoubt = () => {
  const c = world((n) => (n === 0 ? { call: true } : { say: 'no' }));
  c.agents.a.tools.look = { ...c.agents.a.tools.look, idempotent: false, sideEffect: true, execute: async () => { throw new Error(`gateway ${KEY} hung up`); } };
  return c;
};
/** A world whose run is undone (compensated) by an operator while its second model call works. */
const undone = () => {
  const c = world((n) => (n === 0 ? { call: true } : { say: 'on it', call: true }));
  const a = c.agents.a;
  a.tools.look = { ...a.tools.look, idempotent: false, sideEffect: true, compensate: async () => {} };
  const m = a.model;
  const undoFirst = (f: (o: any) => Promise<any>) => async (o: any) => {
    if (o.prompt.some((x: any) => x.role === 'tool')) {
      const journal = toJournal(c.storage.runs) as any;
      for (const r of await journal.listRuns() as Array<{ runId: string }>) await compensateRun(r.runId, { journal, tools: a.tools } as never);
    }
    return f(o);
  };
  a.model = { ...m, doGenerate: undoFirst(m.doGenerate), doStream: undoFirst(m.doStream) };
  return c;
};
const json = async (door: any, path: string, body?: unknown) => { const r = await ask(door, body === undefined ? new Request(`http://localhost${path}`) : post(path, body)); return { status: r.status, body: await r.json() as any }; };
const HTTP = [['REST', (c: any) => createRestApi(c, OPEN)], ['Studio', (c: any) => studio(c)]] as const;
/** What a stream's error said: its data, and for chat its `[code] text`. */
const errorTold = async (door: StreamDoor, c: any): Promise<any> => {
  const { rest } = await door.read(c);
  return (JSON.parse(rest) as Array<[string, any]>).find(([e]) => e === door.error)?.[1];
};

describe('a run whose own work failed is a 500 `run_failed`', () => {
  const FAILED: ReadonlyArray<readonly [string, () => any]> = [
    ['the model threw an error that is no provider\'s', () => world(() => ({ fails: hostBug() }))],
    ['an output processor threw', () => world(() => ({ say: 'x' }), [throwing])],
    ['a per-step hook of a processor threw', () => world(() => ({ say: 'x' }), [{ name: 'broken', processOutputStep: throwing.processOutput }])],
  ];
  it.each(HTTP.flatMap(([door, make]) => FAILED.map(([why, c]) => [door, why, make, c] as const)))('%s /run: %s', async (_door, _why, make, c) => {
    expect(await json(make(c()), '/agents/a/run', { runId: 'x', prompt: 'p' })).toMatchObject({ status: 500, body: { code: 'run_failed', resumable: true } });
  });

  it.each(STREAMS.filter((d) => d.name !== 'chat' && !d.name.startsWith('client')).flatMap((d) => FAILED.map(([why, c]) => [d.name, why, d, c] as const)))('%s: %s', async (_door, _why, door, c) => {
    expect(await errorTold(door, c())).toMatchObject({ code: 'run_failed' });
  });

  it('a chat is told that it failed, without the text of the host\'s error', async () => {
    expect(JSON.stringify(await errorTold(STREAMS.find((d) => d.name === 'chat')!, FAILED[0]![1]()))).not.toContain(KEY);
  });

  /** A workflow whose step fails once. */
  const flow = (work: () => Promise<unknown>) => {
    const ran: string[] = [];
    let broken = true;
    const c = { ...world(() => ({ say: 'x' })), workflows: { w: workflow().then(workflowStep('first', async () => { ran.push('first'); return 1; })).then(workflowStep('second', async () => { ran.push('second'); if (broken) await work(); return 2; })) } };
    return { c, ran, mend: () => { broken = false; } };
  };
  it.each(HTTP)('%s: a workflow step that throws; the same runId again repeats no finished step', async (_name, make) => {
    const { c, ran, mend } = flow(async () => { throw new Error('card declined'); });
    const door = make(c);
    expect(await json(door, '/workflows/w/run', { runId: 'w1', input: {} })).toMatchObject({ status: 500, body: { code: 'run_failed', error: 'card declined' } });
    expect(await json(door, '/workflows/w/run', { runId: 'w1', input: {} })).toMatchObject({ status: 500, body: { code: 'run_failed' } });
    mend();
    expect((await json(door, '/workflows/w/run', { runId: 'w1', input: {} })).status).toBe(200);
    expect(ran).toEqual(['first', 'second', 'second', 'second']);
  });

  it.each(HTTP)('%s: an agent run sent again under its runId after a 500 repeats no finished model step and no tool call', async (_name, make) => {
    let broken = true;
    const results: number[] = [];
    let bodies = 0;
    const c = world((n) => { results.push(n); return n === 0 ? { call: true } : broken ? { fails: hostBug() } : { say: 'done' }; });
    c.agents.a.tools = lookTool(() => { bodies++; });
    const door = make(c);
    expect((await json(door, '/agents/a/run', { runId: 'x', prompt: 'p' })).status).toBe(500);
    broken = false;
    expect(await json(door, '/agents/a/run', { runId: 'x', prompt: 'p' })).toMatchObject({ status: 200, body: { text: 'done' } });
    expect(results).toEqual([0, 1, 1]);
    expect(bodies).toBe(1);
  });

  it.each(HTTP)('%s: a malformed prompt is still the caller\'s 400', async (_name, make) => {
    const { status, body } = await json(make(world(() => ({ say: 'x' }))), '/agents/a/run', { runId: 'x', messages: [{ role: 'nobody', content: 5 }] });
    expect(status).toBe(400);
    expect(body.code).not.toBe('run_failed');
  });

  it.each(HTTP)('%s: an ending the store does not take is a 500 `run_ending_not_recorded`', async (_name, make) => {
    const c = world(() => ({ say: 'x' }));
    const { endings } = (await scopeOf(toJournal(c.storage.runs) as never, 'doors')).store as any;
    endings.completeRun = async () => { throw new Error('disk full'); };
    expect(await json(make(c), '/agents/a/run', { runId: 'x', prompt: 'p' })).toMatchObject({ status: 500, body: { code: 'run_ending_not_recorded' } });
  });

  it.each(HTTP)('%s: a run whose recorded limits are gone is a 500 `run_limits_unreadable`, and its model is not called', async (_name, make) => {
    let calls = 0;
    const c = world(() => { calls++; return { fails: hostBug() }; });
    const door = make(c);
    await json(door, '/agents/a/run', { runId: 'x', prompt: 'p' });
    const before = calls;
    const e = engineOf((await scopeOf(toJournal(c.storage.runs) as never, 'doors')).store as never) as any;
    await e.query(`UPDATE ${e.dialect.table('run_details')} SET ${LIMIT_COLUMNS.map(([col]: any) => `${e.dialect.id(col)} = NULL`).join(', ')} WHERE run_id = $1`, ['x']);
    expect(await json(door, '/agents/a/run', { runId: 'x', prompt: 'p' })).toMatchObject({ status: 500, body: { code: 'run_limits_unreadable' } });
    expect(calls).toBe(before);
  });
});

describe('a call whose effect is not known', () => {
  it.each(HTTP)('%s /run answers 409 `outcome_unknown`; the run is listed as running', async (_name, make) => {
    const c = inDoubt();
    const door = make(c);
    expect(await json(door, '/agents/a/run', { runId: 'x', prompt: 'p' })).toMatchObject({ status: 409, body: { code: 'outcome_unknown' } });
    const { body } = await json(door, '/runs');
    expect((body.items ?? body.runs ?? body).find((r: any) => r.runId === 'x')).toMatchObject({ status: 'running' });
  });

  it.each(STREAMS)('$name ends with the error `outcome_unknown`', async (door) => {
    const { events, rest } = await door.read(inDoubt());
    expect(events.at(-1)).toBe(door.error);
    expect(events).not.toContain(door.finished);
    if (door.name === 'chat') expect((await errorTold(door, inDoubt())).errorText).toMatch(/^\[outcome_unknown\] /);
    else if (door.name !== 'client streamTo') expect(JSON.parse(rest).find(([e]: [string]) => e === door.error)[1]).toMatchObject({ code: 'outcome_unknown' });
  });

  it('A2A: message/send and tasks/get give the same task, which asks the question and holds nothing of the error', async () => {
    const p = a2a(inDoubt());
    const [sent, got] = [JSON.parse(await p.send()), JSON.parse(await p.get())];
    expect(sent.result.status).toMatchObject({ state: 'input-required', message: { parts: [{ kind: 'text', text: expect.stringMatching(/^Outcome question for look: did its effect happen\?/) }, { kind: 'data' }] } });
    for (const t of [sent, got]) delete t.result.status.timestamp;
    expect(got.result).toEqual(sent.result);
    expect(JSON.stringify([sent, got])).not.toContain(KEY);
  });
});

describe('A2A tells why a task failed, with no text gnl did not write', () => {
  it.each<[string, () => any, string, number, string?]>([
    ['a provider that refused the key', () => world(() => ({ fails: refused401() })), 'upstream_unauthorized', 502, 'Incorrect API key'],
    ["the host's own error", () => world(() => ({ fails: hostBug() })), 'run_failed', 500, 'db password='],
    ['a processor that threw', () => world(() => ({ say: 'x' }), [throwing]), 'run_failed', 500, 'db password='],
    ['a step bound', () => world(() => ({ call: true })), 'run_limit_exceeded', 422],
    ['a run undone while it worked', undone, 'run_compensated', 409],
  ])('%s', async (_what, c, code, status, ours) => {
    const logged = vi.mocked(console.error);
    logged.mockClear();
    const p = a2a(c());
    const [sent, got] = [JSON.parse(await p.send()), JSON.parse(await p.get())];
    expect(sent.error).toMatchObject({ code: -32603, data: { code, status, runId: 'a2a:m1' } });
    if (code !== 'run_compensated') {
      expect(got.result.status.state).toBe('failed');
      expect(got.result.status.message.parts).toEqual([{ kind: 'text', text: sent.error.message }, { kind: 'data', data: { error: { code, status } } }]);
    }
    expect(JSON.stringify([sent, got])).not.toContain(KEY);
    if (ours) {
      // The operator has the error in the log, and the key it quotes is masked there as everywhere.
      const lines = logged.mock.calls.map((a) => a.map((x) => String((x as Error)?.message ?? x)).join(' '));
      expect(lines.filter((l) => l.includes(ours))).toHaveLength(1);
      expect(lines.join('\n')).not.toContain(KEY);
    }
  });
});

describe('a run undone (compensated) while it worked is `run_compensated`, 409', () => {
  it.each(STREAMS.filter((d) => !d.name.startsWith('client')))('$name: told in the stream, and so is a request that names it afterwards', async (door) => {
    const c = undone();
    const told = await errorTold(door, c);
    if (door.name === 'chat') expect(told.errorText).toMatch(/^\[run_compensated\] /);
    else expect(told).toMatchObject({ code: 'run_compensated' });
    for (const [, make] of HTTP) expect(await json(make(c), '/agents/a/run', { runId: door.name === 'chat' ? 'c1:u1' : 'x', prompt: door.name === 'chat' ? 'go' : 'p' })).toMatchObject({ status: 409, body: { code: 'run_compensated' } });
  });
});

describe('what the client is told beside the sentence', () => {
  const limited = () => ({ fails: Object.assign(new Error('slow down'), { name: 'AI_APICallError', statusCode: 429, responseHeaders: { 'retry-after': '7' }, isRetryable: false }) });
  const CASES: ReadonlyArray<readonly [string, () => any, { code: string; retryable: boolean; retryAfter?: number }]> = [
    ["the run's own failure", () => world(() => ({ fails: hostBug() })), { code: 'run_failed', retryable: true }],
    ['a provider that says when', () => world(limited), { code: 'upstream_rate_limited', retryable: true, retryAfter: 7 }],
    ['a step bound', () => world(() => ({ call: true })), { code: 'run_limit_exceeded', retryable: false }],
    ['a call whose effect is unknown', inDoubt, { code: 'outcome_unknown', retryable: false }],
    ['a run undone while it worked', undone, { code: 'run_compensated', retryable: false }],
  ];
  const clientOf = (c: any) => { const api = createRestApi(c, OPEN); return new GnlClient({ baseUrl: 'http://localhost', fetch: ((u: string, i: RequestInit) => ask(api, new Request(u, i))) as never }); };

  it.each(CASES)('streamTo, onError: %s', async (_what, c, want) => {
    const told: any[] = [];
    await clientOf(c()).streamTo('a', { prompt: 'p' }, { onError: (...a: unknown[]) => { told.push(a); } } as never);
    expect(told).toHaveLength(1);
    const [message, failure] = told[0];
    expect(failure).toBeInstanceOf(GnlRunError);
    expect(failure.message).toBe(message);
    expect({ code: failure.code, retryable: failure.retryable, ...('retryAfter' in failure ? { retryAfter: failure.retryAfter } : {}) }).toEqual(want);
    expect(failure.runId).toMatch(/./); // the run it was, though the caller named none
  });

  it.each(CASES)('run: %s', async (_what, c, want) => {
    const r = await clientOf(c()).run('a', { runId: 'x', prompt: 'p' }) as any;
    expect(r).toMatchObject({ code: want.code, runId: 'x' });
    expect('retryAfter' in r ? r.retryAfter : undefined).toBe(want.retryAfter);
    if (want.retryAfter === undefined) expect(r).not.toHaveProperty('retryAfter');
  });

  it('the run id the client was given is enough to go on: nothing finished is done twice', async () => {
    let broken = true;
    let bodies = 0;
    const c = world((n) => (n === 0 ? { call: true } : broken ? { fails: hostBug() } : { say: 'done' }));
    c.agents.a.tools = lookTool(() => { bodies++; });
    const client = clientOf(c);
    let failure: any;
    await client.streamTo('a', { prompt: 'p' }, { onError: (_m: string, f: unknown) => { failure = f; } } as never);
    broken = false;
    let text = '';
    await client.streamTo('a', { runId: failure.runId, prompt: 'p' }, { onText: (t: string) => { text += t; } } as never);
    expect(text).toContain('done');
    expect(bodies).toBe(1);
  });

  it('AG-UI: RUN_ERROR carries the run, and how and when to ask again', async () => {
    const agui = STREAMS.find((d) => d.name === 'AG-UI')!;
    expect(await errorTold(agui, world(limited))).toMatchObject({ code: 'upstream_rate_limited', runId: 'x', retry: 'same-runId', retryAfter: 7 });
    const own = await errorTold(agui, world(() => ({ fails: hostBug() })));
    expect(own).toMatchObject({ code: 'run_failed', resumable: true });
    expect(own).not.toHaveProperty('retryAfter');
  });
});
