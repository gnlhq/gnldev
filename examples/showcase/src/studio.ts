// Open the gnl-demo.db produced by the demo in the browser. FULL demo of the Phase 2–4 views:
// Workflows (registry + run + resume), Scorers, A2A Networks, MCP Servers.
import { serve } from '@hono/node-server';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { z } from 'zod';
import { tool } from 'ai';
import { createGnl, runDurable, toJournal } from '@gnldev/durable';
import { createStudioApp, createStudioRunner } from '@gnldev/studio';
import { workflow, step, waitFor } from '@gnldev/workflow';
import { scoreRun, contains, exactMatch } from '@gnldev/evals';
import { agentModel, finalText, mkModel } from './mock.js';

const storage = new SqliteStorage('gnl-demo.db');
const journal = storage.runs;
// One bridge, reused: the Studio app and `scoreRun` both want the array-`listRuns` reader, while
// `createStudioRunner` takes the paginated journal. Same rows either way — `toJournal` is stateless.
const reader = toJournal(journal);

// Networks demo: an a2a-shaped edge, made by two ordinary durable runs (the real createA2ATool output looks exactly
// like this: {text,remoteAgent,runId}). The demo's local a2a mock does not produce one, so a router run calls a tool
// that answers in that shape, and the remote run it names is a run of its own.
const delegate = tool({
  description: 'Delegate research to the remote agent',
  inputSchema: z.object({}),
  execute: async () => ({ text: 'research complete', remoteAgent: 'researcher', runId: 'a2a:demo-1' }),
});
await runDurable({ runId: 'demo-router', journal, model: agentModel('delegate', 'call-1', {}), tools: { delegate }, prompt: 'research this' });
await runDurable({ runId: 'a2a:demo-1', journal, model: mkModel(async () => finalText('remote agent response')), prompt: 'research this' });

// Order workflow: sequential + parallel composite (completes).
const orderWf = workflow<{ orderId?: string }>()
  .then(step('validate-order', async (i: any) => ({ ...i, valid: true })))
  .then(step('reserve-stock', async (i: any) => ({ ...i, reserved: true })))
  .parallel([
    step('charge-card', async () => ({ charged: true })),
    step('send-receipt', async () => ({ sent: true })),
  ])
  .then(step('confirm', async (i: any) => ({ ...i, confirmed: true })));

// Approval workflow: SUSPENDS with waitFor → continues via "Resume" from the studio (passes on the second evaluation).
let waitTick = 0;
const approvalWf = workflow<{ ticket?: string }>()
  .then(step('prepare', async (i: any) => ({ ...i, prepared: true })))
  .then(waitFor('await-approval', async () => (++waitTick % 2 === 0 ? { approved: true } : null)))
  .then(step('finalize', async (i: any) => ({ ...i, done: true })));

const config = { storage, workflows: { 'order-fulfillment': orderWf, 'approval-flow': approvalWf } };
const gnl = createGnl(config);

// Scorers: heuristic scorers without an API key (enter expected → Inspector Score tab).
const scorerFns: Record<string, () => any> = { contains: () => contains(), exact: () => exactMatch() };

// MCP: fake client (no real connection needed) — demonstrates listTools introspection.
const githubMcp = {
  listTools: async () => ({
    tools: [
      { name: 'search_repos', description: 'Searches GitHub repos', inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] } },
      { name: 'create_issue', description: 'Opens an issue', inputSchema: { type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' } }, required: ['title'] } },
    ],
  }),
};

const app = createStudioApp({
  reader,
  // A local demo on loopback: open access, said out loud (Studio refuses to start with no auth otherwise).
  allowOpenAccess: true,
  resume: async () => ({ text: 'demo resume' }),
  // Governance demo: org budgets (usage bar + overage badge in the Organizations view).
  // `perOrg`, not `perTenant` — the key was renamed with the rest of the org vocabulary, and the old
  // spelling is not an error at runtime, just an ignored extra property: globex silently fell back to
  // the 2000 default instead of its 5000 limit. Nothing reports that but a typecheck.
  budgets: { default: { tokenLimit: 2000 }, perOrg: { globex: { tokenLimit: 5000 } } },
  gnl: createStudioRunner(gnl, { ...config, journal }),
  scorers: {
    list: () => Object.keys(scorerFns),
    score: (runId, names, opts) => scoreRun(reader, runId, names.map((n) => scorerFns[n]?.()).filter(Boolean), opts),
  },
  a2a: true, // gnl-demo.db has router-1 → a2a:* calls → Networks is populated
  mcp: [{ id: 'github', name: 'GitHub (demo)', client: githubMcp }],
});
// Loopback, matching the printed URL — a bare serve() binds every interface, which for an
// unauthenticated Studio is an admin surface offered to the whole network (see cli/src/bind.ts).
serve({ fetch: app.fetch, port: 4321, hostname: '127.0.0.1' });
console.log('gnl studio → http://localhost:4321  (first generate gnl-demo.db with `pnpm demo`)');
