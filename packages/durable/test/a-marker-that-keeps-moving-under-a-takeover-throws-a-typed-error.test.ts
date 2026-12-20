// K-12 K12-40 D2 (after k12-dogrulama-7.md D2): an approval that stands for a seen holder takes its marker over (K12-39) and,
// when the compare-and-set keeps losing (the marker moved), reads it again — at most 16 rounds. Exhausting them stops the
// call before its body. Measured at 1cf45415: a bare `Error` ("the duplicate marker of 'pay' kept changing under this call
// …"), no class, no code, no page (durable-tool.ts, the dup claim and the cross-channel id claim).
//
// The ruling: a TYPED gnl error with its own stable code, `duplicate_marker_contended`, and a docs page — the pattern of
// `limits_record_contended` (K2-28): a class of its own, a `code`, the code in one of the durable code families that
// `pnpm check:errors` (scripts/check-error-pages.mjs) reads, so the page is required by the check.
//
// The seam (fixtures/k12-success-beside-live-worker.ts `takeoverLost`): in B's process, every compare-and-set that would take
// the marker ('dup') or the cross-channel id ('xid') over from another call answers false — what a marker another writer
// moves between every read and write looks like to the loop. Nothing else is changed. The control builds the same world
// again and approves B without the seam: the takeover lands and B runs once.
//
// The scenario (real processes; SQLite always, Postgres with GNL_PG_URL, MySQL with GNL_MYSQL_URL; `suspend` without the
// semantic layer): A dies in its body (SIGKILL), B is asked naming A and approved.
//   dup   the tool declares no business identity: the conversation's duplicate marker is the takeover that loses.
//   xid   the tool declares one: the marker is taken over, the cross-channel id's takeover loses.
// Where the error surfaces is the engine's choice: at 1cf45415 the run hands it to the model as the tool's error (the run
// completes); it could also be thrown out of the run or kept on the call's failed record. The cell reads all three (the
// worker's `stepErrors`, the thrown error, `toolErrors`) and asserts the code on whichever carries it.
import { describe, it, expect, afterAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CALLER_CONFLICT_CODES, BLOCKED_ERROR_CODES, FINISHED_ERROR_CODES, UPSTREAM_ERROR_CODES, LIMIT_ERROR_CODES, RESERVED_ID_ERROR_CODES,
  REQUEST_ERROR_CODES, ADOPTION_ERROR_CODES, DRAIN_ERROR_CODES, APPROVAL_ERROR_CODES, VISIBILITY_ERROR_CODES } from '../src/index.js';
import { runProcess } from './outcome-unknown/harness.js';
import { KINDS, skipKind, orderWorld, effectRuns, qidOf, briefR, runOrderCleanups, type OWorld } from './semantic-in-doubt/order-harness.js';

afterAll(runOrderCleanups, 120_000);
const here = dirname(fileURLToPath(import.meta.url));
const WORKER = join(here, 'fixtures', 'k12-success-beside-live-worker.ts');
const CODE = 'duplicate_marker_contended';
const ERROR_PAGES = join(here, '..', '..', '..', 'docs', 'errors');
/** The durable code families `check:errors` reads (scripts/check-error-pages.mjs SOURCES): a code in one of them must have a page. */
const KNOWN_CODES = new Set<string>([CALLER_CONFLICT_CODES, BLOCKED_ERROR_CODES, FINISHED_ERROR_CODES, UPSTREAM_ERROR_CODES, LIMIT_ERROR_CODES,
  RESERVED_ID_ERROR_CODES, REQUEST_ERROR_CODES, ADOPTION_ERROR_CODES, DRAIN_ERROR_CODES, APPROVAL_ERROR_CODES, VISIBILITY_ERROR_CODES]
  .flatMap((m: Record<string, unknown>) => Object.values(m).filter((v): v is string => typeof v === 'string')));
