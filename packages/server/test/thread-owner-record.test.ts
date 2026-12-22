// A thread belongs to whoever opened it, and stays theirs: not re-derived from whichever runs happen
// to be left, so neither a second user's run on it, nor a retention sweep of the owner's runs, nor the
// second user's account deletion can move it. Every door asks the same record.
import { describe, it, expect, vi } from 'vitest';
import { InMemoryStorage, BasicMemory, purgeResource, sweepRuns, subjectRuns, toJournal } from '@gnldev/durable';
import { scopeOf } from '../../durable/src/store-scope.js';
import { engineOf } from '../../durable/src/store/port.js';
import type { SqlEngine } from '../../durable/src/store/sql-dialect/dialect.js';
import { workflow, step } from '@gnldev/workflow';
import { createRestApi } from '../src/index.js';

// ONE copy of durable: the store link a journal carries is the source copy's, so `@gnldev/durable` is the source copy for
// the whole module graph of this file (the helpers above read the same store the engine writes).
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

const model = {
  specificationVersion: 'v4' as const, provider: 'm', modelId: 'm', supportedUrls: {},
  doGenerate: async () => ({
    content: [{ type: 'text' as const, text: 'ok' }],
    finishReason: { unified: 'stop' as const, raw: 'stop' },
    usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
    warnings: [],
  }),
};
const PRINCIPALS: Record<string, unknown> = {
  ayse: { kind: 'subject', id: 'u-ayse', roles: ['admin'] },
  mallory: { kind: 'subject', id: 'u-mallory', roles: ['admin'] },
  ops: { kind: 'operator', id: 'ops', roles: ['admin'] },
};
const auth = {
  authenticate: (req: Request) => PRINCIPALS[req.headers.get('authorization')?.replace('Bearer ', '') ?? ''] ?? null,
  authorize: () => ({ allow: true }),
};
function makeApi() {
  const storage = new InMemoryStorage();
  const memory = new BasicMemory(storage.runs);
  const api = createRestApi(
    { storage, memory, agents: { a: { model } }, workflows: { w: workflow<string>().then(step('s', async () => 'x')) } } as never,
    { auth: auth as never, protectionsBanner: false },
  );
  const call = (who: string, path: string, body?: unknown) => api(new Request(`http://x${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${who}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  return { call, storage, memory };
}
const refused = (s: number) => s === 403 || s === 404;
const PIN = 'my PIN is 4417';

async function ayseOpens() {
  const t = makeApi();
  expect((await t.call('ayse', '/agents/a/run', { runId: 'r-ayse', prompt: PIN, threadId: 't-ayse' })).status).toBe(200);
  return t;
}

describe('a thread\'s owner is recorded, not re-derived', () => {
  it('the workflow door refuses another user\'s thread, like the agent door', async () => {
    const { call } = await ayseOpens();
    const wf = await call('mallory', '/workflows/w/run', { runId: 'wf-m', threadId: 't-ayse', input: 'x' });
    expect(refused(wf.status), `workflow door ${wf.status}`).toBe(true);
    const mine = await call('ayse', '/threads/t-ayse/messages');
    expect(mine.status).toBe(200);
    expect(JSON.stringify(await mine.json())).toContain('4417');
    expect((await call('ayse', '/agents/a/run', { runId: 'r-ayse-2', prompt: 'again', threadId: 't-ayse' })).status).toBe(200);
  });

  it('after the owner\'s runs are swept, the thread is still hers — nobody else claims it', async () => {
    const { call, storage } = await ayseOpens();
    const swept = await sweepRuns(toJournal(storage.runs) as never, { olderThanMs: 0, now: Date.now() + 10_000 } as never);
    expect(swept.purged).toContain('r-ayse');
    expect(await subjectRuns(storage, 'u-ayse'), 'her runs are gone; the thread is what is left').toEqual([]);
    const m = await call('mallory', '/agents/a/run', { runId: 'r-m', prompt: 'what did I say?', threadId: 't-ayse' });
    expect(refused(m.status), `mallory run ${m.status}`).toBe(true);
    const read = await call('mallory', '/threads/t-ayse/messages');
    expect(read.status).toBe(404);
    expect(await read.text()).not.toContain('4417');
    // And it is still HERS, not merely nobody's: she reads it and carries on.
    const mine = await call('ayse', '/threads/t-ayse/messages');
    expect(mine.status).toBe(200);
    expect(JSON.stringify(await mine.json())).toContain('4417');
    expect((await call('ayse', '/agents/a/run', { runId: 'r-ayse-3', prompt: 'still me', threadId: 't-ayse' })).status).toBe(200);
  });

  it('deleting another user\'s account deletes none of her messages', async () => {
    const { call, storage } = await ayseOpens();
    // A stray run of mallory's on her thread — the shape an older release let through (the door refuses it now, so the
    // run is bound to the thread on the store itself, as that release's row would have been).
    expect((await call('mallory', '/agents/a/run', { runId: 'r-stray', prompt: 'mine', threadId: 't-mallory' })).status).toBe(200);
    const s = await scopeOf(toJournal(storage.runs), 'test');
    const e = engineOf(s.store) as SqlEngine;
    await e.query(`UPDATE ${e.dialect.table('runs')} SET thread_id = $1 WHERE org_id = $2 AND run_id = $3`, ['t-ayse', s.at.orgId ?? '', 'r-stray']);
    expect((await subjectRuns(storage, 'u-mallory')).map((r: any) => r.runId)).toContain('r-stray');

    const removed = await purgeResource(toJournal(storage.runs) as never, 'u-mallory');
    expect(removed, 'the stray run itself is erased').toBeGreaterThan(0);
    expect(await subjectRuns(storage, 'u-mallory')).toEqual([]);
    const mine = await call('ayse', '/threads/t-ayse/messages');
    expect(mine.status, 'her thread is still there').toBe(200);
    expect(JSON.stringify(await mine.json()), 'her messages are still there').toContain('4417');
  });

  it('a thread that exists with no owner is staff\'s: an end user neither writes to it nor reads it', async () => {
    const { call } = makeApi();
    expect((await call('ops', '/agents/a/run', { runId: 'r-ops', prompt: 'OPS-NOTE', threadId: 't-ops' })).status).toBe(200);
    expect(refused((await call('ayse', '/agents/a/run', { runId: 'r-a', prompt: 'hi', threadId: 't-ops' })).status)).toBe(true);
    expect((await call('ayse', '/threads/t-ops/messages')).status).toBe(404);
    expect((await call('ops', '/agents/a/run', { runId: 'r-ops-2', prompt: 'more', threadId: 't-ops' })).status).toBe(200);
  });

  it('an old thread with messages and no owner anywhere is staff\'s, not the next caller\'s', async () => {
    // What a thread opened before owner records looks like once retention took its runs.
    // (On the store: a thread born by a plain append, with no row before it, is staff-owned.)
    const { call, memory } = makeApi();
    await memory.append('t-old', [{ role: 'user', content: 'OLD-SECRET' }]);
    expect(refused((await call('ayse', '/agents/a/run', { runId: 'r-a', prompt: 'hi', threadId: 't-old' })).status)).toBe(true);
    const read = await call('ayse', '/threads/t-old/messages');
    expect(read.status).toBe(404);
    expect(await read.text()).not.toContain('OLD-SECRET');
  });

  it('a brand-new thread is the first caller\'s', async () => {
    const { call } = makeApi();
    expect((await call('mallory', '/agents/a/run', { runId: 'r-m', prompt: 'hi', threadId: 't-new' })).status).toBe(200);
    expect((await call('mallory', '/threads/t-new/messages')).status).toBe(200);
    expect((await call('ayse', '/threads/t-new/messages')).status).toBe(404);
  });
});
