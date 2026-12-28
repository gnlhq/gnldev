// CROSS-ORG CONFORMANCE — every route in the inventory, not the routes someone was looking at.
//
// This is what the route inventory was built for. Four rounds running, the same defect shape has
// shipped: `requireScopedMemory` reached 6 of 9 routes, `wfStoreRefusal` 2 of 3, the fork route was a
// third sibling, `/openapi.json` published exactly what `agentGate` withholds. Every one was a rule
// applied to a subset. So the suite reads `handler.routeTable` and refuses to let a route go unexamined.
//
// THE TABLE IS THE POINT. Every route carries an explicit, named verdict. A route in the inventory
// with no entry FAILS — an unclassified route is the actual failure mode, and passing it silently
// would reproduce the bug this exists to prevent. A stale entry (in the table, gone from the router)
// fails too.
//
// THE UNIVERSAL PROBE, applied to all 87 regardless of verdict:
//   Acme's data is seeded into the journal and acme's identifiers are substituted into every path
//   parameter, so globex asks for ACME's run by its real id. Then, driving as globex:
//     1. no response may contain acme's marker  — the read direction;
//     2. no acme journal key may change         — the write direction, which catches the
//        `POST /runs/org:globex:victim/cancel` class that a read-only probe cannot see.
//   A verdict never exempts a route from these. `global` and `self` routes serve no org data, so they
//   satisfy them trivially — and if one ever does not, that is exactly the discovery worth making.
//
// WHAT THE PROBE CANNOT DO, stated plainly: it detects LEAKS, not over-refusal. A route that answers
// 403 to everyone passes it. The `org-scoped` verdict therefore also runs an OWNERSHIP CONTROL where
// seeded data makes one possible — acme must SEE what globex must not — and the routes with no control
// are listed by name in the report rather than counted as proven.
import { describe, it, expect, vi } from 'vitest';
import { InMemoryJournal, withOrg, claimRunOwner, recordIncident, recordProcessorReport, completeRunOnStore, STAFF, appendAuditLine, recordsOf } from '@gnldev/durable';
import { seedModelStep, seedToolCall } from '../../durable/test/store-seed.js';
import { admitIn } from '../../durable/src/run-identity.js';
import { recordRunScores } from '../../durable/src/metrics.js';
import { engineOf } from '../../durable/src/store/port.js';
import { scheduleWorkflow } from '../../scheduler/src/index.js';
import { scopeOf } from '../../durable/src/store-scope.js';
import { frozenRequestOf } from '../../durable/src/run-identity.js';
import { workflow, step } from '@gnldev/workflow';
import { createStudioApi } from '../src/server.js';
import { compileManagedWorkflow } from '../src/managed-workflow.js';

// ONE copy of durable: the journal this file makes, the helpers that seed it and the code under test that reads it
// must share one store link (a second copy refuses the first copy's journal by design), so `@gnldev/durable` is the
// source copy for the whole module graph of this file.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));
vi.mock('@gnldev/durable/contract', async () => await import('../../durable/src/contract.js'));
vi.mock('@gnldev/durable/scheduler-store', async () => await import('../../durable/src/scheduler-store.js'));
vi.mock('@gnldev/scheduler', async () => await import('../../scheduler/src/index.js'));

const MARKER = 'ACME-CONFIDENTIAL-PAYLOAD';

type Verdict = 'org-scoped' | 'global' | 'self' | 'platform-admin' | 'middleware' | 'undecided';

/**
 * The verdict for every route the router reports. `why` is not decoration: a verdict without a reason
 * is the "we did not check" this file exists to make impossible.
 */
const VERDICTS: Record<string, { verdict: Verdict; why: string }> = {
  // ── not a route: Hono records `app.use()` in the same table. Classified rather than filtered,
  //    because `method === 'ALL'` is also what a genuine `app.all()` route looks like. ────────────
  'ALL /*': { verdict: 'middleware', why: 'the org/auth middleware; Hono records app.use() as a route entry' },

  // ── self-describing: answers about the CALLER or the deployment, never about org data ───────────
  'GET /capabilities': { verdict: 'self', why: 'what this caller may use; deliberately public, pre-login' },
  'GET /me': { verdict: 'self', why: "the caller's own identity and scope" },

  // ── global: code-defined or host-registered, carries no per-organization data ───────────────────
  'GET /permissions/catalog': { verdict: 'global', why: 'a code-defined catalog owned by the framework' },
  'GET /scorers': { verdict: 'global', why: 'host-registered scorer list, not journal data' },
  'GET /datasets': { verdict: 'global', why: 'host-registered dataset list, not journal data' },
  'GET /tools': { verdict: 'global', why: 'the code-defined tool surface' },
  'GET /mcp-servers': { verdict: 'global', why: 'host MCP configuration' },
  'GET /model-providers': { verdict: 'global', why: "the router's provider prefixes" },
  'GET /policy': { verdict: 'global', why: 'the single global tool policy; writing it is platform-admin' },
  'GET /pricing': { verdict: 'global', why: 'the shared price table; writing it is platform-admin' },

  // ── platform-admin: an organization-bound caller must be refused outright ───────────────────────
  'GET /organizations': { verdict: 'org-scoped', why: 'an org-bound identity sees ONLY itself; the full list is operator-only' },
  'POST /organizations': { verdict: 'platform-admin', why: 'organization management' },
  'DELETE /organizations/:id': { verdict: 'platform-admin', why: 'organization management' },
  'PUT /organizations/:id/budget': { verdict: 'platform-admin', why: 'a tenant must not set its own ceiling' },
  'POST /retention/sweep': { verdict: 'platform-admin', why: 'destructive, deployment-wide' },
  // READ ONLY, and that is what separates it from the sweep above. It lists thread state no erasure
  // request can reach, through `rw` — which withOrg has already prefixed (organization.ts bridges
  // listKeys with the org prefix and strips it back off), so a bound identity enumerates its own
  // scope and nothing else. No platform-admin gate, because nothing crosses a tenant boundary and
  // nothing is deleted.
  'GET /retention/orphans': { verdict: 'org-scoped', why: 'read-only listing through the org-prefixed journal' },
  'PUT /policy': { verdict: 'platform-admin', why: 'one policy governs every organization' },
  'PUT /pricing': { verdict: 'platform-admin', why: 'one price table governs every organization' },
  'DELETE /runs/:id': { verdict: 'platform-admin', why: 'irreversible purge' },
  'GET /agents/registry': { verdict: 'platform-admin', why: '"may this agent serve at all" is platform-level' },
  'POST /agents/registry/:name/approve': { verdict: 'platform-admin', why: 'platform-level agent governance' },
  'POST /agents/registry/:name/block': { verdict: 'platform-admin', why: 'platform-level agent governance' },

  // ── org-scoped: reads or writes data that belongs to one organization ──────────────────────────
  'GET /runs': { verdict: 'org-scoped', why: 'the run list is org data', },
  'GET /runs/:id': { verdict: 'org-scoped', why: 'a run belongs to one organization' },
  'GET /runs/:id/state': { verdict: 'org-scoped', why: 'reconstructed from a run' },
  'GET /runs/:id/trace': { verdict: 'org-scoped', why: 'reconstructed from a run' },
  'GET /runs/:id/diff': { verdict: 'org-scoped', why: 'reconstructed from a run' },
  'GET /runs/:id/cost': { verdict: 'org-scoped', why: 'derived from a run' },
  'GET /runs/:id/scores': { verdict: 'org-scoped', why: 'derived from a run' },
  'GET /runs/:id/processors': { verdict: 'org-scoped', why: 'derived from a run' },
  'GET /runs/:id/incidents': { verdict: 'org-scoped', why: 'derived from a run' },
  'GET /runs/:id/network': { verdict: 'org-scoped', why: 'derived from a run' },
  'GET /runs/:id/memory-context': { verdict: 'org-scoped', why: 'derived from a run' },
  'GET /runs/:id/regression/:otherId': { verdict: 'org-scoped', why: 'compares two runs; both are org data' },
  'POST /runs/:id/fork': { verdict: 'org-scoped', why: 'copies a run' },
  'POST /runs/:id/resume': { verdict: 'org-scoped', why: 'continues a run' },
  'POST /runs/:id/cancel': { verdict: 'org-scoped', why: 'terminally stops a run' },
  'POST /runs/:id/compensate': { verdict: 'org-scoped', why: 'unwinds a run' },
  'POST /runs/:id/score': { verdict: 'org-scoped', why: 'writes onto a run' },
  'POST /runs/:id/otel-export': { verdict: 'org-scoped', why: 'exports a run' },
  'GET /optimizer': { verdict: 'global', why: 'the host optimizer catalog: agent and model names from code, not journal data' },
  'GET /optimizer/diagnosis': { verdict: 'org-scoped', why: "reads an agent's runs through the caller's scoped reader" },
  'POST /optimizer/replay': { verdict: 'org-scoped', why: "replays an agent's runs read through the caller's scoped reader" },
  'GET /optimizer/history': { verdict: 'org-scoped', why: "the agent's kept replays, read through the caller's scoped reader" },
  'GET /optimizer/report': { verdict: 'org-scoped', why: "a report built from the caller's scoped reader" },
  'GET /lab': { verdict: 'global', why: 'the host lab catalog: agent and model names from code, not journal data' },
  'GET /lab/plan': { verdict: 'org-scoped', why: "reads one run's record through the caller's scoped reader" },
  'POST /lab/explain': { verdict: 'org-scoped', why: "replays one run read through the caller's scoped reader" },
  'GET /lab/experiments': { verdict: 'org-scoped', why: "lists the experiments kept through the caller's scoped reader" },
  'GET /lab/capsule': { verdict: 'org-scoped', why: "reads one run's record through the caller's scoped reader" },
  'POST /lab/capsule': { verdict: 'org-scoped', why: "plays one run's copy read through the caller's scoped reader; writes nothing" },
  'GET /lab/thread-plan': { verdict: 'org-scoped', why: "lists a thread's runs through the caller's scoped reader, each checked visible" },
  'POST /lab/thread': { verdict: 'org-scoped', why: "diagnoses one run read through the caller's scoped reader; its result is kept under that run" },
  'GET /lab/prune-plan': { verdict: 'org-scoped', why: "reads one run's record through the caller's scoped reader" },
  'POST /lab/prune': { verdict: 'org-scoped', why: "plays new messages beside one run's prompt read through the caller's scoped reader; keeps nothing" },
  'GET /lab/words-plan': { verdict: 'org-scoped', why: "reads one run's record through the caller's scoped reader" },
  'POST /lab/words': { verdict: 'org-scoped', why: "asks about one run's last message read through the caller's scoped reader; keeps nothing" },
  'GET /lab/playground/base': { verdict: 'global', why: "an agent's definition from the host's code — the same for every organization; reads no journal" },
  'POST /lab/playground/play': { verdict: 'global', why: 'plays a definition and conversation sent in the request; reads and writes no journal' },
  'POST /lab/playground/measure': { verdict: 'global', why: 'plays a definition and conversation sent in the request; reads and writes no journal, keeps nothing' },
  'POST /lab/playground/scenarios/run': { verdict: 'org-scoped', why: "plays the scenarios listed through the caller's scoped reader against the definition sent; keeps nothing" },
  'POST /lab/playground/scenario': { verdict: 'org-scoped', why: "writes the scenario through the caller's scoped view; reads no run" },
  'GET /lab/saved-scenarios': { verdict: 'org-scoped', why: "lists the scenarios kept through the caller's scoped reader" },
  'POST /lab/saved-scenarios': { verdict: 'org-scoped', why: "copies one run read through the caller's scoped reader, after runVisible; writes through the same view" },
  'PATCH /lab/saved-scenarios/:agent/:id': { verdict: 'org-scoped', why: "changes a scenario found through the caller's scoped reader, in place; another organization's is not found" },
  'DELETE /lab/saved-scenarios/:agent/:id': { verdict: 'org-scoped', why: "removes a scenario found through the caller's scoped reader; another organization's is not found" },
  'POST /lab/saved-scenarios/run': { verdict: 'org-scoped', why: "plays the scenarios listed through the caller's scoped reader; keeps nothing" },
  'GET /lab/scenarios': { verdict: 'global', why: "the host's scenario set: code, not journal data" },
  'GET /lab/form-plan': { verdict: 'global', why: "an agent's prompt sections from code and a count — reads no journal" },
  'POST /lab/best-form': { verdict: 'global', why: 'runs forms of an agent from code on fake-tool scenarios — reads and writes no journal data' },
  'GET /metrics': { verdict: 'org-scoped', why: 'aggregates the org-scoped journal' },
  'GET /metrics/runs': { verdict: 'org-scoped', why: 'aggregates the org-scoped journal' },
  'GET /audit': { verdict: 'org-scoped', why: 'the audit log is per organization' },
  'GET /approvals': { verdict: 'org-scoped', why: 'pending approvals belong to an org\'s runs' },
  'GET /semantic-guard': { verdict: 'org-scoped', why: 'aggregates semantic-guard incidents from the org-scoped journal (K24: scoped rw reader)' },
  'GET /events': { verdict: 'org-scoped', why: 'a live feed of the org-scoped journal' },
  'POST /auth/sse-ticket': { verdict: 'org-scoped', why: 'mints a ticket carrying the caller\'s org' },
  'GET /a2a-network': { verdict: 'org-scoped', why: 'extracted from org-scoped run data' },
  'GET /scheduler/triggers': { verdict: 'org-scoped', why: 'read from the org-scoped journal' },
  'GET /threads': { verdict: 'org-scoped', why: 'conversation data' },
  'GET /threads/:id/messages': { verdict: 'org-scoped', why: 'conversation data' },
  'GET /threads/:id/working-memory': { verdict: 'org-scoped', why: 'conversation data' },
  'PATCH /threads/:id': { verdict: 'org-scoped', why: 'conversation data' },
  'DELETE /threads/:id': { verdict: 'org-scoped', why: 'conversation data' },
  'DELETE /threads/:id/messages': { verdict: 'org-scoped', why: 'conversation data' },
  'GET /agents': { verdict: 'org-scoped', why: 'filtered by agentVisibleToOrg' },
  'POST /agents/:name/run': { verdict: 'org-scoped', why: 'runs under the caller\'s org, gated by agentGate' },
  'POST /agents/:name/stream': { verdict: 'org-scoped', why: 'runs under the caller\'s org, gated by agentGate' },
  'POST /chat': { verdict: 'org-scoped', why: 'runs an agent for the caller' },
  'GET /managed-agents': { verdict: 'org-scoped', why: 'managed agent versions are per organization' },
  'POST /managed-agents': { verdict: 'org-scoped', why: 'managed agent versions are per organization' },
  'DELETE /managed-agents/:name': { verdict: 'org-scoped', why: 'managed agent versions are per organization' },
  'POST /managed-agents/:name/promote': { verdict: 'org-scoped', why: 'promotion is per organization' },
  'DELETE /managed-agents/:name/versions/:version': { verdict: 'org-scoped', why: 'managed agent versions are per organization' },
  'GET /users': { verdict: 'org-scoped', why: 'an org admin manages its own users' },
  'POST /users': { verdict: 'org-scoped', why: 'an org admin manages its own users' },
  'PATCH /users/:id': { verdict: 'org-scoped', why: 'an org admin manages its own users' },
  'DELETE /users/:id': { verdict: 'org-scoped', why: 'an org admin manages its own users' },
  'POST /users/:id/revoke': { verdict: 'org-scoped', why: 'an org admin manages its own users' },
  'GET /jobs': { verdict: 'org-scoped', why: 'refused unless the host queue is passed per organization' },
  'POST /jobs/:id/retry': { verdict: 'org-scoped', why: 'refused unless the host queue is passed per organization' },
  'GET /dead-events': { verdict: 'org-scoped', why: 'quarantined payloads are org data; refused unless the host events store is passed per organization' },
  'GET /dead-events/topics': { verdict: 'org-scoped', why: 'which topics and consumers exist is org data; refused unless the host events store is passed per organization' },
  'POST /dead-events/release': { verdict: 'org-scoped', why: "a release re-runs that organization's handler; refused unless the host events store is passed per organization" },
  'GET /cache/stats': { verdict: 'org-scoped', why: 'refused unless the host cache is passed per organization' },
  'POST /cache/invalidate': { verdict: 'org-scoped', why: 'refused unless the host cache is passed per organization' },
  'POST /knowledge/search': { verdict: 'org-scoped', why: 'refused unless the host vector store is passed per organization' },
  'POST /tools/:name/execute': { verdict: 'org-scoped', why: 'executes under the caller\'s scope' },
  'POST /datasets/:id/run': { verdict: 'org-scoped', why: 'writes run data for the caller\'s org' },
  'GET /steps-in-doubt': { verdict: 'org-scoped', why: "lists the workflow steps in doubt through the caller's scoped store; proven by the block 'a step in doubt belongs to its organization' below" },
  'POST /steps-in-doubt/answer': { verdict: 'org-scoped', why: "answers a step found through the caller's scoped store; another organization's is not found (404); proven by the block 'a step in doubt belongs to its organization' below" },
  'GET /workflows': { verdict: 'org-scoped', why: 'managed definitions are filtered by wfStoreFor' },
  'GET /workflows/:name/def': { verdict: 'org-scoped', why: 'a managed definition carries prompt templates' },
  'POST /workflows': { verdict: 'org-scoped', why: 'writes a managed definition' },
  'PUT /workflows/:name': { verdict: 'org-scoped', why: 'writes a managed definition' },
  'DELETE /workflows/:name': { verdict: 'org-scoped', why: 'deletes a managed definition' },
  'POST /workflows/:name/run': { verdict: 'org-scoped', why: 'executes a managed definition' },
  'POST /workflows/:name/run-stream': { verdict: 'org-scoped', why: 'executes a managed definition' },
  'POST /workflows/:name/runs/:id/fork': { verdict: 'org-scoped', why: 'copies workflow run data' },
  'GET /workflows/:name/runs': { verdict: 'org-scoped', why: 'workflow run history is org data' },
  'GET /workflows/runs': { verdict: 'org-scoped', why: 'workflow run registry is org data' },
  'GET /workflows/run/:runId': { verdict: 'org-scoped', why: 'a workflow run is org data' },
  'POST /workflows/runs/:id/cancel': { verdict: 'org-scoped', why: 'terminally stops a workflow run' },
};

