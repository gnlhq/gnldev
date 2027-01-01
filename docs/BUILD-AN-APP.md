# Build an app with GNL

**English** · [Türkçe](./BUILD-AN-APP.tr.md)

This page answers one question: **how do I use this project?** Which piece do I take for my need,
where does each file go, in what order does the app start and stop, and what goes wrong when it is
built the wrong way. The exact calls of each package are in the [API reference](./api/README.md).

Read it top to bottom once. After that, use the table in section 1 to find the piece you need.

## 0. The shortest way to a running app

```bash
npm create gnl@latest my-app     # one gate, at most four questions; --yes takes every default
cd my-app && pnpm install
pnpm dev                         # REST API + Studio on http://localhost:3000/studio
pnpm test                        # a tool that is called three times in one turn charges once
```

You now have an app with a mock model (no API key), a SQLite file, an auth token in `.env`, one
side-effecting tool and the test that proves it is not run twice. Everything below grows that app.
Nothing below asks you to rewrite it.

## 1. Which piece, when

Start from the need. The last column names what you can leave out until you hit the need.

| You need | Use (package, call) | Reach for it when | Not needed at the start |
|---|---|---|---|
| An agent must not charge twice (or send the same mail twice) | `@gnldev/durable`: `gnlTool(tool, { sideEffect: true, idempotencyKey, idempotencyWindow, recover })` | The first tool that moves money, sends a message or writes somewhere else | `recover()` (add it when the provider can tell you "did this happen?"), `preset: 'critical'` |
| A person must approve a step | `guard` on the agent, or `confirm` / `approve` on the tool; `approvers: fourEyes()` on `createGnl`. Answer in Studio (Approvals) or in `POST /agents/:name/resume`; from your own code, `approvals` on the next call (`caller: STAFF` for an `approve` question; the requester answers a `confirm` question) | A step a model may not take alone: large amounts, deleting, sending to customers | `approvers` (the default is: staff may approve, the requester may not) |
| Answer over HTTP | `@gnldev/server`: `createRestApi(config, { auth })`, and `toNodeHandler` from `@gnldev/server/node` for Express, Fastify, Koa, Nest | The first caller that is not your own code | A second server, CORS (`cors`), `org`, `budgets` |
| A chat screen in React | `@gnldev/client/react`: `useChat`, `useGnlAgent`. With the AI SDK's own `useChat`: `chatSurface()` from `@gnldev/chat-adapter`, passed in `createRestApi`'s `surfaces`. With CopilotKit: `aguiSurface()` from `@gnldev/agui` | A browser talks to the agent | A second UI package. Use one of the three |
| Run something at 03:00 | `@gnldev/scheduler`: `scheduleWorkflow(journal, { cron })` and `createScheduler(journal, gnl).start()`. It fires a **workflow** by name | A job that is due by the clock | A queue, events |
| Do 10,000 jobs | `@gnldev/queue`: `enqueueMany(storage.work, jobs)`, `createWorker(storage, handlers, { concurrency }).start()` in its own process | Work that should not run inside a web request, or must be retried | More than one worker process (add them when one is not enough) |
| React to an event | `@gnldev/events`: `emit(storage.work, topic, payload, { id })`, `createConsumer(storage.work, topic, handler, { name })` | Several parts must each react to one fact, and none may miss it | The queue. A consumer handler must be safe to run twice |
| Fixed steps with retries | `@gnldev/workflow`: `workflow().then(step(...))`, `retry(step, { attempts })`, `.branch`, `.parallel`; `sleep` and `waitFor` for waiting | The order of the steps is yours, not the model's | Agents inside steps |
| Remember a conversation | `@gnldev/memory`: `AgentMemory`, wired with `memoryFactory` in the config; call with `threadId` and `resourceId` | A second message must know the first | Recall (`embed`), working memory, observational memory. A plain thread needs none of them |
| Answer from documents | `@gnldev/rag`: `ingestDocuments(store, embed, docs)`, `createRagTool({ store, embed })` in the agent's tools | The answer is in your files and not in the model | `PostgresVectorStore` (use it when the archive is large), `GraphRag`, a reranker |
| Several customers in one install | `createRestApi(config, { org })` and `resourceId` on every call; `withOrg` for your own code | Customers must not see each other's runs, threads or budgets | Anything, if you have one customer: `subjects: 'internal'` is the scaffold's start |
| Limit what it costs | `limits: { maxCostUsd, maxTokens, maxToolCalls }` and `timeouts: { modelStepMs, toolMs }` in the config; `budgets` per organization in `createRestApi`. `maxCostUsd` counts only models that have a price (`gnl pricing`) | The day a real model is connected | `budgets` (per organization) |
| See what an agent did | Studio (`createStudioApp`, or `gnl dev`), the terminal (`gnl runs`, `gnl run <id>`, `gnl inspect <id> --step N`), `@gnldev/otel`: `exportRunToOtlp` | Always; it costs nothing, the journal is already there | `@gnldev/otel` (only when you already run a tracing tool) |
| Test a new prompt or model | `replayRun` / `regressionReport` (durable) against recorded runs; `@gnldev/evals`: `evalDataset`, `createDatasetsManager` with `compare`; `gnl eval` for a CI gate | Before you change a prompt or a model in production | `@gnldev/lab`, `@gnldev/optimizer`, `@gnldev/experiment` (experimental tools for the question "why did it do that") |
| Connect MCP tools | `@gnldev/mcp`: `mcpTools({ transport })` for tools you use; `createMcpServer({ tools })` to offer yours | A tool already exists as an MCP server | The server half, unless others call you |
| Slack or Telegram | `@gnldev/channels`: `slackChannel`, `telegramChannel`, mounted on your server; needs a queue worker | The users are in a chat app | A web UI |
| Delete a person's data | `eraseSubject(storage, resourceId, { orgId })`; `purgeRun` for one run; `purgeOrganization` for a customer | A deletion request, or before you keep personal data at all | Retention sweeps (but plan them: 4.11) |

