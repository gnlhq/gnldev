// K2-27 (decision K-2, round 6): K2-26's plain-data rule one level down. Inside `limits.sideEffectDuplicates`,
// `byClass`, every spec in it and `default` must each be a plain object (prototype `Object.prototype` or `null`)
// whose values are all OWN DATA properties. Anything else is refused with `InvalidLimitsError` (`invalid_limits`) at
// every entry that takes a run's limits — `createGnl({ limits })`, `gnl.run`, `runDurable`, `resumeRun`,
// `createAgentTool({ limits })`, `gnl.runNetwork` — and nothing is written.
//
// Measured on f5757273 (k2-dogrulama-3.md D1): only `limits`, `limits.loopDetection` and `limits.sideEffectDuplicates`
// were held to the rule. `byClass` is walked with `Object.entries` (own keys only), so an inherited class was never
// validated — even one with an action that does not exist; the record writer copied own fields only and wrote
// `{"byClass":{}}`; the engine reads `byClass[effectClass]` through the prototype. The same object gave two
// protections: `runDurable` enforced the given object (block), `gnl.run` the record (the default, suspend).
//
// The legitimate shapes stay accepted, are recorded as given, and the recorded policy is the one enforced: an object
// literal, `JSON.parse`, `Object.create(null)` with own data properties, `Object.freeze`, `structuredClone`, spread.
// Real stores: a SQLite file for every cell; the end-to-end cell also on Postgres (GNL_PG_URL).
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { tool, stepCountIs } from 'ai';
import { createAgentTool, createGnl, gnlTool, runDurable, resumeRun, toJournal, limitValueProblem, STAFF } from '../src/index.js';
import { runOwnerOf } from '../src/run-identity.js';
import { scopeOf } from '../src/store-scope.js';
import { sealRequestContext } from '../src/registry.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { createDatabaseSync, dropDatabaseSync } from '../../../test/support/pg-admin.js';
import { isInvalidLimits, describeErr } from './fixtures/run-limits-invalid-values.js';

const PG = process.env.GNL_PG_URL;
const dbs: string[] = [];
afterAll(() => { dbs.forEach(dropDatabaseSync); });
const sqlite = () => new SqliteStorage(join(mkdtempSync(join(tmpdir(), 'k2-dup-plain-')), 'runs.db'));
const postgres = () => { const n = `k2dupplain_${process.pid}_${Date.now().toString(36)}_${dbs.length}`; dbs.push(n); return new PostgresStorage({ connectionString: createDatabaseSync(n) }); };
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const step = (prompt: any[]) => (prompt ?? []).filter((m: any) => m?.role === 'tool').length;
const errorOf = async (f: () => unknown) => { try { await f(); return undefined; } catch (x) { return x; } };
// A run's birth and limits are the store's (B3): the owner record rebuilt from the `runs`/`run_details` columns is what
// `:input` was, and the run's limit columns are what `cfg:limits` was. `undefined` when the run was never born.
const recordOf = async (j: any, runId: string): Promise<any> => {
  const o = await runOwnerOf(j, runId);
  return o.state === 'owned' ? o.record : undefined;
};
const limitsOf = async (j: any, runId: string) => {
  const s = await scopeOf(j, 'a-duplicate-policy');
  return s.store.admission.readRunLimits({ ...s.at, runId });
};

/**
 * A run whose model asks for the SAME side-effecting call (`work`, effect class `external-api`) every step, after a
 * first `gate` step when `gated` (it waits for a person's approval: an existing run a resume can reach). The duplicate
 * policy decides what the second identical call does: `block` ends the run (1 effect, no interrupt); the default for
 * the class, `suspend`, parks it (1 effect, 1 interrupt).
 */