/** Two org-bound admins and one platform admin. Same roles, so only the org binding differs. */
const authProvider = {
  authenticate: (req: Request) => {
    const t = req.headers.get('authorization')?.replace('Bearer ', '');
    if (t === 'acme') return { kind: 'operator', roles: ['admin'], id: 'u-acme', orgId: 'acme' };
    if (t === 'globex') return { kind: 'operator', roles: ['admin'], id: 'u-globex', orgId: 'globex' };
    if (t === 'root') return { kind: 'operator', roles: ['admin', 'platform-admin'], id: 'u-root' };
    return null;
  },
  authorize: () => ({ allow: true }),
  capabilities: () => ({ sso: false, rbac: false, audit: false, multiOrganization: false, users: false }),
};

/** A minimal LanguageModelV2 stand-in, so the regression replay never leaves the process. */
function mockModel() {
  return {
    specificationVersion: 'v2', provider: 'mock', modelId: 'mock-model', supportedUrls: {},
    doGenerate: async () => ({ content: [{ type: 'text', text: 'replayed' }], finishReason: 'stop' as const,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, warnings: [] as unknown[] }),
  };
}

const AS = { acme: { authorization: 'Bearer acme' }, globex: { authorization: 'Bearer globex' } };

/**
 * Acme's identifiers, substituted into every parameter — globex asks for acme's things by name.
 *
 * Family-aware, because `:id` does not mean the same thing everywhere: it is a RUN under `/runs/*`, a
 * THREAD under `/threads/*`, a USER under `/users/*` and a JOB under `/jobs/*`. A single mapping sent
 * `/threads/r-acme/messages`, which is nobody's thread — so the route answered `[]` to both callers and
 * read as isolation. That is the vacuous-control trap in its purest form: the probe was asking for
 * something that does not exist.
 */
function concrete(path: string): string {
  const family = (m: string): string => {
    if (m === ':version') return '2'; // the DRAFT version — v1 is active and cannot be deleted
    if (m === ':otherId') return 'r-acme-2';
    if (m === ':runId') return 'r-acme';
    // A workflow run's id under the workflow routes: acme's own workflow run (a run of kind workflow), not its agent run.
    if (m === ':id' && path.startsWith('/workflows')) return 'wf-acme-workflow-1001';
    if (path.startsWith('/threads')) return 't-acme';
    if (path.startsWith('/users')) return 'u-acme';
    if (path.startsWith('/jobs')) return 'j1';
    if (path.startsWith('/datasets')) return 'd-acme';
    if (path.startsWith('/managed-agents')) return 'acme-bot';
    if (path.startsWith('/organizations')) return 'acme';
    if (path.startsWith('/tools')) return 'acme-tool';
    if (m === ':name') return 'acme-workflow';
    return 'r-acme';
  };
  return path.replace(/:([A-Za-z_]\w*)/g, (m) => family(m));
}

/**
 * A per-organization corpus, in the key shapes the read surface actually reads.
 *
 * Written for BOTH organizations with different contents, so an ownership control can ask "does acme's
 * answer differ from globex's" rather than "is it non-empty" — the second passes when a route is broken
 * for everyone.
 */
/** A run's input (and memory context) as the engine freezes them on the store. */
async function freezeRun(view: object, runId: string, epoch: number, input: object, memoryLayout?: object) {
  const s = await scopeOf(view, 'freezeRun');
  const frozen = await s.store.messages.freezeInput({ ...s.at, runId, attemptEpoch: epoch, freeze: { input, origin: 'host', ...(memoryLayout ? { memoryLayout } : {}) } } as never);
  expect(frozen).toBe('frozen');
}

async function seedOrg(j: InMemoryJournal, org: string, run: string, text: string, cost: number, parked = false) {
  const orgJ = withOrg(j, org);
  const sc = await scopeOf(orgJ, 'seedOrg');
  // THE RUN, on the store: admitted, its model step answered, its input frozen (with the memory context the engine
  // freezes beside it), its processor and network records written, then ended as the engine's finish ends it —
  // which writes the run's metrics. Nothing of it is a journal key. A PARKED run is left on a tool call that asked a
  // person instead (what `GET /approvals` reconstructs), so it is not ended.
  const content: unknown[] = [{ type: 'text', text }];
  if (parked) content.push({ type: 'tool-call', toolCallId: 'call-1', toolName: `${text}-tool`, input: '{}' });
  const epoch = await seedModelStep(orgJ, run, { content, finishReason: parked ? 'tool-calls' : 'stop', usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 } },
    { end: 'open', entityName: text, spend: { inputTokens: 5, outputTokens: 7, costUsd: String(cost) } });
  await freezeRun(orgJ, run, epoch, { prompt: text },
    { v: 1, threadId: `t-${org}`, recalled: [{ threadId: `t-${org}`, seq: 0, role: 'user', preview: text }], recentCount: 1, incomingCount: 1, echoTrimmed: 0, layout: { v: 1, n: 1, status: 'exact', incoming: [0, 1], token: `T-${text}` } });
  await recordProcessorReport({ journal: orgJ, runId: run } as never, 'redactor', 'input', { findings: [text] });
  const net = sc.at;
  const store = sc.store;
  await store.records.networkRecord({ ...net, runId: run, key: { kind: 'route', iteration: 0 }, compute: async () => ({ to: text, why: text }) } as never);
  await store.records.networkRecord({ ...net, runId: run, key: { kind: 'step', iteration: 0 }, compute: async () => ({ agent: text, output: text }) } as never);
  // An AGENT-TO-AGENT edge, which is what `GET /a2a-network` extracts: a tool call of the run whose answer names a
  // remote agent. Nothing of this shape was seeded before, so the route answered `[]` to both callers and read as
  // isolation. The route's OTHER gate is the `a2a` option itself and makeApi sets it.
  await seedToolCall(orgJ, run, epoch, 'a2a-1', { remoteAgent: `${text}-remote`, runId: `${run}-remote` });
  // A step of a workflow run recorded under the run (`GET /workflows/run/:runId` reads its steps).
  await store.workflow.writeStepOutput({ ...net, runId: run, stepKey: 'wf:step-a', output: { output: text } } as never);
  // Thread state with no thread row — what a run with no resourceId leaves behind, and the only thing
  // `GET /retention/orphans` has to answer with: a call's duplicate marker filed under a thread scope of the
  // organization. Seeded per-org and with the org's own text so the ownership control has two DIFFERENT answers to
  // compare; without it both callers would read an empty list and "no leak" would be satisfied by a route that tells nobody anything.
  if (run !== 'r-acme-2') {
    const call = { callId: `c-${run}-dup-1`, toolCallId: 'dup-1', toolName: 'pay', callAddress: `${run}:tool:dup-1`, argsHash: '0000000000000007', sideEffect: true };
    const taken = await store.toolCalls.takeClaim({ ...net, runId: run, attemptEpoch: epoch, call, claimTtlMs: 60_000, holdId: `h-${run}-dup-1` } as never);
    if ((taken as { outcome: string }).outcome !== 'taken') throw new Error(`the claim was not taken: ${JSON.stringify(taken)}`);
    const key = { kind: 'dup' as const, scopeKind: 'thread', scopeId: `thread-${text}`, toolName: 'pay', digest: '0000000000000007' };
    await store.toolCalls.claimSide({ ...net, runId: run, holder: (taken as { holder: unknown }).holder, claimTtlMs: 60_000, side: key, toolCallId: 'dup-1' } as never);
    await store.toolCalls.endCall({ ...net, runId: run, holder: (taken as { holder: unknown }).holder, ending: { state: 'succeeded', result: { ok: true } }, sides: [{ ...key, ref: { runId: run, toolCallId: 'dup-1', key: `${run}:tool:dup-1` } }] } as never);
  }
  // The run's score memo (`GET /runs/:id/scores` reads it): what a scorer recorded for the run, the run's own cost here.
  await store.records.scoreMemo({ ...net, runId: run, scorer: 'quality', basis: 'seed', compute: async () => ({ v: cost }) } as never);
  if (parked) {
    // The call asked a person: the run is parked on it, as the engine's gate 'before-claim' parks it.
    await store.toolCalls.askPerson({
      ...net, runId: run, attemptEpoch: epoch,
      call: { callId: `c-${run}-call-1`, toolCallId: 'call-1', toolName: `${text}-tool`, callAddress: `${run}:tool:call-1`, argsHash: '0000000000000007', sideEffect: false },
      pass: 'before-claim', kind: 'confirm', needs: 'confirm', questionId: 'call-1', prompt: { title: text },
      sentinel: { __gnl_suspend: { toolCallId: 'call-1', toolName: `${text}-tool`, reason: text, kind: 'confirm' } }, denialReason: 'Confirmation denied.',
    } as never);
  } else {
    await completeRunOnStore(orgJ as never, run, epoch);
    // MATERIALIZED counters, per organization. `GET /metrics` has a fast path guarded by `summary.all`, and without
    // these the summary is `undefined`, the whole block is skipped, and the endpoint answers from its legacy scan.
    // A route with a fast path and a fallback is only half-tested by a fixture that reaches one of them.
    await recordRunScores(orgJ as never, run, undefined, { quality: cost });
  }
  // An incident is the store's row of a run it holds (`steps` of kind `incident`): the organization's run, then its incident.
  await claimRunOwner(orgJ as never, run, STAFF);
  await recordIncident(orgJ as never, run, { toolCallId: 'call-1', at: 1, source: 'loop-detection', action: 'block', toolName: 'pay', message: text, detail: { text } });
  // TWO versions, one active. `DELETE /managed-agents/:name/versions/:version` refuses the active one
  // with 409, so a single-version record makes that route answer identically to every caller for a
  // reason that has nothing to do with organizations.
  await recordsOf(orgJ, 'seedOrg').putRecord('studio:agent', 'acme-bot', {
    name: 'acme-bot', active: 1,
    versions: [{ version: 1, system: text, at: 1 }, { version: 2, system: `${text} v2`, at: 2 }],
  });
  // NOTE — the audit lines are written once per organization in `seeded()`, through the audit table (`GET /audit` reads
  // that table: an organization's lines are filed under it, and a purge of the organization does not erase them).
  // A trigger of the organization, in the store's scheduler tables (`GET /scheduler/triggers` lists them).
  await scheduleWorkflow(j as never, { id: `t-${org}`, name: 'acme-workflow', cron: '* * * * *', input: { agent: text }, orgId: org } as never);
}