What you never need at the start: Postgres (SQLite is a real store on one machine), a queue, a
scheduler, events, several processes, organizations, RAG, MCP, the paid tier. The app in section 0
runs without any of them.

## 2. The project layout

### 2.1 What `gnl init` writes

```
my-app/
  gnl.config.ts          the one place where the store, agents, tools and protections are wired together
  .env                   GNL_ADMIN_TOKEN, written at init and git-ignored
  package.json           scripts: dev, studio, test
  tsconfig.json  vitest.config.ts  .gitignore  README.md
  src/
    agents/assistant.ts        an agent is a plain object: model, instructions, limits on its loop
    agents/charge-demo.ts      a second agent whose mock model calls the tool below
    tools/charge-order.ts      a tool with side effects, declared as such
  test/proof.test.ts           the proof that a duplicate tool call is not run twice
```

That is the whole start. `gnl.config.ts` is the only file that knows all the others. `gnl dev`
reads it and serves the API and Studio on one port. Folders appear when you need them; none is
created empty.

### 2.2 How the same project grows

Each `gnl add` writes the file and wires it into `gnl.config.ts`. You can also write them by hand.

```
my-app/
  gnl.config.ts
  .env                         secrets, never committed
  src/
    models/openai.ts           gnl add model openai      the one place that names the model
    agents/                    assistant.ts, support.ts   one file per agent
    tools/charge-order.ts      one file per tool
    memory.ts                  gnl add memory            memoryFactory
    workflows/checkout.ts      gnl add workflow          fixed steps
    app.ts                     gnl add host <framework>  REST API + Studio. No server attached
    server.ts                                            the WEB process: serves app.ts
    jobs/index.ts              gnl add job               the WORKER process
    schedules/index.ts         gnl add schedule          the SCHEDULER process
  test/
```

Where each thing goes:

| Thing | Where | Why there |
|---|---|---|
| The store | `gnl.config.ts`, `storage:` | One object, built once, imported by every entry point of the process |
| The model | `src/models/<provider>.ts` | Changing the provider is one file |
| Tools | `src/tools/<name>.ts`, connected to an agent in `gnl.config.ts` | A tool's durability declaration stays next to its code |
| Guards | On the agent (`guard`) or on the tool (`confirm`, `approve`) | The rule that stops a call lives where the call is defined |
| Agents | `src/agents/<name>.ts` | One file, one agent |
| Server | `src/app.ts` (the surface) and `src/server.ts` (the process) | `app.ts` has no server in it, so it also runs on Workers, Deno or Bun |
| Worker | `src/jobs/index.ts` | Its own process, with its own start and stop |
| Scheduler | `src/schedules/index.ts` | Its own process |
| Studio | Mounted in `src/app.ts` | Same auth as the API |
| Tests | `test/` | `InMemoryJournal` and the mock models from `@gnldev/durable/mock`: no database, no key |

**One store object, shared by all.** Build the store once, in `gnl.config.ts`, and import the
config everywhere. Do not write `new PostgresStorage(...)` in a second file of the same process: each
store object opens its own connection pool and its own session on the database.

**Web and worker are separate processes in production.** They do not share memory; they share the
database. Each process imports the same `gnl.config.ts`, so each builds its own store object on the
same database. On one machine, SQLite does this (two processes may use one file). On several machines,
use Postgres, MySQL/MariaDB or MongoDB.

Three files of the grown app are below. The others (`gnl add ...` writes them) follow the same
shape. The blocks that import a sibling file (`../gnl.config.js`) are not compiled by the
documentation check, because a sibling does not exist there. They were compiled together, as one
project, with `tsc --strict`.

