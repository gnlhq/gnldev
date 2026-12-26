// The start's seat names the run it records an executor for by its store, ITS ORGANIZATION and its id. Two organizations (and the
// root) bound on ONE storage may each hold a run `r`: a launch of acme's `r` that also bears or admits globex's `r`, or the
// root's, must not write acme's executor on that other row. Acme's own run names it. SQLite, one storage, three scopes.
import { describe, expect, it, afterEach, beforeAll, vi } from 'vitest';
import { toJournal, withOrg, registerOrganizationOnStore, streamDurable, DetachedRuns, inMemoryLiveness, STAFF } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { birthIfMissing, admitIn } from '../src/run-identity.js';
import { scopeOf } from '../src/store-scope.js';
import { streamingModel, textOf } from './detached/models.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const c of closers.splice(0).reverse()) await c(); });

/** Every executor record of a run `r` on the storage, by the scope that holds it (the root reads all of them). */
async function holders(root: any): Promise<Record<string, string | null>> {
  const sc = await scopeOf(root, 'seat-test');
  const out: Record<string, string | null> = {};
  for (const r of await sc.store.reads.readExecutions({ via: sc.at.via })) if (r.runId === 'r') out[(r as { scope?: string }).scope ?? ''] = r.holderProcessId;
  return out;
}

async function scopes() {
  const storage = new SqliteStorage(':memory:');
  closers.push(() => storage.close());
  const root: any = toJournal(storage.runs);
  await registerOrganizationOnStore(root, 'acme');
  await registerOrganizationOnStore(root, 'globex');
  const acme: any = withOrg(root, 'acme');
  const globex: any = withOrg(root, 'globex');
  const runs = new DetachedRuns({ journal: acme, liveness: inMemoryLiveness('A'), sweepMs: 0, resume: () => { throw new Error('no takeover here'); } });
  closers.push(() => runs.close());
  const model = streamingModel({ words: ['ok '], gapMs: 0 });
  const launch = (inside: () => Promise<void>) => async (signal: AbortSignal) => {
    await inside();
    return streamDurable({ journal: acme, runId: 'r', model, prompt: 'go', caller: STAFF, abortSignal: signal } as never);
  };
  return { root, acme, globex, runs, launch };
}

describe('the seat of acme\'s start of `r`', () => {
  it('bears globex\'s and the root\'s `r` inside the launch: neither names acme\'s executor; acme\'s own does', async () => {
    const w = await scopes();
    await w.runs.start({ runId: 'r', launch: w.launch(async () => { await birthIfMissing(w.globex, 'r', STAFF, undefined); await birthIfMissing(w.root, 'r', STAFF, undefined); }) });
    const held = await holders(w.root);
    expect(held.acme, 'acme\'s run names its executor').toMatch(/^A:/);
    expect(held.globex ?? null, 'globex\'s run, born in the launch, names none').toBeNull();
    expect(held[''] ?? null, 'the root\'s run, born in the launch, names none').toBeNull();
    expect(textOf(await (async () => { const o: any[] = []; for await (const e of w.runs.follow({ runId: 'r' })) o.push(e); return o; })())).toBe('ok ');
  });

  it('admits globex\'s and the root\'s existing `r` inside the launch: neither is written with acme\'s executor', async () => {
    const w = await scopes();
    await birthIfMissing(w.globex, 'r', STAFF, undefined);
    await birthIfMissing(w.root, 'r', STAFF, undefined);
    await w.runs.start({ runId: 'r', launch: w.launch(async () => {
      await admitIn(w.globex, { runId: 'r', caller: STAFF, kind: 'agent' } as never);
      await admitIn(w.root, { runId: 'r', caller: STAFF, kind: 'agent' } as never);
    }) });
    const held = await holders(w.root);
    expect(held.acme).toMatch(/^A:/);
    expect(held.globex ?? null, 'globex\'s admitted run names no executor of acme\'s start').toBeNull();
    expect(held[''] ?? null, 'the root\'s admitted run names none').toBeNull();
  });
});