async function seeded() {
  const journal = new InMemoryJournal();
  await seedOrg(journal, 'acme', 'r-acme', MARKER, 3, true);
  // A SECOND acme run, so aggregate endpoints differ by more than coincidence: with one run each, the
  // counts matched and `acme.body !== globex.body` passed for the wrong reason. It is also the second
  // run `GET /runs/:id/regression/:otherId` needs.
  await seedOrg(journal, 'acme', 'r-acme-2', MARKER, 2);
  await seedOrg(journal, 'globex', 'r-globex', 'GLOBEX-OWN', 1, true);
  // One run per organization for the optimizer's agent, carrying the organization's own text: the
  // optimizer stand-in answers with what the reader it is handed can see.
  for (const [org, text] of [['acme', MARKER], ['globex', 'GLOBEX-OWN']] as const) {
    const orgJ = withOrg(journal, org);
    const epoch = await seedModelStep(orgJ, 'r-opt', { content: [{ type: 'text', text }], finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 } }, { end: 'open', entityName: 'support' });
    await freezeRun(orgJ, 'r-opt', epoch, { prompt: text });
    await completeRunOnStore(orgJ as never, 'r-opt', epoch);
  }
  // The runs `r-acme` and `r-globex` are PARKED on a tool call (`seedOrg`'s last argument): what `GET /approvals` reconstructs,
  // as two DIFFERENT pending queues rather than one organization with a queue and the other with nothing.

  // WORKFLOW RUN HISTORY for `GET /workflows/:name/runs`. The route does NOT read `wfrun:` records —
  // measured against the handler (server.ts:3401): it scans `listKeys('wf-<name>-')` and splits each key
  // on `:wf:`, so the run history lives in keys shaped `wf-<workflow>-<startedAt>:wf:<stepId>`. The
  // corpus already writes `<runId>:wf:step-a`, but under `r-acme` — a runId that does not carry the
  // `wf-acme-workflow-` prefix, so the scan matched nothing and the route answered `[]` to everybody.
  // Distinct startedAt stamps per organization, so the two answers differ by content and not by luck.
  for (const [org, at] of [['acme', 1001], ['globex', 2002]] as const) {
    const orgJ = withOrg(journal, org);
    const id = `wf-acme-workflow-${at}`;
    await admitIn(orgJ, { runId: id, caller: STAFF, kind: 'workflow', newRun: true, mint: id, entityName: 'acme-workflow', writesOutcome: false });
    const sc = await scopeOf(orgJ, 'seeded');
    for (const step of ['s1', 's2']) await sc.store.workflow.writeStepOutput({ ...sc.at, runId: id, stepKey: `wf:${step}`, output: { output: org } } as never);
    await sc.store.workflow.completeRun({ ...sc.at, runId: id, workflowName: 'acme-workflow' } as never);
  }

  // THE AUDIT LOG, through the audit table where `GET /audit` reads it: one line per organization, filed under it.
  for (const [org, actor] of [['acme', MARKER], ['globex', 'GLOBEX-OWN']] as const) {
    await appendAuditLine(journal, { actor, action: 'run', targetKind: 'run', targetId: `r-${org}`, orgId: org, detail: actor });
  }
  return journal;
}

/**
 * Host stores, in two configurations.
 *
 * As plain OBJECTS (the default, and the shipped safe state) every endpoint that reaches one of them
 * is refused for an organization-bound caller, so nothing can leak through them.
 *
 * PER ORGANIZATION (`optIn`), each is passed as a function of the organization, and every store the
 * function returns answers for the organization it was built for. A leak there would be the server's
 * fault — serving one organization from a store obtained for another — and the probe would say so.
 * Methods still receive `ctx`, and the WRITE controls below read it: it is what the store is told.
 */
/** Every host call, with the organization studio told it about. The control for WRITE routes. */
const hostCalls: Array<{ what: string; orgId?: string }> = [];

/** Records one host/runner call and returns the value, so a seam can be observed without changing it. */
const rec = <T>(what: string, ctx: { orgId?: string } | undefined, v: T): T => {
  hostCalls.push({ what, orgId: ctx?.orgId });
  return v;
};

function hostObjects(optIn: boolean) {
  const defs = new Map([['acme-workflow', {
    name: 'acme-workflow', description: MARKER, steps: [{ id: 's1', agentName: 'w', prompt: MARKER }],
  }]]);
  /** The stores, answering for `bound` when built for one organization, else for whatever `ctx` says. */
  const stores = (bound: { orgId?: string } | null) => {
    const org = (ctx?: { orgId?: string }) => (bound ? bound.orgId : ctx?.orgId);
    const mine = (ctx?: { orgId?: string }) => (org(ctx) === 'acme' ? MARKER : 'GLOBEX-OWN');
    return {
      queue: {
        listJobs: (ctx?: { orgId?: string }) => [{ id: 'j1', type: mine(ctx), status: 'done', attempts: 1 }],
        retry: (_id: string, ctx?: { orgId?: string }) => rec('queue.retry', ctx, mine(ctx)),
      },
      events: {
        topics: (ctx?: { orgId?: string }) => [{ topic: mine(ctx), consumers: ['acme-consumer'] }],
        listDead: (topic: string, consumer: string, ctx?: { orgId?: string }) => [{
          id: 'e1', topic, consumer, status: 'quarantined' as const,
          error: mine(ctx), attempts: 8, at: 1, payload: { note: mine(ctx) },
        }],
        release: (_t: string, _c: string, _id: string, ctx?: { orgId?: string }) => rec('events.release', ctx, true),
      },
      cache: {
        stats: (ctx?: { orgId?: string }) => ({ hits: org(ctx) === 'acme' ? 1 : 0, misses: 0, hitRate: 1, size: 1 }),
        invalidate: (_k: unknown, ctx?: { orgId?: string }) => rec('cache.invalidate', ctx, org(ctx) === 'acme' ? 1 : 0),
      },
      vectors: {
        search: (_q: string, _k: number, ctx?: { orgId?: string }) => [{ id: 'v1', text: mine(ctx), score: 1 }],
      },
      workflowStore: {
        list: (ctx?: { orgId?: string }) => (org(ctx) === 'acme' ? [...defs.values()] : []),
        get: (n: string, ctx?: { orgId?: string }) => (org(ctx) === 'acme' ? defs.get(n) : undefined),
        set: (_d: unknown, ctx?: { orgId?: string }) => rec('workflowStore.set', ctx, undefined),
        delete: (_n: string, ctx?: { orgId?: string }) => rec('workflowStore.delete', ctx, undefined),
      },
    };
  };
  type Kind = keyof ReturnType<typeof stores>;
  const kinds: Kind[] = ['queue', 'events', 'cache', 'vectors', 'workflowStore'];
  const shared = { queue: { listJobs: () => [{ id: 'j1', type: MARKER, status: 'done', attempts: 1 }] } };
  return {
    ...(optIn
      ? Object.fromEntries(kinds.map((k) => [k, (scope: { orgId?: string }) => stores(scope)[k]]))
      : stores(null)),
    /**
     * A host whose function IGNORES the organization and hands back one shared store. Studio cannot
     * detect this and does not try — it obtained a store "for" each organization and the host gave it
     * the same one — so it is kept as a separate fixture and the block below asserts the difference.
     */
    __dishonest: { queue: () => shared.queue },
  } as Record<string, unknown>;
}

/**
 * Every optional surface is wired.
 *
 * An unwired surface answers 501 to BOTH callers, which is indistinguishable from isolation and puts
 * the route in the uncontrolled pile for a reason that has nothing to do with organizations. Fourteen
 * routes were sitting there purely because the fixture had not enabled the feature.
 */
/** What the optimizer stand-in answers: the inputs of the agent's runs the handed reader can see. */
async function optimizerSeen(journal: any, agent: string) {
  const page = await journal.listRunsPaged({ agent, limit: 100 });
  return { runs: await Promise.all(page.items.map(async (r: any) => (await frozenRequestOf(journal, r.runId))?.input?.prompt)) };
}