**`src/tools/charge-order.ts`.** A tool with side effects.

```ts
import { gnlTool } from '@gnldev/durable';
import { tool } from 'ai';
import { z } from 'zod';

// Your payment client. Any provider that takes an idempotency key and can look a charge up by it.
declare const payments: {
  charge(input: { orderId: string; amount: number }, idempotencyKey: string): Promise<{ receipt: string }>;
  find(idempotencyKey: string): Promise<{ receipt: string } | undefined>;
};

export const chargeOrder = gnlTool(
  tool({
    description: 'Charge a customer order. Moves real money.',
    inputSchema: z.object({ orderId: z.string(), amount: z.number() }),
    // GNL adds `idempotencyKey` to the options of every tool call. Pass it on to the provider,
    // so the provider also refuses a repeat.
    execute: async ({ orderId, amount }, options) =>
      payments.charge({ orderId, amount }, (options as unknown as { idempotencyKey: string }).idempotencyKey),
  }),
  {
    sideEffect: true,                                   // money moves: never run again on a guess
    idempotencyKey: (input: { orderId: string }) => input.orderId, // the business key: one charge per order
    idempotencyWindow: 'cross-run',                     // ...in every run, not only this one
    // After a crash GNL asks the provider "did this happen?" before it asks a person.
    recover: async (_input, { idempotencyKey }) => {
      const found = await payments.find(idempotencyKey);
      return found ? { done: true, output: found } : { done: false };
    },
  },
);
```

**`gnl.config.ts`.** The whole app, in one object.

<!-- doccheck: skip -->
```ts
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { assistant } from './src/agents/assistant.js';
import { support } from './src/agents/support.js';
import { chargeOrder } from './src/tools/charge-order.js';
import { memoryFactory } from './src/memory.js';
import { checkout } from './src/workflows/checkout.js';

export default {
  // THE store. Built once, here. Every entry point of one process imports this object, so the
  // process holds one connection pool and one liveness session on the database.
  storage: process.env.DATABASE_URL
    ? new PostgresStorage({ connectionString: process.env.DATABASE_URL })
    : new SqliteStorage('runs.db'),

  agents: {
    assistant,
    support: { ...support, tools: { chargeOrder } },
  },
  workflows: { checkout },
  memoryFactory,

  // What a repeated side effect does. `assistant`: a person is on screen, so a repeat becomes a question.
  preset: 'assistant',
  // Cost and time limits for every run of this app.
  limits: { maxCostUsd: 0.5, maxToolCalls: 20 },
  timeouts: { modelStepMs: 60_000, toolMs: 30_000 },

  subjects: 'internal',
  port: 3000,
  studio: true,
} satisfies import('@gnldev/cli').GnlDevConfig;
```

`port`, `studio`, `subjects`, `auth` and `surfaces` are read by `gnl dev`. `createGnl` accepts them
and ignores them. A name that is in neither list is refused: a typo such as `storge` throws instead of
running without a store.

**`src/agents/support.ts`.** An agent with a guard.

<!-- doccheck: skip -->
```ts
import type { AgentConfig } from '@gnldev/durable';
import { model } from '../models/openai.js';

export const support: AgentConfig = {
  model,
  system: 'You handle order payments. Charge an order once, and only when the customer asked for it.',
  maxSteps: 6,
  // The guard sees every tool call before it runs and decides: allow, deny, confirm or approve.
  // `approve` stops the run until a person with the right to approve says yes.
  guard: ({ toolName, args }) =>
    toolName === 'chargeOrder' && ((args as { amount?: number }).amount ?? 0) > 500
      ? { action: 'approve', reason: 'charges over 500 need a person' }
      : { action: 'allow' },
};
```

**`src/app.ts`.** The API and Studio, with no server attached.

<!-- doccheck: skip -->
```ts
import { createGnl, toJournal } from '@gnldev/durable';
import type { CreateGnlConfig } from '@gnldev/durable';
import { roleAuth } from '@gnldev/auth';
import { createRestApi } from '@gnldev/server';
import { createStudioApp, createStudioRunner } from '@gnldev/studio';
import { aiToolSchema } from '@gnldev/studio/ai';
import raw from '../gnl.config.js';

const config: CreateGnlConfig = raw;

// Who may call. Each class reads its token from the environment. With no token at all,
// createRestApi refuses to be built (OpenAccessNotChosenError): there is no open default.
const token = (name: string) => (process.env[name] ? { token: process.env[name]! } : undefined);
const auth = roleAuth({
  ...(token('GNL_ADMIN_TOKEN') ? { admin: token('GNL_ADMIN_TOKEN')! } : {}),
  ...(token('GNL_VIEWER_TOKEN') ? { viewer: token('GNL_VIEWER_TOKEN')! } : {}),
  ...(token('GNL_CLIENT_TOKEN') ? { client: token('GNL_CLIENT_TOKEN')! } : {}),
});

/** The REST API: /agents/:name/run, /stream, /resume, /runs, /workflows, /openapi.json, /health, /ready. */
export const api = createRestApi(config, { title: 'my-app', auth });

/** Studio: timeline, approvals, time-travel, playground. Same auth. Drop it from a deployment that should not have it. */
export const studio = createStudioApp({
  reader: toJournal(raw.storage.runs),
  apiBase: '/studio',
  gnl: createStudioRunner(createGnl(config), config, { toJsonSchema: aiToolSchema }),
  auth,
});
```

