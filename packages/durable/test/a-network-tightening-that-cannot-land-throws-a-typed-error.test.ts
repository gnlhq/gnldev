// K2-28 (decision K-2, round 6): when the network tightening write (`heldNetworkLimits`, K2-24) cannot land within
// its bounded retries — the run's `<runId>:input` record changes under every compare-and-set — it throws a TYPED gnl
// error with a stable code, not a bare `Error` (which carried no code and became a 500 with no page over REST).
//
// The code must be one the error-page check knows (`pnpm check:errors`, scripts/check-error-pages.mjs, reads the
// durable code maps), so it has a page under docs/errors/. The expected name, `limits_record_contended`, is the
// test writer's PROPOSAL: the implementer may rename it, with the product owner's approval, and change it here.
//
// Measured on f5757273 (k2-dogrulama-3.md Bilgi 4): the 65th failed attempt throws
// `new Error("…its record kept changing while its limits were being recorded")`: no class, no `code`.
//
// The seam: the store's own `putIfMatch` on the run's `:input` record answers `false` every time (what a record that
// another writer changes between every read and write looks like to the loop), the same wrapper shape the journal
// tests use (`putIfMatch: async () => false`). It is armed only for the re-entry; the control in the same test
// re-enters with the seam off and the tightening lands. Real store: a SQLite file.
import { describe, it, expect } from 'vitest';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGnl, toJournal,
  CALLER_CONFLICT_CODES, BLOCKED_ERROR_CODES, FINISHED_ERROR_CODES, UPSTREAM_ERROR_CODES, LIMIT_ERROR_CODES, RESERVED_ID_ERROR_CODES,
  REQUEST_ERROR_CODES, ADOPTION_ERROR_CODES, DRAIN_ERROR_CODES, APPROVAL_ERROR_CODES, VISIBILITY_ERROR_CODES } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { sealRequestContext } from '../src/registry.js';
import { SqliteStorage } from '../src/sqlite-storage.js';

/** The proposed code (see the header): the implementer may rename it with the product owner's approval. */
const PROPOSED_CODE = 'limits_record_contended';
const ERROR_PAGES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'docs', 'errors');
/** The durable code families `check:errors` reads (scripts/check-error-pages.mjs SOURCES): a code in one of them must have a page. */
const KNOWN_CODES = new Set<string>([CALLER_CONFLICT_CODES, BLOCKED_ERROR_CODES, FINISHED_ERROR_CODES, UPSTREAM_ERROR_CODES, LIMIT_ERROR_CODES,
  RESERVED_ID_ERROR_CODES, REQUEST_ERROR_CODES, ADOPTION_ERROR_CODES, DRAIN_ERROR_CODES, APPROVAL_ERROR_CODES, VISIBILITY_ERROR_CODES]
  .flatMap((m: Record<string, unknown>) => Object.values(m).filter((v): v is string => typeof v === 'string')));

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const RUN = 'r1';

describe('K2-28: a network tightening that cannot land throws a typed gnl error with a stable code', () => {
  it('putIfMatch on the run\'s :input record always false → a typed error whose code check:errors knows and has a page; the record unchanged, nothing ran; with the seam off the tightening lands', { timeout: 60_000 }, async () => {
    const storage: any = new SqliteStorage(join(mkdtempSync(join(tmpdir(), 'k2-contended-')), 'runs.db'));
    try {
      const seen = { routes: 0, member: 0 };
      const member: any = { specificationVersion: 'v4', provider: 'mock', modelId: 'member', supportedUrls: {}, doGenerate: async () => {
        seen.member++;
        return { content: [{ type: 'text', text: 'done' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] };
      } };
      const router: any = { specificationVersion: 'v4', provider: 'mock', modelId: 'router', supportedUrls: {}, doGenerate: async () => {
        seen.routes++;
        return { content: [{ type: 'text', text: JSON.stringify({ action: 'route', agent: 'm', task: 'member-task' }) }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] };
      } };
      // The seam (B3: a run's limits are the store's `run_details` columns, tightened by a compare-and-set on
      // `limits_version`, "write a run's limits"): the store's own `writeRunLimits`, answering `stale` for the run while
      // armed — what a record another writer changes between every read and write looks like to the loop.
      const journal = toJournal(storage.runs);
      const scope = await scopeOf(journal, 'k2-28');
      const real = scope.store.admission.writeRunLimits.bind(scope.store.admission);
      let armed = false;
      let refusedWrites = 0;
      (scope.store.admission as any).writeRunLimits = async (i: any) => {
        if (armed && i.runId === RUN) { refusedWrites++; return { outcome: 'stale' }; }
        return real(i);
      };
      const gnl: any = createGnl({ storage, agents: { m: { model: member, tools: {}, maxSteps: 2, description: 'member' } }, networks: { n: { router, agents: ['m'], maxIterations: 1 } } } as never);
      const enter = (limits: Record<string, unknown>) => gnl.runNetwork('n', { runId: RUN, task: 'go', limits, context: sealRequestContext({}, { resourceId: 'u1' }) });
      const limitsOf = async () => ((await scope.store.admission.readRunLimits({ ...scope.at, runId: RUN })) ?? null);

      await enter({ maxToolCalls: 6 });
      const born = await limitsOf();
      expect(born?.maxToolCalls, 'the network run is born with its limits recorded').toBe(6);
      const before = { ...seen };

      armed = true;
      let e: any;
      try { await enter({ maxToolCalls: 1 }); } catch (x) { e = x; }
      armed = false;
      const afterContended = { record: await limitsOf(), ran: { routes: seen.routes - before.routes, member: seen.member - before.member } };
      const code = typeof e?.code === 'string' ? e.code : undefined;
      const typed = {
        thrown: e instanceof Error,
        aClassOfItsOwn: e instanceof Error && e.constructor !== Error,
        hasCode: !!code,
        codeKnownToCheckErrors: !!code && KNOWN_CODES.has(code),
        hasErrorPage: !!code && existsSync(join(ERROR_PAGES, `${code}.md`)),
        code,
      };

      // Control: the same re-entry with the seam off lands the tightening.
      await enter({ maxToolCalls: 1 });
      const control = (await limitsOf())?.maxToolCalls;

      expect({ typed, refusedWrites: refusedWrites > 1 && refusedWrites <= 65, afterContended, control },
        `thrown: ${e?.name}: ${String(e?.message).slice(0, 200)} (code ${e?.code}); putIfMatch refused ${refusedWrites} times`).toEqual({
        typed: { thrown: true, aClassOfItsOwn: true, hasCode: true, codeKnownToCheckErrors: true, hasErrorPage: true, code: PROPOSED_CODE },
        refusedWrites: true,
        afterContended: { record: born, ran: { routes: 0, member: 0 } },
        control: 1,
      });
    } finally { await storage.close?.(); }
  });
});