async function makeApi(optIn = false) {
  const journal = await seeded();
  // The host's conversation store, kept by the fake itself: one entry per (organization, thread), the organization being the
  // one the reader it is handed is scoped to AT THE CALL (the factory is handed the ALS-aware reader). A thread of a
  // host's own store is not a row of Studio's, so the controls below read this state where the write landed.
  const memState = new Map<string, unknown>();
  for (const org of ['acme', 'globex']) {
    const text = org === 'acme' ? MARKER : 'GLOBEX-OWN';
    memState.set(`${org}:threads`, [{ id: `t-${org}`, title: text }]);
    memState.set(`${org}:thread:t-${org}`, [{ role: 'user', content: text }]);
    memState.set(`${org}:wm:t-${org}`, text);
  }
  const mem = (j: object) => {
    // The organization of the call is read from the reader it is handed (ALS-aware: it lists only the calling organization's
    // runs). A reader that listed both organizations' runs would name no organization here, so the control would fail.
    const k = async (rest: string) => {
      const seen = new Set((await (j as { listRuns(): Promise<Array<{ runId: string }>> }).listRuns()).flatMap((r) => (r.runId.startsWith('r-globex') ? ['globex'] : r.runId.startsWith('r-acme') ? ['acme'] : [])));
      return `${seen.size === 1 ? [...seen][0] : '<ambiguous>'}:${rest}`;
    };
    return {
      listAllThreads: async () => (memState.get(await k('threads')) as unknown[]) ?? [],
      getMessages: async (id: string) => (memState.get(await k(`thread:${id}`)) as unknown[]) ?? [],
      getWorkingMemory: async (id: string) => memState.get(await k(`wm:${id}`)) as string | undefined,
      updateThread: async (id: string, patch: unknown) => { memState.set(await k(`thread-meta:${id}`), patch); },
      deleteThread: async (id: string) => { memState.set(await k(`thread:${id}`), []); },
      truncateMessagesAfter: async (id: string) => { memState.set(await k(`thread:${id}`), []); return 1; },
      appendMessages: async () => {},
    };
  };
  const api = createStudioApi({
    // The studio's OWN compiler, from its `./workflow` sub-export — one import and one option. Without it
    // `canRunManaged` is false and both run routes answer 501 to everybody, which is not an ownership
    // control. Measured with it wired: acme 200, globex 404 'workflow not found'.
    compileWorkflow: compileManagedWorkflow,
    reader: journal,
    auth: authProvider,
    org: {},
    // A plain boolean, not a host object — `GET /a2a-network` answers `[]` to everybody without it
    // (server.ts:3775) without reading any data at all, which is a 200 that looks like isolation.
    a2a: true,
    // RECORDED, like `chat` and `gnl.run`. Both answer a constant to every caller, so the organization
    // they were TOLD about is the only observable — and an unrecorded constant is how the fork route's
    // and the compensate route's ctx went unexamined through four rounds of this suite.
    resume: async (_id: string, _a: unknown, ctx?: { orgId?: string }) => rec('resume', ctx, {}),
    compensate: async (_id: string, _o?: unknown, ctx?: { orgId?: string }) => rec('compensate', ctx, { ok: true }),
    otelExport: async (runId: string) => ({ ok: true, target: runId }),
    optimizer: {
      catalog: () => ({ agents: ['support'], models: ['openai/gpt-4o-mini'] }),
      diagnose: async (j: any, agent: string) => optimizerSeen(j, agent),
      replay: async (j: any, req: { agent: string }) => optimizerSeen(j, req.agent),
      history: async (j: any, agent: string) => optimizerSeen(j, agent),
      report: async (j: any, agent: string) => ({ markdown: JSON.stringify(await optimizerSeen(j, agent)) }),
    },
    // The lab stand-in answers with the record of the run it was asked about, read through the reader it
    // was handed — so a stranger naming acme's run sees nothing of it.
    lab: {
      catalog: () => ({ agents: ['support'], models: ['openai/gpt-4o-mini'] }),
      plan: async (j: any, req: { runId: string }) => ({ input: (await frozenRequestOf(j, req.runId))?.input }),
      explain: async (j: any, req: { runId: string }) => ({ input: (await frozenRequestOf(j, req.runId))?.input }),
      capsuleBase: async (j: any, req: { runId: string }) => ({ input: (await frozenRequestOf(j, req.runId))?.input }),
      capsule: async (j: any, req: { runId: string }) => ({ input: (await frozenRequestOf(j, req.runId))?.input }),
      // The runs the reader it was handed can list: a stranger's reader lists the stranger's own.
      threadPlan: async (j: any) => { const runs = await j.listRuns(); return { total: runs.length, turns: runs.map((r: { runId: string }) => ({ runId: r.runId, agent: r.runId })) }; },
      thread: async (j: any, req: { runId: string }) => ({ input: (await frozenRequestOf(j, req.runId))?.input }),
      prunePlan: async (j: any, req: { runId: string }) => ({ input: (await frozenRequestOf(j, req.runId))?.input }),
      prune: async (j: any, req: { runId: string }) => ({ input: (await frozenRequestOf(j, req.runId))?.input }),
      wordsPlan: async (j: any, req: { runId: string }) => ({ input: (await frozenRequestOf(j, req.runId))?.input }),
      words: async (j: any, req: { runId: string }) => ({ input: (await frozenRequestOf(j, req.runId))?.input }),
      scenarios: () => [],
      formPlan: (req: unknown) => req,
      bestForm: async (req: unknown) => req,
    },
    // `chat` is a FUNCTION, not an object with `.send` — the route calls `chat(message, {runId}, ctx)`.
    // An earlier fixture used `{ send }`, which produced "chat is not a function" and left the route
    // looking uncontrollable when it was simply never reached.
    chat: async (_m: string, _o: unknown, ctx?: { orgId?: string }) => rec('chat', ctx, { text: 'chat-ok' }),
    scorers: { list: () => [{ name: 'quality' }], score: async () => ({ quality: 1 }) },
    // Scoped by the org the store is asked about, the way a real user store is.
    /**
     * Returns EVERY user when called without an organization — which is how the routes call it. All
     * four `/users` handlers do `opts.users.list()` unscoped and filter in the handler against the
     * caller's own `orgId`. An earlier fixture returned `[]` for the unscoped call, so `target` was
     * never found, the `target.orgId !== own` guard never fired, and a stranger's delete came back 200:
     * the fixture defeated the very check the route exists for.
     */
    users: {
      list: async (orgId?: string) => [
        { id: 'u-acme', email: MARKER, roles: ['admin'], orgId: 'acme' },
        { id: 'u-globex', email: 'GLOBEX-OWN', roles: ['admin'], orgId: 'globex' },
      ].filter((u) => orgId === undefined || u.orgId === orgId),
      // `{ user, token }` — NOT a flat user. The route reads `created.user.id` for its audit row, so a
      // flat return threw "Cannot read properties of undefined (reading 'id')" and POST /users answered
      // 400 to its OWNER. That is what the route's recorded reason had been describing: a fixture whose
      // create() had the wrong shape, not a route with nothing to compare against.
      create: async (u: Record<string, unknown>) => ({ user: { ...u, id: 'u-new' }, token: 't-new' }),
      update: async (id: string, patch: Record<string, unknown>) => ({ id, ...patch, roles: ['admin'] }),
      remove: async () => {},
      revoke: async () => {},
    },
    datasets: {
      list: () => [{ id: 'd-acme', size: 1 }],
      run: async (_id: string, _o?: unknown, ctx?: { orgId?: string }) => rec('datasets.run', ctx, { ok: true, results: [] }),
    },
    // A FACTORY, not an object: it is handed the org-scoped reader, so threads isolate. A `memory`
    // object is refused to organizations; `memory` as a function of the organization is served — see
    // the block at the end of this file.
    memoryFactory: mem,
    gnl: {
      // Agents carry `orgs`, because `GET /agents` filters with `agentVisibleToOrg`. A fixture whose
      // agents are all global makes that filter invisible: both callers see the same list, and the
      // route looks uncontrollable when it is simply never exercised.
      listAgents: () => [{ name: 'acme-only-agent', orgs: ['acme'] }, { name: 'shared-agent' }],
      run: async (_n: string, _o: unknown, ctx?: { orgId?: string }) => rec('gnl.run', ctx, { text: 'ok' }),
      // RECORDED, like its non-streaming sibling. The streamed BODY is unusable as a control — a stub
      // runner writes the same frames to everybody — but `gnl.stream` is handed `{ orgId: callerOrg(c) }`
      // exactly as `gnl.run` is (server.ts:3054), so the organization the runner was TOLD about is a
      // real observable. It was left unrecorded, which is why the route read as uncontrollable.
      stream: async (_n: string, _o: unknown, ctx?: { orgId?: string }) =>
        rec('gnl.stream', ctx, { textStream: (async function* () { yield 'ok'; })() }),
      listTools: () => [{ name: 'acme-tool' }],
      runTool: async (_n: string, _i: unknown, _o?: unknown, ctx?: { orgId?: string }) => rec('gnl.runTool', ctx, { ok: true }),
      // NOT empty. Both run routes branch on `isCode`, and with no code workflow in existence the
      // `isCode` half never ran in this suite — which is exactly where the missing ctx was.
      listWorkflows: () => [{ name: 'code-wf' }],
      runWorkflow: async (_n: string, _i: unknown, _o?: unknown, ctx?: { orgId?: string }) =>
        rec('gnl.runWorkflow', ctx, { runId: 'r-code', output: {}, suspended: false, steps: [] }),
    },
    ...(({ __dishonest: _d, ...rest }) => rest)(hostObjects(optIn) as never),
  } as never) as unknown as ((r: Request) => Promise<Response>) & { routeTable: readonly { method: string; path: string }[] };
  return { api, journal, memState };
}

/** Reads a response body, giving up on an open stream rather than hanging. */
async function bodyOf(res: Response, ms = 1200): Promise<string> {
  try {
    return await Promise.race([
      res.text(),
      new Promise<string>((resolve) => setTimeout(() => resolve('<<stream did not end>>'), ms)),
    ]);
  } catch { return '<<body unreadable>>'; }
}

/**
 * Query parameters a route VALIDATES before doing anything — the same reasoning as the generic body
 * below, for the routes whose required arguments do not live in the path. `GET /dead-events` answers
 * 400 without a topic AND a consumer (a topic fans out, so neither alone names a list), and a 400 to
 * both callers is indistinguishable from isolation.
 */
const QUERY: Record<string, string> = {
  'GET /dead-events': '?topic=orders.created&consumer=acme-consumer',
  // This host has no `userErasure`: without the flag the delete is refused (409) for owner and stranger
  // alike, for a reason that has nothing to do with organizations.
  'DELETE /users/:id': '?keepData=true',
  // The agent to diagnose; it must be one the host optimizer offers.
  'GET /optimizer/diagnosis': '?agent=support',
  'GET /optimizer/history': '?agent=support',
  'GET /optimizer/report': '?agent=support',
  'GET /lab/plan': '?runId=r-acme&model=openai/gpt-4o-mini',
  'GET /lab/capsule': '?runId=r-acme',
  'GET /lab/thread-plan': '?threadId=t-acme&model=openai/gpt-4o-mini',
  'GET /lab/prune-plan': '?runId=r-acme&model=openai/gpt-4o-mini',
  'GET /lab/words-plan': '?runId=r-acme&model=openai/gpt-4o-mini',
};

async function drive(api: (r: Request) => Promise<Response>, route: { method: string; path: string }, who: Record<string, string>) {
  const init: RequestInit = { method: route.method, headers: { ...who } };
  if (!['GET', 'HEAD'].includes(route.method)) {
    init.headers = { ...who, 'content-type': 'application/json' };
    // A generic body plus the fields specific routes VALIDATE before doing anything. Without them the
    // route answers 400 to both callers, which is indistinguishable from isolation and quietly parks
    // the route in the uncontrolled pile for a reason that has nothing to do with organizations.
    init.body = JSON.stringify({
      runId: 'r-acme', name: 'acme-workflow', input: {}, query: 'x', prompt: 'x', steps: [],
      message: 'hello', model: 'openai/gpt-4o-mini', afterIndex: 0, upto: 1, id: 'x',
      // v2 is the DRAFT; v1 is active. `promote` reads `body.version`, so promoting v2 is a real state
      // change whose effect can be observed — promoting the already-active v1 changes nothing.
      version: 2,
      // `PATCH /users/:id` refuses a body with nothing to change ("nothing to update"), which reads as
      // a refusal of the CALLER rather than of the request.
      roles: ['viewer'],
      // Acme's ORGANIZATION, substituted the same way acme's path ids are. `POST /users` is the only
      // handler that reads `body.orgId` (grepped), and it is the field the route compares against the
      // calling identity — so a stranger sending it is the universal probe in body form.
      orgId: 'acme',
      // `POST /dead-events/release` addresses a record by the TRIPLE (topic, consumer, id) — `id`
      // alone is already above, and without the other two the route 400s before reaching the host.
      topic: 'orders.created', consumer: 'acme-consumer',
      // `POST /optimizer/replay` names the agent (and the model, above) it replays; both must be offered.
      agent: 'support',
      // `POST /lab/thread` refuses a diagnosis with no expectation before it reads a run.
      expect: { calls: [{ toolName: 'refund' }] },
      // `POST /lab/prune` names the section to remove and the new messages; `POST /lab/words` the tool and the words.
      remove: 'system 1', prompts: ['x'], tool: 'refund', words: ['x'],
      // Running a managed workflow BEGINS a run: `r-acme` is an agent run of acme's, and a workflow may
      // not write under another target's id (refused at its birth — the target rule). Its own id.
      ...(/^\/workflows\/:name\/run(-stream)?$/.test(route.path) ? { runId: 'wf-run-acme' } : {}),
    });
  }
  const res = await Promise.race([
    api(new Request(`http://x${concrete(route.path)}${QUERY[`${route.method} ${route.path}`] ?? ''}`, init)),
    new Promise<Response>((resolve) => setTimeout(() => resolve(new Response('<<no response>>', { status: 599 })), 4000)),
  ]);
  return { status: res.status, body: await bodyOf(res) };
}

/** Every row acme owns, per table, as JSON (the store's rows with an `org_id` of `acme`), plus acme's entries of the host's own conversation store. */
const snapshot = async (j: InMemoryJournal, memState: Map<string, unknown>) => {
  const sc = await scopeOf(j, 'snapshot');
  const e: any = engineOf(sc.store);
  const tabs = ((await e.query(`SELECT m.name AS tab FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type = 'table' AND c.name = 'org_id' ORDER BY m.name`, [])).rows as Array<{ tab: string }>).map((t) => t.tab);
  const out: Record<string, string> = {};
  const show = (_k: string, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v instanceof Uint8Array ? `0x${Buffer.from(v).toString('hex')}` : v);
  for (const tab of tabs) {
    const rows = ((await e.query(`SELECT * FROM "${tab}" WHERE org_id = 'acme'`, [])).rows as unknown[]).map((r) => JSON.stringify(r, show)).sort();
    rows.forEach((r, i) => { out[`${tab}#${i}`] = r; });
  }
  for (const [k, v] of memState) if (k.startsWith('acme:')) out[`host:${k}`] = JSON.stringify(v);
  return out;
};