`createRestApi` takes the **config**, not the registry that `createGnl` returned, and builds its own
registry on the same store.

**`src/server.ts`.** The web process.

<!-- doccheck: skip -->
```ts
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { drainOnSignal } from '@gnldev/durable';
import config from '../gnl.config.js';

// Import the app in a way that turns a refusal to start (no credential) into one clear line.
const { api, studio } = await import('./app.js').catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});

const server = new Hono();
server.mount('/studio', studio); // the specific path first: a catch-all at '/' swallows what comes after it
server.mount('/', api);

const http = serve({
  fetch: server.fetch,
  port: Number(process.env.PORT ?? 3000),
  hostname: process.env.HOST ?? '127.0.0.1', // HOST=0.0.0.0 inside a container
});

// SIGTERM or SIGINT: new requests get 503, running work finishes (up to 25 s), then this runs, then the process exits.
drainOnSignal({
  onDrained: async () => {
    http.close();
    await config.storage.close?.();
  },
});
```

**`src/jobs/index.ts`.** The worker process.

<!-- doccheck: skip -->
```ts
import { createGnl, drainOnSignal } from '@gnldev/durable';
import { createWorker, type JobCtx } from '@gnldev/queue';
import config from '../../gnl.config.js';

const storage = config.storage;
const gnl = createGnl(config);

// One entry per job type. A job is a durable run: `ctx.runId` is stable across retries of the same job.
const worker = createWorker(storage, {
  summarize: async (payload: { text: string }, ctx: JobCtx) =>
    gnl.run('assistant', { runId: ctx.runId, caller: ctx.caller, prompt: `Summarize in one sentence: ${payload.text}` }),
}, { concurrency: 4 });

worker.start();
console.log('worker: draining the queue');

// SIGTERM: take no new job, let the running one finish, then close the store and exit.
drainOnSignal({ onDrained: async () => { await worker.close(); await storage.close?.(); } });
```

**`src/schedules/index.ts`.** The scheduler process. It fires a workflow registered in the config.

<!-- doccheck: skip -->
```ts
import { createGnl, drainOnSignal } from '@gnldev/durable';
import { scheduleWorkflow, createScheduler } from '@gnldev/scheduler';
import config from '../../gnl.config.js';

const gnl = createGnl(config);
const journal = config.storage.runs;

// Safe to run on every deploy: the same id with the same definition does nothing.
await scheduleWorkflow(journal, {
  id: 'nightly-checkout',
  cron: '0 3 * * *',   // 5 fields, UTC, minute resolution
  name: 'checkout',    // a workflow registered in gnl.config.ts
  input: { orderId: 'nightly' },
  ifExists: 'replace', // a changed cron or name takes effect on the next deploy
});

const scheduler = createScheduler(journal, gnl, { pollMs: 30_000 });
scheduler.start();
console.log('scheduler: polling every 30 s');

drainOnSignal({ onDrained: async () => { scheduler.stop(); await config.storage.close?.(); } });
```

**`src/workflows/checkout.ts`.** Fixed steps. A step that changes something outside must say so.

<!-- doccheck: skip -->
```ts
import { workflow, step } from '@gnldev/workflow';

// Your stock system. The step only calls it.
declare const stock: { reserve(orderId: string, idempotencyKey: string): Promise<void> };

// Each step's result is journaled, so a crash resumes after the last finished step.
export const checkout = workflow<{ orderId: string }>()
  .then(step(
    'reserve',
    async (i) => { await stock.reserve(i.orderId, `reserve:${i.orderId}`); return { ...i, reserved: true }; },
    // An unmarked step may run twice after a crash inside it.
    { sideEffect: true },
  ))
  .then(step('confirm', async (i: { orderId: string; reserved: boolean }) => ({ ...i, ok: true })));
```

`package.json` scripts for the three processes:

```json
{
  "scripts": {
    "dev": "gnl dev",
    "start": "tsx --env-file-if-exists=.env src/server.ts",
    "worker": "tsx --env-file-if-exists=.env src/jobs/index.ts",
    "schedules": "tsx --env-file-if-exists=.env src/schedules/index.ts"
  }
}
```