const T = { timeout: 600_000 };
const THREAD = 'th-k1240d2';
let seq = 0;
function wturn(w: OWorld, o: Record<string, unknown>, timeoutMs = 120_000) {
  const result = join(w.dir, `d2-${seq++}.json`);
  return runProcess(WORKER, { store: w.kind, db: w.db, effects: w.effectsFile, result, trace: join(w.dir, 'trace.log'), threadId: THREAD, resourceId: 'u-k1240d2', channel: 'chat', policy: 'suspend-nosem', ref: 'order 42', ...o }, result, timeoutMs);
}
const count = (w: OWorld, id: string) => effectRuns(w).filter((r) => r === id).length;
const traceOf = (w: OWorld) => (existsSync(join(w.dir, 'trace.log')) ? readFileSync(join(w.dir, 'trace.log'), 'utf8').trim().split('\n') : []);

/** A dead in its body; B asked naming A. Returns B's question id. */
async function overDeadA(w: OWorld, ex: Record<string, unknown>): Promise<string> {
  const a: any = await wturn(w, { ...ex, runId: 'A', body: 'die-after-effect' });
  expect(a.signal, `setup: A died in its body: ${briefR(a)}`).toBe('SIGKILL');
  const b: any = await wturn(w, { ...ex, runId: 'B', body: 'ok' });
  expect(qidOf(b), `setup: B is asked over dead A: ${briefR(b)}`).toBeTruthy();
  return qidOf(b)!;
}

describe('K12-40 D2: the page of the code', () => {
  it(`docs/errors/${CODE}.md exists, and the code is in a durable code family check:errors reads`, () => {
    expect(existsSync(join(ERROR_PAGES, `${CODE}.md`)), `no page docs/errors/${CODE}.md`).toBe(true);
    expect(KNOWN_CODES.has(CODE), `'${CODE}' is in no durable code family (check:errors would not require its page)`).toBe(true);
  });
});

for (const kind of KINDS) {
  describe.skipIf(skipKind(kind))(`K12-40 D2: a marker that keeps moving under a takeover throws a typed error (${kind})`, () => {
    for (const site of ['dup', 'xid'] as const) {
      const ex = site === 'dup' ? { noIdentity: true } : {};
      it(`${site}: every takeover compare-and-set lost → B does not run; a typed error with code '${CODE}'; control without the seam: B runs once`, T, async () => {
        const w = await orderWorld(kind);
        const qb = await overDeadA(w, ex);
        const r: any = await wturn(w, { ...ex, runId: 'B', body: 'ok', start: false, approvals: { [qb]: true }, takeoverLost: site });
        const refused = traceOf(w).filter((l) => l.startsWith('B refused')).length;
        const res = r.result ?? {};
        const errs: Array<Record<string, unknown>> = [
          ...(res.ok === false ? [{ where: 'thrown', name: res.name, code: res.code, cls: res.cls, message: res.message }] : []),
          ...((res.stepErrors ?? []) as Array<Record<string, unknown>>).map((e) => ({ where: 'step', ...e })),
          ...((res.toolErrors ?? []) as Array<Record<string, unknown>>).map((e) => ({ where: 'record', ...e })),
        ];
        const log = `refused takeovers=${refused} effects=${effectRuns(w).join(',')} result=${briefR(r)}`;
        console.log(`[${kind}] D2 ${site}: ${log}`);
        expect(refused, `setup: the seam refused the takeover rounds:\n${log}`).toBeGreaterThanOrEqual(16);
        expect(count(w, 'B'), `B's body ran although its takeover never landed:\n${log}`).toBe(0);
        const coded = errs.find((e) => e.code === CODE);
        expect(coded, `K12-40 D2: no error with code '${CODE}' (thrown or recorded):\n${log}`).toBeDefined();
        expect(coded!.where === 'record' ? coded!.name : coded!.cls, `the error is a gnl class of its own, not a bare Error:\n${log}`).not.toBe('Error');
        expect(String(coded!.message), `the message still says the call did not run:\n${log}`).toMatch(/did not run|not run/i);

        // Control: the same world built again, B approved without the seam — the takeover lands and B runs once.
        const w2 = await orderWorld(kind);
        const qb2 = await overDeadA(w2, ex);
        const c: any = await wturn(w2, { ...ex, runId: 'B', body: 'ok', start: false, approvals: { [qb2]: true } });
        expect(count(w2, 'B'), `control: B's approval over dead A runs B once: ${briefR(c)}`).toBe(1);
      });
    }
  });
}