describe('the conformance table covers the router exactly', () => {
  it('every route the handler serves has a verdict', async () => {
    const { api } = await makeApi();
    const inventory = api.routeTable.map((r) => `${r.method} ${r.path}`);
    const unclassified = inventory.filter((r) => !(r in VERDICTS));

    expect(inventory.length, 'the inventory is empty — the suite would pass vacuously').toBeGreaterThan(50);
    expect(unclassified,
      'a route has no cross-org verdict. That is the defect this suite exists to catch: an unexamined '
      + 'route is exactly how every previous isolation gap shipped. Add it to VERDICTS with a reason.')
      .toEqual([]);
  });

  it('and no verdict names a route that no longer exists', async () => {
    const { api } = await makeApi();
    const inventory = new Set(api.routeTable.map((r) => `${r.method} ${r.path}`));
    expect(Object.keys(VERDICTS).filter((k) => !inventory.has(k)), 'a stale verdict outlived its route').toEqual([]);
  });

  it('and nothing is left as "we did not check"', () => {
    const undecided = Object.entries(VERDICTS).filter(([, v]) => v.verdict === 'undecided').map(([k, v]) => `${k}: ${v.why}`);
    expect(undecided, 'a route needs a product decision before it can be claimed conformant').toEqual([]);
  });

  it('and every verdict carries a reason', () => {
    expect(Object.entries(VERDICTS).filter(([, v]) => !v.why || v.why.length < 10).map(([k]) => k)).toEqual([]);
  });
});

describe("one organization's request cannot reach another's data", () => {
  // The read direction, over every route in the inventory at once. Reported as a list so a failure
  // names every offending route rather than stopping at the first.
  it('no route returns acme data to globex', async () => {
    const { api } = await makeApi();
    const leaks: string[] = [];
    for (const r of api.routeTable) {
      const { status, body } = await drive(api, r, AS.globex);
      if (body.includes(MARKER)) leaks.push(`${r.method} ${r.path} -> ${status} leaked`);
    }
    expect(leaks, 'a route served one organization the contents of another').toEqual([]);
  }, 120_000);

  // The write direction. A read-only probe cannot see `POST /runs/org:globex:victim/cancel`.
  it('no globex request modifies an acme row', async () => {
    const { api, journal, memState } = await makeApi();
    const before = await snapshot(journal, memState);
    expect(Object.keys(before).length, 'acme owns rows, or the comparison below is vacuous').toBeGreaterThan(20);

    for (const r of api.routeTable) await drive(api, r, AS.globex);

    const after = await snapshot(journal, memState);
    const changed = Object.keys(before).filter((k) => before[k] !== after[k]);
    const removed = Object.keys(before).filter((k) => !(k in after));
    expect([...changed, ...removed], 'a request from one organization altered another\'s stored data').toEqual([]);
  }, 120_000);
});

describe('platform-admin routes refuse an organization-bound caller', () => {
  const platform = Object.entries(VERDICTS).filter(([, v]) => v.verdict === 'platform-admin').map(([k]) => k);

  it('there are some, or this block is vacuous', () => {
    expect(platform.length).toBeGreaterThan(5);
  });

  it.each(platform)('%s', async (key) => {
    const { api } = await makeApi();
    const [method, ...rest] = key.split(' ');
    const route = { method: method!, path: rest.join(' ') };
    const { status } = await drive(api, route, AS.globex);

    expect(status, 'an organization-bound caller reached a platform-level surface').toBe(403);
  }, 30_000);
});