The `worker` and `schedules` scripts that `gnl add job` and `gnl add schedule` write do not load
`.env`. In development, add `--env-file-if-exists=.env` as above. In production the host sets the
variables.

Tests: keep `test/proof.test.ts` from the scaffold and write the next test in the same shape. It runs
`runDurable` with `new InMemoryJournal()` and a mock model from `@gnldev/durable/mock`, so it needs no
database and no key. `toolCallingModel({ calls: 3 })` makes the model call the same tool three times
in one turn, each under a new `toolCallId`, which is the case a tool's `idempotencyKey` has to absorb.

## 3. The order: start, serve, stop

The same order holds for every process (web, worker, scheduler).

1. **Build the store.** `new SqliteStorage('runs.db')` or `new PostgresStorage({ connectionString })`.
   The constructor does not connect. The store opens, and creates its tables, when it is first used; you
   do not call `init()` yourself, because the registry does once the store is handed to it. A store
   that an older version wrote is refused at open until `gnl upgrade` has run.
2. **Build the registry.** `createGnl(config)` is synchronous. It checks the option names, the store,
   the tools' declarations and the presets, and throws on a mistake. It opens no session and starts no
   timer.
3. **Start what runs by itself.** In a worker process: `worker.start()`. In a scheduler process:
   `scheduleWorkflow(...)` once, then `scheduler.start()`. In a web process: nothing, the API is a
   handler.
4. **Serve.** `serve({ fetch })`, or `toNodeHandler(api)` inside your own Express, Fastify or Koa
   server, mounted **before** any body parser.
5. **Install the shutdown once.** `drainOnSignal({ onDrained })`, a single call per process.
6. **On SIGTERM or SIGINT** the process drains:
   - new requests are answered `503` (`draining`);
   - a run's running tool finishes and is recorded, no new model step or tool starts, and the run is
     released so that another process continues it;
   - the queue takes no new job and the scheduler fires no trigger; the job in hand finishes;
   - when nothing is left, or after 25 seconds (`DRAIN_DEADLINE_MS`), `onDrained` runs (close the HTTP
     server, the worker, the store) and the process exits: `0` when everything finished, `1` when the
     deadline passed. A second signal exits at once.
7. **Give the process manager more time than the drain.** pm2 `kill_timeout: 30000`, Kubernetes
   `terminationGracePeriodSeconds: 30`. pm2's default is 1.6 seconds, which kills a drain half done.

What happens when the process dies instead (a crash, `kill -9`): nothing is lost, but nobody finishes
the drain either. Each store has a process liveness, and another process takes over a dead
process's runs once it sees the process is gone. A frozen process is never taken over.

One thing to know: the executor that takes over a dead process's runs starts with the first run,
stream, follow or cancel that a process handles. A process that has just started and handled nothing
takes nothing over yet. A run the dead process held waits for the first request that reaches any live
process, or for `gnl resume <runId>`.

## 4. Common mistakes

Each one: what goes wrong, in words, and what to write instead.

### 4.1 A new `runId` or `workKey` on every retry

**Wrong:** the id is made up on each call (`crypto.randomUUID()`, a timestamp), or left out so the
client makes one (`GnlClient` does, when you pass neither `runId` nor `workKey`). A retry after a
timeout is then a new run: a new model call, a new charge. The dedup has nothing to recognise.

**Right:** name the job by what it is, from your own data. The same name on a retry is the same job.

```ts
declare const order: { id: string; customerId: string };

const r = await gnl.run('support', {
  workKey: `charge-${order.id}`,     // your name for the job: the same on every retry
  resourceId: order.customerId,      // whose job it is; the name is unique within this
  prompt: `Charge order ${order.id}`,
});
```

A conversation id is not a job name. Reuse of a `workKey` means "this is the same job", never "add a
turn". A chat turn is a `threadId`.

### 4.2 The same `workKey` with other content, or no `resourceId`

**Wrong:** one `workKey` reused for a different prompt ([`409 run_input_mismatch`](./errors/run_input_mismatch.md), because one key is one
job), or a `workKey` with no `resourceId` while the agent's `workScope` is the default `'resource'`:
the call is refused, because the engine cannot tell whose job it is.

**Right:** a new job gets a new key. A job that belongs to the installation (a nightly batch) declares
`workScope: 'org'` on the agent.

```ts
declare const model: import('@gnldev/durable').ModelInput;

const gnl2 = createGnl({
  storage,
  agents: { reconcile: { model, workScope: 'org' } }, // unique per installation, not per person
});
await gnl2.run('reconcile', { workKey: 'reconcile-2027-01-01', prompt: 'Reconcile yesterday' });
```

### 4.3 A tool with side effects that does not say so, or says it wrongly

**Wrong, three ways:**

