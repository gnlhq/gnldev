// AO3 (K-1 round 13): a store that cannot offer process liveness — behind a transaction-mode pooler (the store refuses
// its liveness session there: a-transaction-pooler-is-refused-at-open.test.ts), or none at all — is the documented
// "no liveness" case: the settlers judge as without liveness and do NOT throw.
//
// No transaction-mode pooler runs in this repo's test setup (GNL_PG_TXPOOL_URL is unset here), so the pooler case is
// the store's own answer behind one: the store's `processLiveness()` (on the PostgresStorage and on its `runs`, where
// the settlers find it) rejects with the store's own refusal, `TransactionPoolerError` — what PostgresStorage throws
// there (a-transaction-pooler-is-refused-at-open.test.ts). The "none at all" case: the store has no `processLiveness`. In both, run A's side-effecting call died inside its body
// (claim TTL 2 s; real process, real Postgres) and is listed by a reader without liveness; then each settler answers:
//   declareInDoubtNotDone → true;  declareInDoubtDone → true;  recoverInDoubt (recover() says "not done") → 'not-happened'.
// None throws. (`gnl pending` on such a store: packages/cli/test/gnl-pending-not-done-asks-to-confirm.test.ts.)
// PROPOSED SURFACE: none.
import { describe, it, expect, afterAll } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PG, freshDb, cleanupAll, runProcess, textOf, type Db } from './call-record-truth/harness.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { pendingWork, declareInDoubtDone, declareInDoubtNotDone, recoverInDoubt, TransactionPoolerError } from '../src/index.js';

afterAll(cleanupAll);
const here = dirname(fileURLToPath(import.meta.url));
const HOLDER = join(here, 'fixtures', 'a-holder-cut-off-from-the-store-worker.ts');
type Kind = 'pooler' | 'none';
type Op = 'not-done' | 'done' | 'recover';

async function inDoubtCall(db: Db): Promise<void> {
  const result = join(db.dir, 'a.json');
  const a = await runProcess(HOLDER, { db: db.url, runId: 'A', threadId: 'th-ao3', resourceId: 'u-ao3', ref: 'F-9', layer: 'none', decl: 'side', claimTtlMs: 2000, noLiveness: true, start: true, body: 'crash', result }, result);
  if (a.signal !== 'SIGKILL') throw new Error(`setup: A was meant to die in its body: ${a.stderr.slice(-300)}`);
  await new Promise((r) => setTimeout(r, 3500));
}
/** The store with no liveness to offer: its `processLiveness` refuses as behind a pooler, or is absent. */
function journalOf(storage: any, kind: Kind): any {
  const refuse = kind === 'none' ? undefined : () => Promise.reject(new TransactionPoolerError());
  storage.processLiveness = refuse;
  Object.defineProperty(storage.runs, 'processLiveness', { value: refuse, enumerable: false, configurable: true });
  return storage.runs;
}

describe.skipIf(!PG)('AO3 · a store with no liveness to offer is answered as without liveness; no settler throws', () => {
  for (const kind of ['pooler', 'none'] as const) {
    for (const op of ['not-done', 'done', 'recover'] as const) {
      it(`${kind === 'pooler' ? 'liveness refused (a transaction-mode pooler)' : 'no liveness at all'}: ${op} does not throw and is taken`, { timeout: 120_000 }, async () => {
        const db = freshDb(`ao3-${kind}-${op}`);
        await inDoubtCall(db);
        const storage: any = new PostgresStorage({ connectionString: db.url });
        storage.pool?.on?.('error', () => {});
        let got: string;
        try {
          const j = journalOf(storage, kind);
          const item = (await pendingWork(j)).inDoubt.find((c: any) => c.runId === 'A');
          if (!item) throw new Error('setup: the dead call is not listed');
          got = op === 'not-done' ? String(await declareInDoubtNotDone(j, item, { by: 'operator' }))
            : op === 'done' ? String(await declareInDoubtDone(j, item, { by: 'operator' }))
              : String(await recoverInDoubt(j, item, { recover: async () => ({ done: false }) } as any));
        } catch (e: any) { got = `threw ${e?.name}: ${String(e?.message).slice(0, 200)}`; } finally { await storage.close?.().catch(() => {}); }
        console.log(`[t13-ao3] ${kind}/${op} -> ${textOf(got)}`);
        expect(got, 'AO3: judged as without liveness — the answer is taken, nothing throws').toBe(op === 'recover' ? 'not-happened' : 'true');
      });
    }
  }
});