describe('the ownership control — acme must SEE what globex must not', () => {
  // Without this, "no leak" is satisfied by a route that answers nothing to anyone. The control is
  // generic rather than per-route: acme's answer must SUCCEED and must DIFFER from globex's for the
  // same request. Two identical answers mean either both are refused (over-refusal) or both leak.
  // Measured, not assumed: every org-scoped route was driven as both callers and this is the set where
  // acme SUCCEEDS and its answer DIFFERS from globex's. Routes were removed from earlier drafts when
  // they answered both callers identically (`GET /runs/:id/cost`, `GET /a2a-network`, `GET /approvals`
  // at the time) — a control that cannot tell the two apart is a control in name only.
  const CONTROLLED: string[] = [
    'GET /a2a-network', 'GET /approvals', 'GET /audit', 'GET /workflows/:name/runs',
    'GET /agents', 'GET /users', 'DELETE /users/:id', 'PATCH /users/:id', 'POST /users/:id/revoke',
    'POST /cache/invalidate', 'GET /cache/stats',
    'GET /jobs', 'POST /jobs/:id/retry', 'POST /knowledge/search', 'GET /managed-agents',
    'GET /dead-events', 'GET /dead-events/topics',
    'GET /metrics', 'GET /metrics/runs', 'GET /organizations', 'GET /retention/orphans',
    'GET /runs', 'GET /runs/:id', 'POST /runs/:id/cancel', 'POST /runs/:id/compensate',
    'GET /runs/:id/cost', 'GET /runs/:id/diff',
    'GET /runs/:id/incidents', 'GET /runs/:id/network', 'GET /runs/:id/processors',
    'GET /scheduler/triggers', 'GET /runs/:id/memory-context',
    'POST /runs/:id/otel-export', 'GET /runs/:id/regression/:otherId', 'POST /runs/:id/resume',
    'GET /optimizer/diagnosis', 'POST /optimizer/replay', 'GET /optimizer/history', 'GET /optimizer/report',
    'GET /lab/plan', 'POST /lab/explain', 'GET /lab/capsule', 'POST /lab/capsule', 'GET /lab/thread-plan', 'POST /lab/thread',
    'GET /lab/prune-plan', 'POST /lab/prune', 'GET /lab/words-plan', 'POST /lab/words',
    'POST /runs/:id/score', 'GET /runs/:id/scores', 'GET /runs/:id/state', 'GET /runs/:id/trace',
    'POST /users',
    'GET /threads', 'GET /threads/:id/messages', 'GET /threads/:id/working-memory',
    'GET /workflows', 'GET /workflows/:name/def',     'GET /workflows/run/:runId', 'GET /workflows/runs', 'POST /workflows/runs/:id/cancel',
  ];

  /**
   * Controlled by an explicit REFUSAL, for routes whose successful answer embeds a nondeterministic
   * value, so "the two bodies differ" is not evidence of anything.
   *
   * The first was `POST /runs/:id/regression` (removed: a run played again is the Lab's capsule), which
   * answered `{ newRunId: "<id>:replay:<Date.now()>:0", ... }`. Measured: with every caller's organization
   * forced to `acme` (a total collapse of the boundary) globex successfully replayed acme's run — and the
   * by-answer control still PASSED, because the two timestamps differed. The assertion was riding along
   * on the clock. What actually separates owner from stranger is that the stranger cannot find the run.
   */
  const REFUSAL_CONTROLLED = [
    // `/run` answers a `runId` built from `Date.now()`, and `/run-stream` answers an SSE
    // body whose frames carry it too — so "the bodies differ" would be true even on a total leak.
    'POST /workflows/:name/run', 'POST /workflows/:name/run-stream',
    // Both fork routes answer `newRunId: "<src>:fork:<Date.now()>"`. They had been by-answer controls,
    // and the surviving-mutant evidence is what moved them: with every caller collapsed onto acme,
    // neither noticed — two forks of the same run one millisecond apart differ, so the assertion was
    // satisfied by the clock rather than by the boundary. Measured honestly, acme gets 200 and globex
    // gets 404, so the refusal is the real observable.
    'POST /runs/:id/fork', 'POST /workflows/:name/runs/:id/fork'];

  /** Controlled by the recorded host call instead of the body — see the write-route block below. */
  const WRITE_CONTROLLED = ['POST /workflows', 'PUT /workflows/:name', 'DELETE /workflows/:name',
    'POST /agents/:name/run', 'POST /tools/:name/execute', 'POST /chat', 'POST /datasets/:id/run',
    // Answers a bare `{ok:true}` to both callers, exactly like `POST /jobs/:id/retry` — the observable
    // is which organization the host was told about when the release was handed over.
    'POST /dead-events/release',
    // Moved out of UNCONTROLLED_REASONS. Its recorded reason ("streamed body, and the stub runner
    // answers identically") described the RESPONSE, and the response really is unusable — but the route
    // hands `gnl.stream` the caller's organization the same way `/agents/:name/run` hands it to
    // `gnl.run`, and that call was simply never recorded by the fixture.
    'POST /agents/:name/stream'];

  /**
   * Controlled by the EFFECT the request had, for routes that answer a constant.
   *
   * `PATCH`/`DELETE /threads/:id` and `DELETE /threads/:id/messages` all answer `{ok:true}` to
   * everybody, so no comparison of bodies can ever separate the owner from a stranger. Their seams
   * (`updateThread`, `deleteThread`, `truncateMessagesAfter`) receive only a threadId — no organization —
   * because isolation comes from the ALS-scoped journal the conversation store is built over.
   *
   * So the observable is WHERE THE WRITE LANDED. The owner's mutation must reach the owner's key, and
   * a stranger issuing the identical request must not.
   *
   * The last two invert the direction: they answer nothing useful and write nothing at all, so the
   * effect is WHICH ORGANIZATION'S WRITE THE ROUTE REACTED TO. An SSE stream opened by globex must move
   * when globex's runs change and stay silent when acme's do — see the live-stream block below.
   */
  const EFFECT_CONTROLLED = ['PATCH /threads/:id', 'DELETE /threads/:id', 'DELETE /threads/:id/messages',
    'DELETE /managed-agents/:name', 'POST /managed-agents/:name/promote',
    'DELETE /managed-agents/:name/versions/:version', 'POST /managed-agents',
    'GET /events', 'POST /auth/sse-ticket'];

  // The OPT-IN fixture: routes backed by a host object are refused entirely without it, and a 403 to
  // both callers is not an ownership control. This is the configuration in which they serve at all.
  it.each(CONTROLLED)('%s answers its owner, and differently from a stranger', async (key) => {
    const { api } = await makeApi(true);
    const [method, ...rest] = key.split(' ');
    const route = { method: method!, path: rest.join(' ') };
    const owner = await drive(api, route, AS.acme);
    const stranger = await drive(api, route, AS.globex);

    expect(owner.status, `${key} refused the organization that owns the data`).toBeLessThan(400);
    expect(owner.body, `${key} answers its owner and a stranger identically — the leak probe passes for the wrong reason`)
      .not.toBe(stranger.body);
  }, 30_000);

  it.each(REFUSAL_CONTROLLED)('%s serves its owner and refuses a stranger outright', async (key) => {
    const [method, ...rest] = key.split(' ');
    const route = { method: method!, path: rest.join(' ') };
    // A fresh fixture per caller: this route WRITES a replay run, so sharing one would let the owner's
    // replay change what the stranger's request sees.
    const owner = await drive((await makeApi(true)).api, route, AS.acme);
    const stranger = await drive((await makeApi(true)).api, route, AS.globex);

    // The refusal assertion FIRST: it is the one that carries the ownership claim.
    expect(stranger.status, `${key} served a stranger — body was ${stranger.body.slice(0, 120)}`)
      .toBeGreaterThanOrEqual(400);
    expect(owner.status, `${key} refused the organization that owns the data`).toBeLessThan(400);
  }, 30_000);

  /**
   * Why `POST /auth/sse-ticket` cannot be a by-answer control — asserted, not just asserted-about.
   *
   * This is a real property in its own right (a single-use ticket that repeated would be a replayable
   * credential), and it is the exact reason a body comparison proves nothing there: if two tickets from
   * the SAME caller differ, then two tickets from different callers differing is not evidence about
   * organizations. Anyone tempted to move the route back into CONTROLLED runs into this first.
   */
  it('POST /auth/sse-ticket answers differently to the SAME caller, so its two bodies never match', async () => {
    const { api } = await makeApi(true);
    const ask = async () => (await (await api(new Request('http://x/auth/sse-ticket',
      { method: 'POST', headers: AS.acme }))).json()) as { ticket: string };
    const a = await ask();
    const b = await ask();
    expect(a.ticket, 'a single-use SSE ticket repeated for the same caller — it is replayable')
      .not.toBe(b.ticket);
  }, 30_000);

  /**
   * THE LIVE STREAM, controlled by whose write it reacted to.
   *
   * Under an organization the stream reads the CHANGE FEED (`listRunsChangedSince`, which `withOrg`
   * bridges with the organization's run id range), so its frame is the informative one — `{ runIds }`
   * naming the runs that changed, ids as the organization sees them. Before the feed, these callers got
   * the content-free legacy `data: runs` frame (`withOrg` does not bridge `countRunsByStatus`, so the
   * cheap signal was unavailable), and no comparison of bodies could separate owner from stranger.
   *
   * Observed here: the stream's REACTION and, now, its WORDS. A stranger's write must leave the stream
   * silent; the caller's own write must move it (or the silence is a dead stream rather than
   * isolation) and must name the caller's run and no one else's. The feed's first read is a silent
   * baseline, as the informative path's always was.
   */
  describe('a live stream follows only its own organization', () => {
    /** `EVENTS_POLL_MS` in server.ts — one tick of the poll loop. */
    const POLL_MS = 2000;

    /** A run that appears: admitted on the store and completed, which is what the change feed (`listRunsChangedSince`) reads. */
    async function addRun(j: InMemoryJournal, org: string, run: string) {
      const view = withOrg(j, org);
      const epoch = await seedModelStep(view, run, { content: [{ type: 'text', text: 'later' }], finishReason: 'stop', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }, { end: 'open', entityName: 'later' });
      await freezeRun(view, run, epoch, { prompt: 'later' });
      await completeRunOnStore(view as never, run, epoch);
    }

    /**
     * Collects frames off a live SSE response in the background.
     *
     * Reading frame-by-frame with a per-read timeout does not work here: cancelling the reader to break
     * out of one read kills it for every later read too, so the second phase always looked silent. That
     * false negative is the reason this pumps into an array instead — the ABSENCE of a frame has to be
     * measurable without touching the reader.
     */
    function watchSse(res: Response) {
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      const frames: string[] = [];
      void (async () => {
        try {
          for (;;) { const { value, done } = await reader.read(); if (done) break; if (value) frames.push(dec.decode(value)); }
        } catch { /* cancelled — the poll loop never ends on its own */ }
      })();
      return {
        frames,
        /** Waits until `n` frames have arrived or `ms` elapses, whichever comes first. */
        until: async (n: number, ms: number) => {
          const stop = Date.now() + ms;
          while (frames.length < n && Date.now() < stop) await new Promise((r) => setTimeout(r, 25));
        },
        close: () => reader.cancel().catch(() => {}),
      };
    }

    /**
     * The shared body of both cases: a globex-scoped stream, an acme write it must not see, then a
     * globex write it must.
     */
    async function assertFollowsOnlyGlobex(res: Response, journal: InMemoryJournal, what: string) {
      expect(res.status, `${what} did not open a stream at all`).toBe(200);
      const w = watchSse(res);
      try {
        // The baseline read is silent; give it a tick and a half to have happened.
        await new Promise((r) => setTimeout(r, 1.5 * POLL_MS));
        const baseline = w.frames.length;

        // ACME changes. A globex-scoped stream is not entitled to know.
        await addRun(journal, 'acme', 'r-acme-late');
        await new Promise((r) => setTimeout(r, 2.5 * POLL_MS));
        expect(w.frames.length,
          `${what} pushed a frame to globex because ACME's data changed — the stream is not org-scoped`)
          .toBe(baseline);

        // GLOBEX changes. Its own stream must move, or the silence above is a dead stream.
        await addRun(journal, 'globex', 'r-globex-late');
        await w.until(baseline + 1, 5 * POLL_MS);
        expect(w.frames.length,
          `${what} never told globex about globex's own change — the isolation above is a stalled stream`)
          .toBeGreaterThan(baseline);
        const said = w.frames.slice(baseline).join('');
        expect(said, `${what} did not name globex's run`).toContain('"r-globex-late"');
        expect(said, `${what} named an acme run to globex`).not.toContain('acme');
      } finally {
        await w.close();
      }
    }

    it('GET /events pushes on the calling organization\'s changes and no one else\'s', async () => {
      const { api, journal } = await makeApi(true);
      const res = await api(new Request('http://x/events', { headers: AS.globex }));
      await assertFollowsOnlyGlobex(res, journal, 'GET /events');
    }, 60_000);

    /**
     * `POST /auth/sse-ticket`, controlled by what the ticket UNLOCKS rather than by its bytes.
     *
     * The body is `{ ticket: randomUUID(), expiresAt: Date.now() + TTL }` — two callers always differ,
     * and so do two requests from the SAME caller (asserted above), which is why the by-answer control
     * was removed and must stay removed. But `issueSseTicket` stores `{ principal, expiresAt }`
     * (server.ts:2342) and `/events` scopes the whole stream with `orgALS.run(principal?.orgId, run)`
     * (server.ts:2426/2486), so the ticket's organization decides which data the redeemed stream can
     * see. That binding is not random, and it is what this asserts.
     *
     * The redemption deliberately carries NO authorization header — an EventSource cannot send one,
     * which is the entire reason the ticket exists — so the ticket is the only thing scoping the stream.
     * Both calls go through the SAME `makeApi()` instance because `sseTickets` is a Map in that
     * closure and the ticket is consumed on first use (server.ts:2350).
     */
    it('POST /auth/sse-ticket mints a ticket that unlocks only the issuing organization', async () => {
      const { api, journal } = await makeApi(true);
      const { ticket } = await (await api(new Request('http://x/auth/sse-ticket',
        { method: 'POST', headers: AS.globex }))).json() as { ticket: string };

      const res = await api(new Request(`http://x/events?ticket=${encodeURIComponent(ticket)}`));
      await assertFollowsOnlyGlobex(res, journal, 'a ticket issued to globex');
    }, 60_000);
  });

  /**
   * The honest accounting — and it is now EMPTY. Every org-scoped route carries an ownership control.
   *
   * Kept rather than deleted, because the assertion below is what forces a FUTURE gap to say why it
   * exists instead of quietly lowering the number. Seven routes have passed through here and every one
   * of them left for the same reason: the recorded reason described the FIXTURE or the RESPONSE, and
   * neither is the route.
   *   `/a2a-network`, `/audit`, `/approvals`, `/workflows/:name/runs` answered `[]` to both callers
   *   because nothing of the shape each reads was seeded, and `[] !== []` is false.
   *   `POST /agents/:name/stream` was recorded as "streamed body, and the stub runner answers
   *   identically". True of the RESPONSE, and irrelevant: the route hands `gnl.stream` the caller's
   *   organization (server.ts:3054) exactly as `/run` hands it to `gnl.run`, and the fixture's stub
   *   was throwing the argument away.
   *   `GET /events` and `POST /auth/sse-ticket` were recorded as uncontrollable because their frames
   *   carry no organization data. Re-measured, that is still exactly true, and so is the reason it did
   *   not matter — see the live-stream block above for both measurements.
   *
   * A route removed from a control belongs here WITH the measurement that removed it. The last round
   * did that for `POST /auth/sse-ticket` and it was the right call on the evidence it had; what it did
   * not have was a second observable.
   */
  const UNCONTROLLED_REASONS: Record<string, string> = {
    // Read-only aggregation over the org-scoped `rw` reader (FAZ-8, K24: deliberately moved OFF the
    // raw reader). No caller-supplied id reaches a journal key — the route scans `<org>:`-prefixed
    // runs only and returns counts/recents, so there is no per-id ownership to exercise; the
    // leak-check above already proves a stranger org reads its own (empty) aggregate, and the
    // scoped-reader wiring is pinned by studio-semantic-guard.test.ts.
    'GET /semantic-guard': 'aggregate read over the org-scoped reader; no per-id surface to own',
    // Controlled by a dedicated block at the end of this file, which seeds a step in doubt in BOTH organizations: the corpus above
    // has none, and the generic body names no step key, so a by-answer comparison here would compare two 400s.
    'GET /steps-in-doubt': "proven by the block 'a step in doubt belongs to its organization': each organization lists only its own step",
    'POST /steps-in-doubt/answer': "proven by the block 'a step in doubt belongs to its organization': a stranger is told 404 and nothing is written",
    // A list read through the org-scoped `rw` reader under the reserved `__lab__:exp:` prefix; the
    // fixture keeps no experiment, so there is nothing for acme to see. lab-endpoints.test.ts keeps one
    // for acme and shows globex's list empty.
    'GET /lab/experiments': "list over the org-scoped reader; the fixture keeps none — lab-endpoints.test.ts shows another organization's is empty",
    // The fixture's lab keeps no scenarios (it has no saveScenario: every scenario route answers 501 to both
    // callers). lab-scenario-routes.test.ts drives them over a real lab: acme's scenario is listed to acme
    // only, globex's copy of acme's run is not found (404), globex cannot remove it (404).
    'POST /lab/playground/scenarios/run': 'the fixture lab keeps no scenarios — it plays only those listed through the caller\'s scoped reader',
    'POST /lab/playground/scenario': 'the fixture lab keeps no scenarios — it writes through the caller\'s scoped view, as POST /lab/saved-scenarios does',
    'GET /lab/saved-scenarios': 'the fixture lab keeps no scenarios — lab-scenario-routes.test.ts shows another organization sees none of them',
    'POST /lab/saved-scenarios': 'the fixture lab keeps no scenarios — lab-scenario-routes.test.ts shows another organization cannot copy the run (404)',
    'PATCH /lab/saved-scenarios/:agent/:id': 'the fixture lab keeps no scenarios — lab-scenario-routes.test.ts shows another organization cannot change one (404)',
    'DELETE /lab/saved-scenarios/:agent/:id': 'the fixture lab keeps no scenarios — lab-scenario-routes.test.ts shows another organization cannot remove one (404)',
    'POST /lab/saved-scenarios/run': 'the fixture lab keeps no scenarios — it plays only those listed through the caller\'s scoped reader',
  };

  /**
   * The recorded-EFFECT control, for the routes whose answer is a constant.
   *
   * Each case drives the SAME request as both callers against the SAME thread id, and reads the
   * underlying journal to see where the write landed. Both halves are asserted: the owner's mutation
   * must reach the owner's key (or the control is vacuous), and the stranger's identical request must
   * leave it untouched (or it is a cross-organization write).
   */
  describe('routes that answer a constant are controlled by where the write landed', () => {
    const KEY = { acme: 'acme:thread:t-acme', globex: 'globex:thread:t-acme' };

    /** Seeds one message under BOTH organizations' copies of the same thread id. */
    async function seedBothThreads(memState: Map<string, unknown>) {
      memState.set(KEY.acme, [{ role: 'user', content: MARKER }]);
      memState.set(KEY.globex, [{ role: 'user', content: 'GLOBEX-OWN' }]);
    }

    it.each([
      ['DELETE /threads/:id', 'DELETE', '/threads/:id'],
      ['DELETE /threads/:id/messages', 'DELETE', '/threads/:id/messages'],
    ])('%s empties the caller\'s own thread and no one else\'s', async (_label, method, path) => {
      const { api, memState } = await makeApi(true);
      await seedBothThreads(memState);

      // The stranger first: its identical request must not touch acme's copy.
      await drive(api, { method, path }, AS.globex);
      expect(memState.get(KEY.acme),
        "a stranger's delete reached another organization's thread").toEqual([{ role: 'user', content: MARKER }]);

      // Then the owner: the same request must actually do something.
      await drive(api, { method, path }, AS.acme);
      expect(memState.get(KEY.acme),
        'the owner\'s delete did nothing — the isolation above is blanket refusal, not ownership').toEqual([]);
    }, 30_000);

    it('PATCH /threads/:id writes metadata under the caller\'s own organization', async () => {
      const { api, memState } = await makeApi(true);
      await seedBothThreads(memState);

      await drive(api, { method: 'PATCH', path: '/threads/:id' }, AS.acme);
      await drive(api, { method: 'PATCH', path: '/threads/:id' }, AS.globex);

      expect(memState.get('acme:thread-meta:t-acme'),
        'the owner\'s patch did not land under its own organization').toBeTruthy();
      expect(memState.get('globex:thread-meta:t-acme'),
        'the stranger\'s patch landed somewhere other than its own organization').toBeTruthy();
      // The two are separate rows: neither caller can see or overwrite the other's.
      expect(memState.get('acme:thread-meta:t-acme'))
        .not.toBe(memState.get('globex:thread-meta:t-acme'));
    }, 30_000);
  });

  /**
   * The `/users` routes carry their own organization check: each reads the whole store and compares
   * `target.orgId` against the caller's own, answering 403 when they differ. So the owner and a
   * stranger get genuinely different ANSWERS, and the control is the answer — no seam needed.
   */
  describe('user management is confined to the caller\'s own organization', () => {
    it.each([
      ['DELETE /users/:id', 'DELETE', '/users/:id'],
      ['PATCH /users/:id', 'PATCH', '/users/:id'],
      ['POST /users/:id/revoke', 'POST', '/users/:id/revoke'],
    ])('%s: the owner may act on its own member, a stranger may not', async (_label, method, path) => {
      const { api } = await makeApi(true);

      const owner = await drive(api, { method, path }, AS.acme);      // u-acme belongs to acme
      const stranger = await drive(api, { method, path }, AS.globex);

      expect(owner.status, "the owning organization could not act on its own member").toBeLessThan(400);
      expect(stranger.status, "another organization acted on a member that is not theirs").toBe(403);
      expect(stranger.body, 'the refusal does not say whose member it is').toMatch(/own org/);
    }, 30_000);

    it('GET /users lists only the caller\'s own members', async () => {
      const { api } = await makeApi(true);
      const acme = await drive(api, { method: 'GET', path: '/users' }, AS.acme);
      const globex = await drive(api, { method: 'GET', path: '/users' }, AS.globex);

      expect(acme.body, 'the owner cannot see its own member').toContain('u-acme');
      expect(acme.body, "another organization's member appeared in the list").not.toContain('u-globex');
      expect(globex.body).toContain('u-globex');
      expect(globex.body).not.toContain('u-acme');
    }, 30_000);
  });

  // `GET /agents` filters through `agentVisibleToOrg` — the same rule `agentGate` uses to answer an
  // identical 404 for "no such agent" and "not yours". An agent NAME is therefore a fact this route
  // must not disclose to a non-owning organization.
  it('GET /agents shows each organization only the agents it may run', async () => {
    const { api } = await makeApi(true);
    const acme = await drive(api, { method: 'GET', path: '/agents' }, AS.acme);
    const globex = await drive(api, { method: 'GET', path: '/agents' }, AS.globex);

    expect(acme.body, 'the owning organization lost its own agent').toContain('acme-only-agent');
    expect(globex.body, 'an agent name was disclosed to an organization that cannot run it')
      .not.toContain('acme-only-agent');
    expect(globex.body, 'the global agent disappeared for a non-owning caller').toContain('shared-agent');
  }, 30_000);

  /**
   * The RUNNER routes, controlled by the organization the runner was told about.
   *
   * These answer a constant — a stub runner returns the same body to everybody — so no comparison of
   * answers can separate the owner from a stranger. Each entry point now takes `ctx?: StudioCallbackCtx`
   * and studio passes the caller's organization, so the observable is what the runner was told.
   *
   * The caller's organization is bound to its IDENTITY here, not sent as `x-gnl-org`. Studio refuses an
   * explicit org header on any write (the v1 read-only rule), so a header-based fixture would be
   * measuring that refusal rather than reaching the runner at all.
   */
  it.each([
    ['POST /agents/:name/run', 'POST', '/agents/:name/run', 'gnl.run'],
    ['POST /tools/:name/execute', 'POST', '/tools/:name/execute', 'gnl.runTool'],
    ['POST /chat', 'POST', '/chat', 'chat'],
    ['POST /datasets/:id/run', 'POST', '/datasets/:id/run', 'datasets.run'],
    // The STREAMING sibling of the first row. Same seam, same argument, and the only reason it was not
    // here is that the fixture's `stream` stub discarded its `ctx` instead of recording it.
    ['POST /agents/:name/stream', 'POST', '/agents/:name/stream', 'gnl.stream'],
  ])('%s tells the runner which organization is asking', async (_label, method, path, what) => {
    const { api } = await makeApi(true);

    const start = hostCalls.length;
    await drive(api, { method, path }, AS.acme);
    const acmeCalls = hostCalls.slice(start).filter((c) => c.what === what);

    const mid = hostCalls.length;
    await drive(api, { method, path }, AS.globex);
    const globexCalls = hostCalls.slice(mid).filter((c) => c.what === what);

    expect(acmeCalls.length, `${what} was never called — the route did not reach the runner`).toBeGreaterThan(0);
    expect([...new Set(acmeCalls.map((c) => c.orgId))], `${what} was not told it was acting for acme`).toEqual(['acme']);
    expect(globexCalls.length, `${what} was never called for globex`).toBeGreaterThan(0);
    expect([...new Set(globexCalls.map((c) => c.orgId))],
      `${what} was told the wrong organization, or none at all — the runner cannot scope what it does`)
      .toEqual(['globex']);
  }, 30_000);

  /**
   * THE CALLER'S ORGANIZATION REACHES THE HOST — asserted for its own sake, separately from isolation.
   *
   * The table above compares two callers, which only works where BOTH reach the host. A route that
   * refuses a stranger (fork answers globex 404) never calls the seam for globex, so the comparison
   * cannot be made and the route lands in the refusal pile — proven isolated, and never asked whether
   * it told the host anything at all. That gap is not hypothetical: deleting the ctx argument at
   * server.ts:3163 (fork → resume), :3310 (compensate) and :4941 (run → runWorkflow) left this whole
   * suite green, and the sibling of the third, server.ts:5031, ships with no ctx at all.
   *
   * So this asks one question of the OWNER's request only: was the seam called, and was it told 'acme'.
   *
   * The two workflow rows name a CODE workflow explicitly rather than taking the probe's `:name`
   * substitution, which is always the MANAGED `acme-workflow`. Both routes branch on `isCode`, and the
   * probe only ever took the managed branch — the verdict text ("executes a managed definition")
   * describes exactly the half that was reachable.
   */
  describe.each([
    ['POST /runs/:id/fork', 'POST', '/runs/:id/fork', 'resume'],
    ['POST /runs/:id/compensate', 'POST', '/runs/:id/compensate', 'compensate'],
    ['POST /workflows/:name/run (code workflow)', 'POST', '/workflows/code-wf/run', 'gnl.runWorkflow'],
    ['POST /workflows/:name/run-stream (code workflow)', 'POST', '/workflows/code-wf/run-stream', 'gnl.runWorkflow'],
  ])('%s tells the host which organization is asking', (_label, method, path, what) => {
    it('the owner\'s request reaches the seam carrying its own organization', async () => {
      const { api } = await makeApi(true);

      const start = hostCalls.length;
      await drive(api, { method, path }, AS.acme);
      // The stream route hands the seam over inside the SSE body, after the response headers.
      await new Promise((r) => setTimeout(r, 150));
      const calls = hostCalls.slice(start).filter((c) => c.what === what);

      expect(calls.length, `${what} was never called — the route did not reach the host at all`).toBeGreaterThan(0);
      expect([...new Set(calls.map((c) => c.orgId))],
        `${what} was told nothing, or the wrong organization — a host that scopes by organization cannot`
        + ' separate this caller from any other')
        .toEqual(['acme']);
    }, 30_000);
  });

  /**
   * The last route whose behaviour is chosen by the CLASS of its `:name`, and the only one the probe's
   * single substitution still cannot reach. `DELETE /workflows/:name` refuses a CODE workflow (403) and
   * deletes a MANAGED one; the probe always sends the managed `acme-workflow`, so the refusal half has
   * never run here. It is not an isolation question — nothing leaks either way — but an unexercised
   * branch is how the run/run-stream pair kept a missing organization for four rounds.
   *
   * Counted rather than assumed: `isCode`/`codeNames`/`isCodeDefined` are the branch shapes grep finds
   * (server.ts:4932, :5026, :5345, :5380). The first two are covered by the block above, the fourth by
   * `POST /managed-agents versions the agent…`, and this closes the third. A branch that reads
   * "does this exist" rather than "what kind is this" is already covered, because acme finds it and
   * globex does not.
   */
  it('DELETE /workflows/:name refuses a CODE workflow instead of deleting it', async () => {
    const { api } = await makeApi(true);
    const res = await drive(api, { method: 'DELETE', path: '/workflows/code-wf' }, AS.acme);
    expect(res.status, 'a code-defined workflow was not refused — the managed branch ran for a code name').toBe(403);
    expect(res.body, 'the refusal did not say why').toContain('code-defined');
  }, 30_000);

  /**
   * The managed-agent write routes, controlled by the EFFECT on the caller's own record.
   *
   * All three answer a constant — `{ok:true,...}` identical for every caller — so the observable is the
   * stored record. The agent store is reached through `agentStoreFor(c)`, which is org-scoped, so the
   * owner's write must change the owner's record and leave the other organization's alone.
   */
  describe('managed-agent writes act on the caller\'s own record only', () => {
    const agentRecord = (j: InMemoryJournal, org: string, name = 'acme-bot') => recordsOf(withOrg(j, org), 'cross-org').getRecord('studio:agent', name).then((r) => r?.value);
    type Rec = { active?: number | null; versions?: { version: number }[] } | undefined;

    it('DELETE /managed-agents/:name removes only the caller\'s record', async () => {
      const { api, journal } = await makeApi(true);
      await drive(api, { method: 'DELETE', path: '/managed-agents/:name' }, AS.acme);

      // The leak assertion comes FIRST so that a mutant which misdirects the write trips THIS one, not the
      // owner assertion below — otherwise the isolation half is never the reason the test fails.
      expect(await agentRecord(journal, 'globex'), "acme's delete removed another organization's agent").toBeTruthy();
      expect(await agentRecord(journal, 'acme'), 'the owner\'s record survived its own delete').toBeFalsy();
    }, 30_000);

    it('POST /managed-agents/:name/promote changes only the caller\'s active version', async () => {
      const { api, journal } = await makeApi(true);
      // Promote v2 in acme; globex must keep v1 active.
      await drive(api, { method: 'POST', path: '/managed-agents/:name/promote' }, AS.acme);

      expect((await agentRecord(journal, 'globex') as Rec)?.active,
        "acme's promote changed which version is live in another organization").toBe(1);
      expect((await agentRecord(journal, 'acme') as Rec)?.active, 'the owner\'s promote did nothing').toBe(2);
    }, 30_000);

    it('DELETE /managed-agents/:name/versions/:version removes it from the caller\'s record only', async () => {
      const { api, journal } = await makeApi(true);
      await drive(api, { method: 'DELETE', path: '/managed-agents/:name/versions/:version' }, AS.acme);

      const acme = await agentRecord(journal, 'acme') as Rec;
      const globex = await agentRecord(journal, 'globex') as Rec;
      expect(globex?.versions?.map((v) => v.version),
        "acme's version delete reached another organization's record").toEqual([1, 2]);
      expect(acme?.versions?.map((v) => v.version), 'the draft version was not removed for its owner').toEqual([1]);
    }, 30_000);

    it('POST /managed-agents versions the agent under the caller\'s own organization', async () => {
      const { api, journal } = await makeApi(true);
      // A CODE-DEFINED name with no managed record yet in either organization, so the observable is
      // creation rather than growth: `shared-agent` is in `gnl.listAgents()` (the route rejects a name
      // with no code counterpart, 422), and neither org has versioned it. Both callers get the byte-
      // identical answer {ok,name,version:1,active:1} — measured — so only the landing site separates them.
      const body = JSON.stringify({ name: 'shared-agent', model: 'openai/gpt-4o-mini' });
      const hdrs = { ...AS.acme, 'content-type': 'application/json' };
      await api(new Request('http://x/managed-agents', { method: 'POST', headers: hdrs, body }));

      expect(await agentRecord(journal, 'globex', 'shared-agent'),
        "acme's new managed version appeared under another organization").toBeFalsy();
      expect(await agentRecord(journal, 'acme', 'shared-agent'), 'the owner\'s version was not stored under its own organization').toBeTruthy();
    }, 30_000);
  });

  it('names every org-scoped route that is leak-checked but not ownership-controlled', () => {
    const orgScoped = Object.entries(VERDICTS).filter(([, v]) => v.verdict === 'org-scoped').map(([k]) => k);
    const controlled = new Set([...CONTROLLED, ...WRITE_CONTROLLED, ...EFFECT_CONTROLLED, ...REFUSAL_CONTROLLED]);
    const uncontrolled = orgScoped.filter((k) => !controlled.has(k));

    // eslint-disable-next-line no-console
    console.log(`[cross-org] ${controlled.size}/${orgScoped.length} org-scoped routes are ownership-controlled `
      + `(${CONTROLLED.length} by answer, ${WRITE_CONTROLLED.length} by recorded host call, `
      + `${EFFECT_CONTROLLED.length} by recorded effect, `
      + `${REFUSAL_CONTROLLED.length} by explicit refusal).\n`
      + `[cross-org] NOT ownership-controlled (${uncontrolled.length}):\n`
      + uncontrolled.map((k) => `  ${k} — ${UNCONTROLLED_REASONS[k] ?? 'UNEXPLAINED'}`).join('\n'));

    // Every gap must carry a reason. An unexplained one is the same failure as an unclassified route.
    expect(uncontrolled.filter((k) => !UNCONTROLLED_REASONS[k]),
      'an org-scoped route is uncontrolled with no reason recorded — say why, or control it').toEqual([]);
    expect(controlled.size, 'ownership coverage went backwards').toBeGreaterThanOrEqual(67);
  });
});