function rig(storage: any, gated = false) {
  const seen = { work: 0 };
  const model: any = { specificationVersion: 'v4', provider: 'mock', modelId: 'm', supportedUrls: {}, doGenerate: async ({ prompt }: any) => {
    const d = step(prompt);
    const c = gated && d === 0 ? { id: 'g0', name: 'gate', input: {} } : { id: `w${d}`, name: 'work', input: { n: 1 } };
    return { content: [{ type: 'tool-call', toolCallId: c.id, toolName: c.name, input: JSON.stringify(c.input) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] };
  } };
  const router: any = { specificationVersion: 'v4', provider: 'mock', modelId: 'router', supportedUrls: {}, doGenerate: async () => ({
    content: [{ type: 'text', text: JSON.stringify({ action: 'route', agent: 'm', task: 'member-task' }) }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [],
  }) };
  const gate = gnlTool(tool({ description: 'gate', inputSchema: z.object({}), execute: async () => ({ ok: true }) }), { confirm: () => true } as any);
  const work = gnlTool(tool({ description: 'work', inputSchema: z.object({ n: z.number() }), execute: async () => { seen.work++; return { ok: true }; } }),
    { sideEffect: true, effectClass: 'external-api', recover: async () => ({ done: false as const }) } as any);
  const tools = { gate, work };
  const journal = toJournal(storage.runs);
  const agents = { a: { model, tools, maxSteps: 6 }, m: { model, tools, maxSteps: 6, description: 'member' } };
  const gnlOf = (limits?: unknown) => createGnl({ storage, ...(limits !== undefined ? { limits } : {}), agents, networks: { n: { router, agents: ['m'], maxIterations: 1 } } } as never);
  const records = async (runId: string) => ({ input: (await recordOf(journal, runId)) ?? null, cfgLimits: (await limitsOf(journal, runId)) ?? null });
  return { seen, model, tools, journal, gnlOf, records };
}

const ACTION_DUP = (dup: unknown) => ({ maxToolCalls: 6, sideEffectDuplicates: dup });
class InstanceSpec { action = 'block'; }
class InstanceByClass { 'external-api' = { action: 'block' }; }

/** `sideEffectDuplicates` objects that are not plain data one level down; each says what the plain `{ action: 'block' }` would. */
const NOT_PLAIN: Array<[string, () => unknown]> = [
  ['byClass is Object.create({ external-api: block }) (the class is inherited)', () => ({ byClass: Object.create({ 'external-api': { action: 'block' } }) })],
  ['byClass inherits a class whose action does not exist', () => ({ byClass: Object.create({ 'external-api': { action: 'nonsense' } }) })],
  ['byClass is a class instance', () => ({ byClass: new InstanceByClass() })],
  ['byClass has an own getter for the class', () => ({ byClass: Object.defineProperty({}, 'external-api', { get: () => ({ action: 'block' }), enumerable: true }) })],
  ['a byClass spec is a class instance (own field)', () => ({ byClass: { 'external-api': new InstanceSpec() } })],
  ['a byClass spec inherits its action (Object.create({ action }))', () => ({ byClass: { 'external-api': Object.create({ action: 'block' }) } })],
  ['a byClass spec is a class whose action is a getter on its prototype', () => ({ byClass: { 'external-api': new (class { get action() { return 'block'; } })() } })],
  ['a byClass spec has an own getter for action', () => ({ byClass: { 'external-api': Object.defineProperty({}, 'action', { get: () => 'block', enumerable: true }) } })],
  ['default is a class instance (own field)', () => ({ byClass: {}, default: new InstanceSpec() })],
  ['default inherits its action (Object.create({ action }))', () => ({ byClass: {}, default: Object.create({ action: 'block' }) })],
  ['default has an own getter for action', () => ({ byClass: {}, default: Object.defineProperty({}, 'action', { get: () => 'block', enumerable: true }) })],
];

describe('K2-27: a duplicate policy whose byClass, spec or default is not plain data is refused at every entry, nothing written (sqlite)', () => {
  for (const [why, make] of NOT_PLAIN) {
    it(`${why}: createGnl, gnl.run, runDurable, resumeRun, createAgentTool and runNetwork refuse it with invalid_limits`, { timeout: 60_000 }, async () => {
      const storage: any = sqlite();
      try {
        const r = rig(storage, true);
        const results: Record<string, unknown> = {};
        const eCfg = await errorOf(() => r.gnlOf(ACTION_DUP(make())));
        results.createGnl = isInvalidLimits(eCfg);
        const gnl = r.gnlOf();
        const eRun = await errorOf(() => gnl.run('a', { runId: 'n1', prompt: 'go', limits: ACTION_DUP(make()), resourceId: 'u1' } as any));
        results['gnl.run'] = { refused: isInvalidLimits(eRun), left: await r.records('n1') };
        const eDur = await errorOf(() => runDurable({ runId: 'n2', journal: r.journal, model: r.model, tools: r.tools, prompt: 'go', limits: ACTION_DUP(make()), stopWhen: stepCountIs(6), caller: STAFF } as any));
        results.runDurable = { refused: isInvalidLimits(eDur), left: await r.records('n2') };
        const born: any = await gnl.run('a', { runId: 'n3', prompt: 'go', limits: { maxToolCalls: 2 }, resourceId: 'u1' } as any);
        const before = await r.records('n3');
        const eRes = await errorOf(() => resumeRun('n3', { journal: r.journal, model: r.model, tools: r.tools, limits: ACTION_DUP(make()), approvals: { [born.interrupts[0].toolCallId]: true }, resourceId: 'u1' } as any));
        results.resumeRun = { refused: isInvalidLimits(eRes), unchanged: JSON.stringify(await r.records('n3')) === JSON.stringify(before) };
        const eTool = await errorOf(() => createAgentTool({ journal: r.journal, model: r.model, tools: r.tools, limits: ACTION_DUP(make()) } as any));
        results.createAgentTool = isInvalidLimits(eTool);
        const eNet = await errorOf(() => (gnl as any).runNetwork('n', { runId: 'n4', task: 'go', limits: ACTION_DUP(make()), context: sealRequestContext({}, { resourceId: 'u1' }) }));
        results.runNetwork = { refused: isInvalidLimits(eNet), left: await r.records('n4') };
        const none = { input: null, cfgLimits: null };
        expect({ results, work: r.seen.work }, `answers: createGnl ${describeErr(eCfg)}; gnl.run ${describeErr(eRun)}; runDurable ${describeErr(eDur)}; resumeRun ${describeErr(eRes)}; createAgentTool ${describeErr(eTool)}; runNetwork ${describeErr(eNet)}`).toEqual({
          results: {
            createGnl: true,
            'gnl.run': { refused: true, left: none },
            runDurable: { refused: true, left: none },
            resumeRun: { refused: true, unchanged: true },
            createAgentTool: true,
            runNetwork: { refused: true, left: none },
          },
          work: 0,
        });
      } finally { await storage.close?.(); }
    });
  }
});

/** The block policy for `external-api`, as plain data in every shape a developer may build it; `[why, make, as recorded]`. */
const BLOCK = { 'external-api': { action: 'block' } };
const nullProto = <T extends object>(o: T): T => Object.assign(Object.create(null), o);
const PLAIN: Array<[string, () => unknown, unknown]> = [
  ['object literal (byClass)', () => ({ byClass: { 'external-api': { action: 'block' } } }), { byClass: BLOCK }],
  ['object literal (default)', () => ({ byClass: {}, default: { action: 'block' } }), { byClass: {}, default: { action: 'block' } }],
  ['JSON.parse', () => JSON.parse('{"byClass":{"external-api":{"action":"block"}}}'), { byClass: BLOCK }],
  ['JSON.parse (default)', () => JSON.parse('{"byClass":{},"default":{"action":"block"}}'), { byClass: {}, default: { action: 'block' } }],
  ['Object.create(null) at every level', () => nullProto({ byClass: nullProto({ 'external-api': nullProto({ action: 'block' }) }) }), { byClass: BLOCK }],
  ['Object.create(null) default', () => nullProto({ byClass: nullProto({}), default: nullProto({ action: 'block' }) }), { byClass: {}, default: { action: 'block' } }],
  ['Object.freeze at every level', () => Object.freeze({ byClass: Object.freeze({ 'external-api': Object.freeze({ action: 'block' }) }) }), { byClass: BLOCK }],
  ['structuredClone', () => structuredClone({ byClass: { 'external-api': { action: 'block' } } }), { byClass: BLOCK }],
  ['spread at every level', () => { const spec = { action: 'block' }; const by = { 'external-api': { ...spec } }; return { ...{ byClass: { ...by } } }; }, { byClass: BLOCK }],
];

describe('K2-27: a plain duplicate policy is accepted at every entry, recorded as given, and the record is what is enforced (sqlite)', () => {
  for (const [why, make, recorded] of PLAIN) {
    it(`${why}: accepted; gnl.run, runDurable and runNetwork record it as given; gnl.run and runDurable both block the second identical call`, { timeout: 60_000 }, async () => {
      const storage: any = sqlite();
      try {
        const r = rig(storage);
        const results: Record<string, unknown> = {};
        const eCfg = await errorOf(() => r.gnlOf(ACTION_DUP(make())));
        results.createGnl = eCfg === undefined;
        const eTool = await errorOf(() => createAgentTool({ journal: r.journal, model: r.model, tools: r.tools, limits: ACTION_DUP(make()) } as any));
        results.createAgentTool = eTool === undefined;
        const gnl = r.gnlOf();
        const dupOf = async (runId: string) => {
          const rec: any = await recordOf(r.journal, runId);
          return { recorded: rec?.limits?.sideEffectDuplicates ?? null, recordIsValid: limitValueProblem(rec?.limits) ?? 'valid' };
        };
        const before = r.seen.work;
        let runAnswer: any;
        const res = await errorOf(async () => { runAnswer = await gnl.run('a', { runId: 'p1', prompt: 'go', limits: ACTION_DUP(make()), resourceId: 'u1' } as any); });
        results['gnl.run'] = { refused: isInvalidLimits(res), ...(await dupOf('p1')), effects: r.seen.work - before, suspended: (runAnswer?.interrupts?.length ?? 0) > 0 };
        const mid = r.seen.work;
        const eDur = await errorOf(() => runDurable({ runId: 'p2', journal: r.journal, model: r.model, tools: r.tools, prompt: 'go', limits: ACTION_DUP(make()), stopWhen: stepCountIs(6), caller: STAFF } as any));
        results.runDurable = { refused: isInvalidLimits(eDur), ...(await dupOf('p2')), effects: r.seen.work - mid, suspended: false };
        const eNet = await errorOf(() => (gnl as any).runNetwork('n', { runId: 'p3', task: 'go', limits: ACTION_DUP(make()), context: sealRequestContext({}, { resourceId: 'u1' }) }));
        results.runNetwork = { refused: isInvalidLimits(eNet), ...(await dupOf('p3')) };
        const held = { recorded, recordIsValid: 'valid' };
        expect(results, `answers: createGnl ${describeErr(eCfg)}; createAgentTool ${describeErr(eTool)}; gnl.run ${describeErr(res)}; runDurable ${describeErr(eDur)}; runNetwork ${describeErr(eNet)}`).toEqual({
          createGnl: true,
          createAgentTool: true,
          'gnl.run': { refused: false, ...held, effects: 1, suspended: false },
          runDurable: { refused: false, ...held, effects: 1, suspended: false },
          runNetwork: { refused: false, ...held },
        });
      } finally { await storage.close?.(); }
    });
  }
});

describe('K2-27 end to end on Postgres: a plain byClass block is recorded and enforced the same by runDurable and gnl.run', () => {
  // Two phases per entry: the first execution (the run goes straight to its side effects), and a run born parked on
  // a gate and resumed with NO limits — what runs after the resume is held by the record alone. The control is the
  // class's default (`byClass: {}` → suspend), measured in the same test: it parks on the second identical call.
  it.skipIf(!PG)('byClass { external-api: block }: both record it as given, both stop at 1 effect without suspending, first execution and after a resume with no limits; the default (control) suspends', { timeout: 120_000 }, async () => {
    const storage: any = postgres();
    try {
      const direct = rig(storage, false);
      const gated = rig(storage, true);
      const measure = async (dup: unknown, tag: string) => {
        const limits = () => ACTION_DUP(dup);
        const out: Record<string, unknown> = {};
        for (const kind of ['gnl.run', 'runDurable'] as const) {
          const begin = (r: ReturnType<typeof rig>, runId: string) => (kind === 'gnl.run'
            ? r.gnlOf().run('a', { runId, prompt: 'go', limits: limits(), resourceId: 'u1' } as any)
            : runDurable({ runId, journal: r.journal, model: r.model, tools: r.tools, prompt: 'go', limits: limits(), stopWhen: stepCountIs(6), caller: STAFF } as any));
          // First execution.
          const firstId = `${tag}-${kind}-first`;
          let first: any;
          const eFirst = await errorOf(async () => { first = await begin(direct, firstId); });
          const firstRec: any = await recordOf(direct.journal, firstId);
          // Born parked on the gate; resumed with no limits.
          const parkedId = `${tag}-${kind}-parked`;
          const born: any = await begin(gated, parkedId);
          const rec: any = await recordOf(gated.journal, parkedId);
          const before = gated.seen.work;
          let resumed: any;
          const eRes = await errorOf(async () => { resumed = await resumeRun(parkedId, { journal: gated.journal, model: gated.model, tools: gated.tools, approvals: { [born.interrupts[0].toolCallId]: true }, ...(kind === 'gnl.run' ? { resourceId: 'u1' } : { caller: STAFF }) } as any); });
          out[kind] = {
            recorded: [firstRec?.limits?.sideEffectDuplicates ?? null, rec?.limits?.sideEffectDuplicates ?? null],
            recordIsValid: [limitValueProblem(firstRec?.limits) ?? 'valid', limitValueProblem(rec?.limits) ?? 'valid'],
            first: { effects: direct.seen.work, suspended: (first?.interrupts?.length ?? 0) > 0, refused: isInvalidLimits(eFirst) },
            afterResume: { effects: gated.seen.work - before, suspended: (resumed?.interrupts?.length ?? 0) > 0, refused: isInvalidLimits(eRes) },
          };
          direct.seen.work = 0;
          if (eRes && !/duplicate|identical arguments/i.test(String((eRes as Error).message))) out[`${kind} resume error`] = describeErr(eRes);
        }
        return out;
      };
      const block = { byClass: { 'external-api': { action: 'block' } } };
      const got = { block: await measure(block, 'b'), control: await measure({ byClass: {} }, 'c') };
      const held = (dup: unknown, suspended: boolean) => ({
        recorded: [dup, dup], recordIsValid: ['valid', 'valid'],
        first: { effects: 1, suspended, refused: false }, afterResume: { effects: 1, suspended, refused: false },
      });
      expect(got).toEqual({
        block: { 'gnl.run': held(block, false), runDurable: held(block, false) },
        control: { 'gnl.run': held({ byClass: {} }, true), runDurable: held({ byClass: {} }, true) },
      });
    } finally { await storage.close?.(); }
  });
});