- A tool with no declaration is treated as side-effecting: after a crash inside it, or after its body
  throws, the run asks a person "did it happen?" instead of running it again. Safe, but every hiccup
  reaches a human. A read-only tool should say `sideEffect: false`, so its errors reach the model.
- `idempotent: true` on a tool that is not: after a throw the engine runs it again in the same step.
- The same action under a new `toolCallId` (the model plans it again) is not the same call. Without a
  key, the repeat is stopped and asked; it is never collapsed.

**Right:** declare each tool as what it is.

```ts
import { gnlTool } from '@gnldev/durable';
import { tool } from 'ai';
import { z } from 'zod';

// Reads only. Its errors go to the model, which can correct itself.
const lookupOrder = gnlTool(
  tool({
    description: 'Look up an order',
    inputSchema: z.object({ orderId: z.string() }),
    execute: async ({ orderId }) => ({ orderId, status: 'shipped' }),
  }),
  { sideEffect: false },
);

// Writes. One action per business key, in every run.
const sendReceipt = gnlTool(
  tool({
    description: 'Email a receipt',
    inputSchema: z.object({ orderId: z.string(), to: z.string() }),
    execute: async ({ orderId, to }) => ({ sent: true, orderId, to }),
  }),
  { sideEffect: true, idempotencyKey: (a: { orderId: string }) => a.orderId, idempotencyWindow: 'cross-run' },
);
```

An `idempotencyKey` without an `idempotencyWindow` throws when the tool is declared: say how far the
key holds (`'run'`, `'thread'` or `'cross-run'`).

### 4.4 The in-memory store in production

**Wrong:** `InMemoryStorage` or `InMemoryJournal` outside tests. The record lives in the process: a
restart loses every run and every approval that was waiting, and a second process (a worker) sees
nothing of the first. Nothing is durable, which is the one thing you came for.

**Right:** SQLite for one machine, a server database for several. The switch is one line, in one place.

```ts
import { PostgresStorage } from '@gnldev/durable/postgres';

const store = new PostgresStorage({ connectionString: process.env.DATABASE_URL });
```

SQLite is a real store, and it works for several processes on **one machine**. It does not work on
serverless or edge runtimes (`node:sqlite` is not there); use a network store.

### 4.5 No auth, or auth you did not choose

**Wrong:** `createRestApi(config)` with no `auth`. It refuses to start (`OpenAccessNotChosenError`), in
every environment; `NODE_ENV` changes nothing. The way around it, `allowOpenAccess: true`, serves every
caller with no identity: anyone who reaches the port spends your model budget.

**Right:** give it a provider, and keep open access for a closed local machine.

```ts
import { roleAuth } from '@gnldev/auth';
import { createRestApi } from '@gnldev/server';

const api = createRestApi(config, {
  auth: roleAuth({
    admin: { token: process.env.GNL_ADMIN_TOKEN! },   // staff and Studio
    client: { token: process.env.GNL_CLIENT_TOKEN! }, // your own server, acting for named end users
  }),
});
```

Never put the admin or client token in a browser. A browser gets a token for one user: your server
mints it with `signSubjectToken({ sub: userId }, secret)`, and the API accepts it through
`roleAuth({ endUsers: { secret } })`.

### 4.6 The worker is not started, or not in its own process

**Wrong:** `enqueue(storage.work, ...)` from the web process, and no process that runs
`createWorker(...).start()`. The job waits. After 10 seconds (`NO_WORKER_NOTICE_MS`) the queue prints one
warning per job type, and that is all it does.

**Right:** a worker file of its own, started as its own process (`pnpm worker`), and an enqueue with a
stable `id`, so a repeated request is one job.

```ts
import { enqueue, createWorker } from '@gnldev/queue';

await enqueue(storage.work!, 'summarize', { text: 'hello' }, { id: 'summary:doc-42' });

const worker = createWorker(storage, {
  summarize: async (payload: { text: string }, ctx) =>
    gnl.run('assistant', { runId: ctx.runId, caller: ctx.caller, prompt: payload.text }),
});
worker.start();
```

`createQueue(storage, handlers)` does both in one process, for an app that is small enough to run its
jobs beside its web server. A handler that only does `await sendEmail()` is at-least-once; put the work
through the job's run (`gnl.run` with `ctx.runId`, or `ctx.run`) and it is not repeated.

### 4.7 Never closing, never draining

**Wrong:** no `drainOnSignal`. A deploy sends SIGTERM and the process dies in the middle of a model
step or a tool. Nothing is lost, because the crash path is covered, but the run waits until another
process notices the first is gone, and a tool that was running lands in the "did it happen?" question.

**Right:** one `drainOnSignal` per process, and a process manager that waits longer than the drain.

```ts
import { drainOnSignal } from '@gnldev/durable';

drainOnSignal({
  deadlineMs: 25_000,
  onDrained: async () => { await storage.close?.(); },
});
```

