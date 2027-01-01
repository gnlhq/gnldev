# API reference

One line per published package. Each links to the package README, where its `## API` section lists what the package exports. `@gnldev/durable` is large, so its reference is split into pages:

- [Running an agent](./durable-run.md)
- [Governing a run](./durable-govern.md)
- [Stores](./durable-store.md)
- [Errors, states and reading the journal](./durable-rest.md)
- [Error codes, one page each](../errors/README.md)

| Package | What it is for | Reference |
| --- | --- | --- |
| `@gnldev/durable` | The core: run an agent so a tool effect happens once and a crashed run goes on from its journal; stores, limits, approvals, errors. | [durable pages above](./durable-rest.md) |
| `@gnldev/server` | Turns a `createGnl` registry into an HTTP API with OpenAPI: run, stream, resume, runs. | [`server` API](https://github.com/gnlhq/gnldev/blob/main/packages/server/README.md#api) |
| `@gnldev/client` | Typed REST and SSE client for the server, with React hooks. | [`client` API](https://github.com/gnlhq/gnldev/blob/main/packages/client/README.md#api) |
| `@gnldev/studio` | The operator console: timeline, time travel, approvals, users, budgets. | [`studio` API](https://github.com/gnlhq/gnldev/blob/main/packages/studio/README.md#api) |
| `@gnldev/studio-ui` | The prebuilt web app Studio serves. Not used directly. | [`studio-ui` API](https://github.com/gnlhq/gnldev/blob/main/packages/studio-ui/README.md#api) |
| `@gnldev/cli` | The `gnl` command: init, dev, studio, run inspection, upgrade, sweep, doctor. | [`cli` API](https://github.com/gnlhq/gnldev/blob/main/packages/cli/README.md#api) |
| `create-gnl` | `npm create gnl`: scaffolds a new project. | [`create-gnl` API](https://github.com/gnlhq/gnldev/blob/main/packages/create-gnl/README.md#api) |
| `@gnldev/workflow` | Durable workflows: every step journaled once, a crash resumes where it stopped. | [`workflow` API](https://github.com/gnlhq/gnldev/blob/main/packages/workflow/README.md#api) |
| `@gnldev/queue` | Background jobs run as durable runs; a retried job is the same job. | [`queue` API](https://github.com/gnlhq/gnldev/blob/main/packages/queue/README.md#api) |
| `@gnldev/scheduler` | Cron, interval and one-time triggers that fire once. | [`scheduler` API](https://github.com/gnlhq/gnldev/blob/main/packages/scheduler/README.md#api) |
| `@gnldev/events` | A durable event bus with exactly-once delivery per consumer. | [`events` API](https://github.com/gnlhq/gnldev/blob/main/packages/events/README.md#api) |
| `@gnldev/channels` | Agents on Slack and Telegram: a signed webhook in, one run, one reply. | [`channels` API](https://github.com/gnlhq/gnldev/blob/main/packages/channels/README.md#api) |
| `@gnldev/a2a` | Serve agents to Agent2Agent clients and call remote agents as tools. | [`a2a` API](https://github.com/gnlhq/gnldev/blob/main/packages/a2a/README.md#api) |
| `@gnldev/agui` | AG-UI (CopilotKit) protocol adapter for agents. | [`agui` API](https://github.com/gnlhq/gnldev/blob/main/packages/agui/README.md#api) |
| `@gnldev/chat-adapter` | Vercel AI SDK `useChat` compatibility and a chat route. | [`chat-adapter` API](https://github.com/gnlhq/gnldev/blob/main/packages/chat-adapter/README.md#api) |
| `@gnldev/mcp` | MCP client: external MCP tools become exactly-once, replayable tools. | [`mcp` API](https://github.com/gnlhq/gnldev/blob/main/packages/mcp/README.md#api) |
| `@gnldev/memory` | Semantic recall, working memory and observational memory, all journaled. | [`memory` API](https://github.com/gnlhq/gnldev/blob/main/packages/memory/README.md#api) |
| `@gnldev/rag` | Vector store and a retrieval tool that replays. | [`rag` API](https://github.com/gnlhq/gnldev/blob/main/packages/rag/README.md#api) |
| `@gnldev/cache` | Reuse an answer across runs by content hash. | [`cache` API](https://github.com/gnlhq/gnldev/blob/main/packages/cache/README.md#api) |
| `@gnldev/processors` | Input and output processors: PII redaction, moderation, tool filter. | [`processors` API](https://github.com/gnlhq/gnldev/blob/main/packages/processors/README.md#api) |
| `@gnldev/tool-schema` | Makes tool schemas acceptable to each model provider. | [`tool-schema` API](https://github.com/gnlhq/gnldev/blob/main/packages/tool-schema/README.md#api) |
| `@gnldev/auth` | The auth contract and the free role-based default (bearer, basic). | [`auth` API](https://github.com/gnlhq/gnldev/blob/main/packages/auth/README.md#api) |
| `@gnldev/otel` | Exports runs as OpenTelemetry traces. | [`otel` API](https://github.com/gnlhq/gnldev/blob/main/packages/otel/README.md#api) |
| `@gnldev/evals` | Scorers and an LLM judge that read a run from its journal. | [`evals` API](https://github.com/gnlhq/gnldev/blob/main/packages/evals/README.md#api) |
| `@gnldev/experiment` | Replay a recorded run against a changed agent and count the difference. | [`experiment` API](https://github.com/gnlhq/gnldev/blob/main/packages/experiment/README.md#api) |
| `@gnldev/lab` | Find why an agent did something by replaying runs with parts left out. | [`lab` API](https://github.com/gnlhq/gnldev/blob/main/packages/lab/README.md#api) |
| `@gnldev/optimizer` | Find where the money goes and test cheaper settings by replay. | [`optimizer` API](https://github.com/gnlhq/gnldev/blob/main/packages/optimizer/README.md#api) |
| `@gnldev/semantic-qualify` | Measures a semantic judge and issues the certificate the duplicate gate needs. | [`semantic-qualify` API](https://github.com/gnlhq/gnldev/blob/main/packages/semantic-qualify/README.md#api) |
| `@gnldev/options` | One rule for every options object: an unknown name is refused, with the closest one. | [`options` API](https://github.com/gnlhq/gnldev/blob/main/packages/options/README.md#api) |
| `@gnldev/docs-mcp` | MCP server that gives AI coding assistants the GNL docs. | [`docs-mcp` API](https://github.com/gnlhq/gnldev/blob/main/packages/docs-mcp/README.md#api) |

`@gnldev/auth-ee`, `@gnldev/deploy` and the upgrade tests are not published and are not listed.
