// GET /retention/orphans — the read-only half of the orphan report.
//
// The happy path is already covered by the cross-org conformance suite (acme sees its own orphan,
// globex does not). What that suite cannot reach is the two failure branches, and they are the ones
// that decide whether this endpoint can be trusted as a diagnostic:
//
//   501  the reader has no store port → the question cannot be asked at all
//   500  the scan threw → the question was asked and did not come back
//
// Both exist because the alternative is the defect this whole field was added to remove: answering
// `count: 0` to a question that was never answered. "There is none" and "I could not look" must not
// arrive in the same shape, or the number is worse than no number — it reads as reassurance.
import { describe, it, expect, vi } from 'vitest';
import { stepCountIs } from 'ai';
import { InMemoryStorage, toJournal } from '@gnldev/durable';
import { runDurable } from '../../durable/src/run.js';
import { scopeOf } from '../../durable/src/store-scope.js';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from '../../durable/test/mock.js';
import { dropThreadRow, threadStateOnStore } from '../../durable/test/store-side-rows.js';
import { createStudioApi } from '../src/server.js';
import { call } from './call.js';

// ONE copy of durable: the journal this file makes, the helpers that seed it and the code under test that reads it
// share one store link, so `@gnldev/durable` is the source copy for the whole module graph of this file.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

const fakeEmbed = async (texts: string[]): Promise<number[][]> =>
  texts.map((t) => {
    let h = 0;
    for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) >>> 0;
    const v = new Array(32).fill(0); v[h % 32] = 1; v[(h >> 5) % 32] += 0.5; return v;
  });
const tools = { createRecord: { sideEffect: true, semanticIdentity: { keys: ['sku'] }, execute: async () => ({ ok: 1 }) } };

/**
 * Thread state with no thread row, as the engine and a lost row leave it: a run on thread `threadId` writes its dup
 * marker and semantic record on the store, then the thread's row is dropped. Asserted to be there before the route is asked.
 */
async function orphanThread(journal: any, runId: string, threadId: string): Promise<void> {
  await runDurable({
    runId, journal, stopWhen: stepCountIs(6), prompt: 'x', threadId,
    limits: { sideEffectDuplicates: { action: 'suspend', scope: 'thread', semantic: { embed: fakeEmbed, embedModelId: 'ret' } } },
    tools,
    model: createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('createRecord', 'c1', { sku: `pay-${threadId}` }) : finalTextResult('ok'))),
  } as any);
  expect((await threadStateOnStore(journal, threadId)).rows, `thread ${threadId} holds state on the store`).toBeGreaterThan(0);
  await dropThreadRow(journal, threadId);
}

const newJournal = (): any => toJournal(new InMemoryStorage().runs);

/** A reader with no store port at all — a bare custom reader, which the port allows (read-only to Studio). */
function readerWithoutStorePort() {
  return { listRuns: async () => [], readRun: async () => [] } as never;
}

describe('GET /retention/orphans — the branches the happy path cannot reach', () => {
  it('answers with a count when the scan succeeds', async () => {
    const journal = newJournal();
    await orphanThread(journal, 'r-orphan', 'th-orphan');
    const api = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await call(api, '/retention/orphans');
    expect(res.status).toBe(200);
    const body = await res.json() as { count: number; threadIds: string[]; unrecognisedKeys: string[] };
    expect(body).toEqual({ count: 1, threadIds: ['th-orphan'], unrecognisedKeys: [] });
  });

  it('501 when the reader has no store — not a zero count', async () => {
    const api = createStudioApi({ allowOpenAccess: true, reader: readerWithoutStorePort() });
    const res = await call(api, '/retention/orphans');
    expect(res.status).toBe(501);
    const body = await res.json() as { error?: string; count?: number };
    // CHANGELOG: "a reader without a port is read-only (the purge, retention, orphan, scheduler and workflow-run routes
    // answer 501 "requires a store")".
    expect(body.error).toMatch(/requires a store/);
    // The assertion that carries the point: no count field at all. A `0` here would be indistinguishable
    // from a clean deployment, on a reader that is structurally unable to answer.
    expect(body.count).toBeUndefined();
  });

  it('500 when the scan throws — not a zero count', async () => {
    const journal = newJournal();
    await orphanThread(journal, 'r-orphan', 'th-orphan');
    // The store's thread listing fails mid-scan (the connection drops): the question was asked and did not come back.
    const sc = await scopeOf(journal, 'scan');
    vi.spyOn(sc.store.memory, 'listAllThreads').mockRejectedValue(new Error('connection reset'));
    const api = createStudioApi({ allowOpenAccess: true, reader: journal });
    const res = await call(api, '/retention/orphans');
    expect(res.status).toBe(500);
    const body = await res.json() as { error?: string; count?: number };
    expect(body.error).toMatch(/could not scan/);
    expect(body.count, 'a failed scan reported itself as "no orphans"').toBeUndefined();
  });

  it('carries `unrecognisedKeys` apart from the orphan count, and it is always empty', async () => {
    // Two different unknowns used to be reported apart, since summing them made both unactionable: state whose owner
    // is gone, and state written under a family this build cannot parse. CHANGELOG: "`listOrphanThreadState().unrecognisedKeys`
    // is always empty (the store keeps no `xthr:` key to leave unread)." So the count is the orphans alone, and the
    // field is present and empty beside it.
    const journal = newJournal();
    await orphanThread(journal, 'r-a', 'th-orphan-a');
    await orphanThread(journal, 'r-b', 'th-orphan-b');
    const api = createStudioApi({ allowOpenAccess: true, reader: journal });
    const body = await (await call(api, '/retention/orphans')).json() as
      { count: number; threadIds: string[]; unrecognisedKeys: string[] };
    expect(body.count).toBe(2);
    expect([...body.threadIds].sort()).toEqual(['th-orphan-a', 'th-orphan-b']);
    expect(body.unrecognisedKeys).toEqual([]);
  });
});