/**
 * A host store reaches organizations only as a function of the organization.
 *
 * There used to be a second way: `orgScoped: true` on one object, "an explicit claim, in the host's own
 * code, that it honours the organization it is handed". Nothing could check the claim — the `ctx` is
 * advisory — and for `memory`, which is never handed the organization, it was measured false. It is
 * gone; the function form gives Studio a store obtained FOR the caller's organization. The residual
 * stays visible: a function that ignores the organization and returns one shared store still leaks,
 * and nothing here can tell.
 */
describe('a host store passed per organization', () => {
  /**
   * Refused outright while the host has not opted in — the shipped default, and it is safe.
   *
   * The three dead-letter routes are here because the list was HAND-MAINTAINED and stopped at three
   * entries while the surface grew. Measured before they were added: deleting
   * `requireScopedHost(c, 'events')` from all three handlers left the studio suite at 619/619 green —
   * the routes behaved correctly and nothing in the repository said they had to. `events` is the same
   * shape as `queue` (a host object wrapping its own WorkStore), and `POST /dead-events/release` is
   * the one that matters most: it re-runs another organization's handler, in that organization's
   * production, on its data.
   */
  const REFUSED_WITHOUT_OPTIN = [
    'GET /jobs', 'GET /cache/stats', 'GET /workflows/:name/def',
    'GET /dead-events', 'GET /dead-events/topics', 'POST /dead-events/release',
  ];

  /** The routes whose host method received no organization at all before the interfaces were threaded. */
  const WAS_UNKEEPABLE = ['GET /jobs', 'GET /workflows', 'GET /workflows/:name/def'];

  it('as plain objects, they are refused', async () => {
    const { api } = await makeApi(false);
    for (const key of REFUSED_WITHOUT_OPTIN) {
      const [method, ...rest] = key.split(' ');
      const { status } = await drive(api, { method: method!, path: rest.join(' ') }, AS.globex);
      expect(status, `${key} served an org-bound caller from a plain object`).toBe(403);
    }
  }, 30_000);

  // `GET /workflows` is the exception, and correctly so: refusing the whole listing would take the
  // CODE-defined workflows away over an unrelated option, so it answers 200 with the managed
  // definitions filtered out. That filtering is what the function form lifts.
  it('except GET /workflows, which answers 200 with the managed definitions removed', async () => {
    const { api } = await makeApi(false);
    const { status, body } = await drive(api, { method: 'GET', path: '/workflows' }, AS.globex);

    expect(status).toBe(200);
    expect(body, 'a managed definition survived for a caller the store cannot scope').not.toContain(MARKER);
  }, 30_000);

  it('per organization, each organization reaches only its own store — this is the finding closed', async () => {
    const { api } = await makeApi(true);
    const leaking: string[] = [];
    for (const key of WAS_UNKEEPABLE) {
      const [method, ...rest] = key.split(' ');
      const { body } = await drive(api, { method: method!, path: rest.join(' ') }, AS.globex);
      if (body.includes(MARKER)) leaking.push(key);
    }

    expect(leaking, 'a route still served acme\'s data to globex despite the host honouring the orgId').toEqual([]);
  }, 30_000);

  /**
   * The control that makes the test above mean anything, and it has to cover EVERY threaded interface.
   *
   * With only the `no leak` direction, dropping the context entirely passes: an honouring host handed
   * no `orgId` matches nobody and returns nothing, which reads as isolation. Measured — removing the
   * `wfStoreFor` binding left all 34 tests green until this case existed. `GET /jobs` alone was not
   * enough either: it exercises `queue.listJobs`, and the workflow store is a different interface.
   */
  it.each([
    ['GET /jobs', '/jobs'],                                     // queue.listJobs(ctx)
    ['GET /workflows', '/workflows'],                           // StudioWorkflowStore.list(ctx)
    ['GET /workflows/:name/def', '/workflows/acme-workflow/def'], // StudioWorkflowStore.get(name, ctx)
  ])('and acme still gets its own data on %s — the isolation is not blanket refusal', async (_label, path) => {
    const { api } = await makeApi(true);
    const { body } = await drive(api, { method: 'GET', path }, AS.acme);

    expect(body, 'the owning organization was served nothing — the leak control above is vacuous').toContain(MARKER);
  }, 30_000);

  it('but a function that IGNORES the organization still leaks, and studio cannot tell', async () => {
    const journal = await seeded();
    const dishonest = (hostObjects(true) as { __dishonest: Record<string, unknown> }).__dishonest;
    const api = createStudioApi({
      reader: journal, auth: authProvider, org: {}, gnl: { listAgents: () => [], run: async () => ({}), listWorkflows: () => [] },
      ...dishonest,
    } as never) as unknown as (r: Request) => Promise<Response>;

    const { body } = await drive(api, { method: 'GET', path: '/jobs' }, AS.globex);
    expect(body, 'a shared store became detectable — say so and tighten the refusal').toContain(MARKER);
  }, 30_000);

  it('while the three call sites that always passed an orgId still isolate correctly', async () => {
    const { api } = await makeApi(true);
    const { body } = await drive(api, { method: 'POST', path: '/knowledge/search' }, AS.globex);

    expect(body, 'vectors.search is handed the orgId, so an honouring host must not leak').not.toContain(MARKER);
    expect(body, 'the honouring host returned nothing at all — the control is vacuous').toContain('GLOBEX-OWN');
  }, 30_000);
});