Calling it a second time with other options throws: one process has one shutdown.

### 4.8 A body parser before the GNL handler

**Wrong:** on Express, Fastify or Koa, a global `express.json()` (or the framework's parser) mounted
before GNL. The parser drains the request body, and every `POST` fails with [`500 body_consumed_upstream`](./errors/body_consumed_upstream.md)
while every `GET` works.

**Right:** mount GNL first. Your own routes keep their parser.

```ts
import { toNodeHandler } from '@gnldev/server/node';

declare const yourApp: { use(path: string, ...handlers: unknown[]): void };
declare const yourRouter: unknown;

yourApp.use('/gnl', toNodeHandler(api));   // first
// yourApp.use(express.json());            // after, or only on your own routes
yourApp.use('/app', yourRouter);
```

Express removes the mount prefix from the URL before the handler runs. Do not add it back.

### 4.9 A `threadId` with no memory

**Wrong:** `threadId` on a call while no memory is configured. The run works; it simply does not
remember. The process prints one warning ("threadId was accepted and then ignored") and the second
message starts from nothing.

**Right:** wire memory, or say you meant to go without.

```ts
import { createGnl } from '@gnldev/durable';
import { AgentMemory } from '@gnldev/memory';
import type { Storage } from '@gnldev/durable';

const withMemory = createGnl({
  storage,
  agents,
  memoryFactory: (s) => new AgentMemory({ storage: s as Storage }),
});
await withMemory.run('assistant', { workKey: 'chat-1-turn-1', resourceId: 'u-1', threadId: 'chat-1', prompt: 'My name is Ali' });
```

### 4.10 Forwarding a browser's `approvals` to the engine

**Wrong:** your server reads `approvals` from the browser's request body and passes it on to
`gnl.run`. Your server is authorised to approve, so whatever it forwards is read as a yes from staff:
a user could approve a call that was meant for someone else.

**Right:** a person answers an approval question through the route that checks who they are (Studio,
or `POST /agents/:name/resume` with a credential that may approve), and your own code passes
`approvals` only from a decision it made itself. Use `approvers: fourEyes()` when the person who
started the work must not be the one who approves.

```ts
import { createGnl, fourEyes } from '@gnldev/durable';

const governed = createGnl({ storage, agents, approvers: fourEyes() });
```

### 4.11 No retention

**Wrong:** runs stay until something sweeps them, and a run holds the prompt it was given. Nothing here
schedules it. Two costs: the database grows, and personal data stays in it. A `workKey` is also
recognised only while its run record lives, so a sweep shorter than your clients' longest retry lets a
late retry start the job again (a swept run leaves a tombstone, and the late retry is refused with
[`409 run_swept`](./errors/run_swept.md) instead).

**Right:** sweep on a schedule of your own, longer than the longest retry your clients can make.

```ts
import { createRetentionSweeper, toJournal } from '@gnldev/durable';

const sweeper = createRetentionSweeper(toJournal(storage.runs), {
  sweep: { olderThanMs: 30 * 24 * 60 * 60 * 1000 },
  intervalMs: 60 * 60 * 1000,
});
sweeper.start();
```

Or from cron: `gnl sweep --older-than 30d` (a dry run until you add `--yes`). One person's data is
erased with `eraseSubject`, not by waiting for a sweep.

### 4.12 A cost limit on a model that has no price

**Wrong:** `limits: { maxCostUsd: 0.5 }` with a model the price table does not know (a new model, a
self-hosted one, a mock). Its steps count as $0, so the limit never fires. The process prints one
warning, and the run goes on. A provider that reports no token usage does the same to `maxTokens` and
`maxCostUsd`. The limit also stops a run only **after** a step, so one step can land above it.

**Right:** give the model a price (`gnl pricing set <model> --input <usd> --output <usd>`, or Studio's
Pricing page), and make the limit loud with `strict`.

```ts
const limited = createGnl({
  storage,
  agents,
  limits: { maxCostUsd: 0.5, strict: true }, // throws for a model with no price, instead of a warning
});
```

### 4.13 A step of a workflow that changes the outside world, not marked

**Wrong:** `step('charge', fn)` for a function that charges. An unmarked step may run twice after a
crash inside it: the journal only knows a step is finished once its result is written.

**Right:** `{ sideEffect: true }`, and a `recover` when the provider can say whether it happened. The
workflow file in section 2 shows it.

### 4.14 Smaller ones, each with a message that names it

- **A typo in an option** (`storge`, `maxStep`): `createGnl` throws and lists the names it knows.
  It does not ignore the option.
- **`@hono/node-server@2`:** install version 1. The CLI, server and Studio are built and tested
  against 1.x; an unpinned install resolves 2.x and npm refuses it next to `@gnldev/cli` (`ERESOLVE`).
- **Postgres behind a transaction-mode pooler** (PgBouncer `pool_mode=transaction`): the store's
  liveness needs a real session and refuses to open (`TransactionPoolerError`). Give the liveness the
  direct URL: `new PostgresStorage({ connectionString: POOLED_URL, liveness: await postgresLiveness({ connectionString: DIRECT_URL }) })`.
- **A secret shorter than 32 bytes in `GNL_HMAC_KEY`:** the store refuses to open.
- **An end-user secret shorter than 32 bytes:** `signSubjectToken` throws.
- **`approve` answered by the person who asked:** refused [`403 approval_not_permitted`](./errors/approval_not_permitted.md). `confirm` is the
  question the requester may answer; `approve` is for someone else.

## 5. Development and production

| | Development | Production |
|---|---|---|
| Start | `pnpm dev` (`gnl dev`): API and Studio, one port, loopback | `pnpm start`, `pnpm worker`, `pnpm schedules`: one process each |
| Store | SQLite file (`runs.db`), or in memory in tests | Postgres, MySQL/MariaDB or MongoDB for several machines; SQLite for one |
| Model | Mock model, no key | A real model; the key in the host's secrets, never in the repository |
| Auth | The token `gnl init` wrote to `.env` | Your own `GNL_ADMIN_TOKEN` (and viewer, client, end-user secret as needed) from the host |
| Studio | On | Behind the same auth, or not mounted |
| Logs | The protections matrix printed at start | Read it once: `gnl doctor` prints it again from the config as loaded |
| Limits | None | `limits`, `timeouts`, `budgets`: set them before a real model is connected |
| Retention | None | A sweep on a schedule (4.11) |
| Shutdown | Ctrl-C | `drainOnSignal` and a kill timeout above 25 s |

Production checklist:

1. A server database, or SQLite on one machine with one file. Not memory.
2. `GNL_HMAC_KEY` set to a secret of at least 32 bytes. Without it the store makes its own key and
   prints a warning; the digests that outlive an erasure are then only as safe as the database backup.
3. Credentials set in the environment, and none in code. The process refuses to start without one.
4. The web, worker and scheduler are started, and each is its own process with `drainOnSignal`.
5. The connection budget is counted: processes x pool size below the server's `max_connections`
   minus 20 (see [the guide, section 7.9b](./GUIDE.md#79b-capacity-what-one-postgres-holds-and-what-adding-machines-does)).
6. `/ready` is the readiness probe (`503` when the store does not answer); `/health` is the liveness probe.
7. `limits`, `timeouts` and, with several customers, `budgets`. Your model has a price in `gnl pricing`, or `maxCostUsd` counts it as $0.
8. Retention on a schedule, longer than your clients' longest retry.
9. A backup of the database. With replication, a synchronous standby: the exactly-once promise assumes
   that a write the database acknowledged is not lost on failover.
10. A test against your real store before release, not only against the in-memory one.

### Environment variables

| Variable | Read by | Meaning |
|---|---|---|
| `GNL_ADMIN_TOKEN` | `gnl dev`, `src/app.ts` that `gnl add host` writes | Bearer token for staff and Studio. Without any credential the process refuses to start |
| `GNL_VIEWER_TOKEN` | same | Read-only staff token |
| `GNL_CLIENT_TOKEN` | same | Application token: your server, acting for end users it names with `resourceId` |
| `GNL_END_USER_SECRET` | same | HS256 secret (32 bytes or more) for the tokens your app signs with `signSubjectToken` |
| `GNL_HMAC_KEY` | the store | Secret of 32 bytes or more that keys the digests the store keeps after an erasure |
| `GNL_ALLOWED_HOSTS` | `@gnldev/auth` | Extra host names the API answers to requests with no identity (comma separated, or `*`) |
| `DATABASE_URL` | the config `gnl init --store pg` writes | The connection string of the server database |
| `PORT`, `HOST` | `src/server.ts` | Port, and bind address (`127.0.0.1` by default; `0.0.0.0` in a container) |
| `APP_ORIGIN` | `src/app.ts` | One browser origin that may call the API directly (CORS) |

The names on the first rows are the scaffold's; `createRestApi` itself takes `auth` as an argument
and reads none of the token variables. Provider keys (`OPENAI_API_KEY` and the like) are the
provider's own.

## 6. Where to go next

- [API reference](./api/README.md): every export, with signature, defaults and when to use it.
- [The guide](./GUIDE.md): how a run works, what the journal holds, the design trade-offs.
- [From the core to the whole framework](./CORE-TO-FRAMEWORK.md): adding one step at a time to an agent you already have.
- [Error pages](./errors/README.md): one page per error code that reaches a client.
- [Protected quickstart](./QUICKSTART-PROTECTED.md): five minutes, ending with a duplicate you watched get refused.