/**
 * `memory` follows the SAME rule as its five siblings: an object is refused to an organization, a
 * function of the organization is served.
 *
 * It used to accept `orgScoped: true` like the others, and for `memory` the claim could not be kept —
 * `Memory`'s methods take a thread id and nothing else. Measured with the flag set: globex read acme's
 * messages and deleted acme's thread (host-store-org-form.test.ts pins that).
 */
describe('the conversation store is served per organization, never on a claim', () => {
  const THREAD_ROUTES = ['GET /threads', 'GET /threads/:id/messages', 'GET /threads/:id/working-memory'];

  it('a memory passed as a function of the organization is served, not refused', async () => {
    const journal = await seeded();
    const api = createStudioApi({
      reader: journal, auth: authProvider, org: {},
      memory: () => ({ listAllThreads: () => [{ id: 't', title: 'GLOBEX-OWN' }], getMessages: () => [] }),
    } as never) as unknown as (r: Request) => Promise<Response>;

    for (const key of THREAD_ROUTES) {
      const [method, ...rest] = key.split(' ');
      const { status } = await drive(api, { method: method!, path: rest.join(' ') }, AS.acme);
      expect(status, `${key} refused a memory given per organization`).not.toBe(403);
    }
  }, 30_000);

  it('and an object is refused — with or without the old claim', async () => {
    for (const claim of [{}, { orgScoped: true }]) {
      const journal = await seeded();
      const api = createStudioApi({
        reader: journal, auth: authProvider, org: {},
        memory: { ...claim, listAllThreads: () => [{ id: 't', title: MARKER }], getMessages: () => [] },
      } as never) as unknown as (r: Request) => Promise<Response>;

      for (const key of THREAD_ROUTES) {
        const [method, ...rest] = key.split(' ');
        const { status } = await drive(api, { method: method!, path: rest.join(' ') }, AS.acme);
        // d25/26a: was 403 `org_scope_refused`; the conversation store is refused by the one rule, as a typed 500.
        expect(status, `${key} served an unscopeable conversation store to an org-bound caller`).toBe(500);
      }
    }
  }, 30_000);

  it('whereas the sibling stores passed per organization are served', async () => {
    const { api } = await makeApi(true);
    for (const key of ['GET /jobs', 'GET /cache/stats']) {
      const [method, ...rest] = key.split(' ');
      const { status } = await drive(api, { method: method!, path: rest.join(' ') }, AS.acme);
      expect(status, `${key} refused a store given per organization`).toBeLessThan(400);
    }
  }, 30_000);
});

/**
 * WRITE ROUTES — controlled by the organization the host was TOLD about, not by the response body.
 *
 * A write that answers `{"ok":true}` to everyone cannot be controlled by comparing bodies: identical
 * answers look the same whether the write was correctly scoped or not scoped at all. The observable
 * that actually carries the isolation is the `ctx.orgId` studio hands the host — so the fixture records
 * every call, and the control asserts each caller's write arrived under its OWN organization.
 *
 * This is the shape the read-side control cannot reach, and it is the one that catches a dropped
 * binding: with `wfStoreFor` returning the raw store, `ctx` is `undefined` and both callers' writes
 * arrive anonymous — which a body-diff assertion reads as success.
 */
describe('a write reaches the host under the calling organization', () => {
  it.each([
    ['DELETE /workflows/:name', 'DELETE', '/workflows/:name', 'workflowStore.delete'],
    ['POST /workflows', 'POST', '/workflows', 'workflowStore.set'],
    ['PUT /workflows/:name', 'PUT', '/workflows/:name', 'workflowStore.set'],
    ['POST /jobs/:id/retry', 'POST', '/jobs/:id/retry', 'queue.retry'],
    ['POST /dead-events/release', 'POST', '/dead-events/release', 'events.release'],
    ['POST /cache/invalidate', 'POST', '/cache/invalidate', 'cache.invalidate'],
  ])('%s tells the host which organization asked', async (_label, method, path, what) => {
    const { api } = await makeApi(true);
    const route = { method, path };

    const start = hostCalls.length;
    await drive(api, route, AS.acme);
    const acmeCalls = hostCalls.slice(start).filter((c) => c.what === what);

    const mid = hostCalls.length;
    await drive(api, route, AS.globex);
    const globexCalls = hostCalls.slice(mid).filter((c) => c.what === what);

    expect(acmeCalls.length, `${what} was never called — the route did not reach the host seam`).toBeGreaterThan(0);
    expect([...new Set(acmeCalls.map((c) => c.orgId))], `acme's write did not reach ${what} under acme`).toEqual(['acme']);
    expect([...new Set(globexCalls.map((c) => c.orgId))],
      `globex's write reached ${what} as another organization, or anonymously`).toEqual(['globex']);
  }, 30_000);
});





// A STEP IN DOUBT is an organization's own. Both organizations leave one (a side-effect step whose body threw, so whether it happened
// is not known); `GET /steps-in-doubt` and `POST /steps-in-doubt/answer` read through the caller's scoped store.
describe('a step in doubt belongs to its organization', () => {
  const doubtful = () => workflow().then(step('charge', async () => { throw new Error('gateway 504'); }, { sideEffect: true }));
  async function rig() {
    const journal = new InMemoryJournal();
    for (const org of ['acme', 'globex']) await doubtful().runResumable({}, { runId: `wf-${org}-doubt`, journal: withOrg(journal, org) } as never).catch(() => undefined);
    const api = createStudioApi({ reader: journal, auth: authProvider, org: {} } as never) as unknown as (r: Request) => Promise<Response>;
    const ask = async (who: string, method: string, path: string, body?: unknown) => {
      const r = await api(new Request(`http://x${path}`, { method, headers: { authorization: `Bearer ${who}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }));
      return { status: r.status, body: (await r.json().catch(() => null)) as any };
    };
    return { journal, ask };
  }
  const ids = (b: any) => (b.items as Array<{ runId: string }>).map((x) => x.runId);

  it('each organization lists its own step and never the other\'s', async () => {
    const { ask } = await rig();
    const acme = await ask('acme', 'GET', '/steps-in-doubt');
    const globex = await ask('globex', 'GET', '/steps-in-doubt');
    expect([acme.status, ids(acme.body)], 'acme sees its own step, or the control below is vacuous').toEqual([200, ['wf-acme-doubt']]);
    expect([globex.status, ids(globex.body)]).toEqual([200, ['wf-globex-doubt']]);
    expect(ids((await ask('globex', 'GET', '/steps-in-doubt?runId=wf-acme-doubt')).body), 'a named run of another organization is not listed').toEqual([]);
  });

  it('a stranger answering the other organization\'s step is told 404 and nothing is written', async () => {
    const { ask, journal } = await rig();
    const before = await snapshot(journal, new Map());
    for (const verdict of [{ happened: true, output: { id: 'ch_1' } }, { happened: false, confirmed: true }]) {
      const r = await ask('globex', 'POST', '/steps-in-doubt/answer', { runId: 'wf-acme-doubt', stepKey: 'wf:charge', ...verdict });
      expect(r.status, 'another organization\'s step answered').toBe(404);
    }
    expect(await snapshot(journal, new Map()), 'a refused answer writes nothing').toEqual(before);
    expect(ids((await ask('acme', 'GET', '/steps-in-doubt')).body), 'acme\'s step is still in doubt').toEqual(['wf-acme-doubt']);
    // The owner's own answer is taken, and leaves the other organization's step in doubt.
    expect((await ask('acme', 'POST', '/steps-in-doubt/answer', { runId: 'wf-acme-doubt', stepKey: 'wf:charge', happened: true, output: { id: 'ch_1' } })).status).toBe(200);
    expect(ids((await ask('globex', 'GET', '/steps-in-doubt')).body)).toEqual(['wf-globex-doubt']);
  });

  it('a caller without runs:read or run:write is refused, and nothing is written', async () => {
    const { journal } = await rig();
    const refusing = (action: 'read' | 'write') => createStudioApi({ reader: journal, org: {}, auth: {
      authenticate: () => ({ kind: 'operator', roles: ['admin'], id: 'u', orgId: 'acme' }),
      authorize: (_p: unknown, _req: unknown, ctx: { action?: string }) => (ctx.action === action ? { allow: false, status: 403 } : { allow: true }),
      capabilities: () => ({}),
    } } as never) as unknown as (r: Request) => Promise<Response>;
    const noRead = refusing('read');
    const noWrite = refusing('write');
    expect((await noRead(new Request('http://x/steps-in-doubt'))).status).toBe(403);
    const before = await snapshot(journal, new Map());
    const answer = await noWrite(new Request('http://x/steps-in-doubt/answer', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId: 'wf-acme-doubt', stepKey: 'wf:charge', happened: true, output: 1 }) }));
    expect(answer.status).toBe(403);
    expect(await snapshot(journal, new Map())).toEqual(before);
  });
});
