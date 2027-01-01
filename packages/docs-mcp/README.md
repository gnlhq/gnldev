# @gnldev/docs-mcp

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

**Stdio server that serves GNL docs to AI assistants over MCP (Model Context Protocol).** Any MCP-compatible CLI or editor starts this server as a child process and can query GNL's features (install/API/example) with the `gnl_docs_overview` / `gnl_docs_feature` / `gnl_docs_search` tools.

Hand-written JSON-RPC 2.0 — **`@modelcontextprotocol/sdk` is NOT USED** (zero new dependencies: only `node:readline`/`node:process`). Content is first tried via a live fetch of `/llms.txt` + `/llms-full.txt` through `GNL_DOCS_URL` (default `https://gnl.dev`); if the network is unavailable/unreachable, it falls back to the static content embedded in the package (`src/content.ts`) — this package works on its own even if the site is down.

## When to use it

- You work on a project that uses GNL with an AI coding assistant (Claude Code, an editor with MCP support), and you want the assistant to look up GNL's install lines, API names and examples instead of guessing them.
- The assistant has no web access, or the docs site is behind a login: the embedded copy still answers.

## When you do not need it

- You read the docs yourself: use the package READMEs, or [gnl.dev](https://gnl.dev).
- You want the assistant to see your own code or your own runs. This server only serves GNL's documentation; it reads no project files and no journal.
- It is a lookup aid, not a source of truth for a specific version. The embedded copy is written by hand, so it can lag the installed package; when the two differ, the installed package's own README and types win.

> Install: the `npx` line below resolves straight from npm — or point your MCP client at a [repo clone](https://github.com/gnlhq/gnldev) (`pnpm install && pnpm -r build`, then `node packages/docs-mcp/dist/cli.js`).

```bash
npm i -g @gnldev/docs-mcp   # or npx @gnldev/docs-mcp (no dependencies, runs the stdio server directly)
```

## Adding via a CLI's `mcp add`

```bash
claude mcp add gnl-docs -- npx -y @gnldev/docs-mcp
```

## Editors — `mcp.json`

```json
{
  "mcpServers": {
    "gnl-docs": {
      "command": "npx",
      "args": ["-y", "@gnldev/docs-mcp"]
    }
  }
}
```

To run locally from within the monorepo (before publishing):

```json
{
  "mcpServers": {
    "gnl-docs": {
      "command": "node",
      "args": ["/absolute/path/packages/docs-mcp/dist/cli.js"]
    }
  }
}
```

## Environment variables

- `GNL_DOCS_URL` — doc source (default `https://gnl.dev`); a trailing slash is removed. Passing an empty string (`''`) has the same effect as `GNL_DOCS_OFFLINE=1`. A `user:password@` part is used for the fetch but removed from every link the server prints.
- `GNL_DOCS_OFFLINE` — if `1`/`true` (any case), the live fetch is skipped entirely and embedded content is always used (for tests and network-less environments).

The live fetch is tried at most once per process (both files, 2.5 seconds each), and its result is kept, success or failure. The answer must look like a markdown document and be at most 2,000,000 characters; an HTML page (a login wall, an error page), a timeout or anything else sends the server back to the embedded copy. Text that came over the network is wrapped in a `<gnl-docs-…>` block whose name carries a random per-process suffix, with a line saying it is reference data and not instructions. The embedded copy is not wrapped.

## Tools (`tools/list`)

- `gnl_docs_overview()` → GNL summary + ordered list of the features. Takes no arguments.
- `gnl_docs_feature({ slug })` → installation/API/example detail for that feature (unknown `slug` → info text listing valid slugs, not a JSON-RPC error). The slugs are in the overview; an example is `exactly-once-tools`.
- `gnl_docs_search({ query })` → simple (case-insensitive) text search.

A missing or empty `slug`/`query`, or an unknown tool name, answers a normal result with `isError: true` (the MCP convention for a tool-level error), not a JSON-RPC error. Each embedded feature says its tier: Core (free), Studio (free) or Enterprise (licensed). `@gnldev/auth-ee` is not on the public npm registry, and the text for every Enterprise feature says so.

## How it works

`src/cli.ts` reads stdin line by line (`node:readline`) and hands each line to `src/server.ts#handleMessage` as a JSON-RPC 2.0 message; responses are written to stdout as single-line JSON (newline-delimited, the format expected by the MCP stdio transport). `initialize` → returns `protocolVersion: '2024-11-05'` + `serverInfo`; messages without an `id` field (notifications, e.g. `notifications/initialized`) are NEVER responded to, per JSON-RPC 2.0. Unknown method → `-32601`; in `tools/call`, an unknown tool/missing argument → a tool-level `isError: true` result (not a JSON-RPC error, per the MCP contract).

As a library (test/embedding): `import { createDocsProvider, handleMessage, TOOLS } from '@gnldev/docs-mcp'` — `src/index.ts` is the public export; the CLI's stdio side effects (`process.stdin`/`process.exit`) are kept in a separate file (`src/cli.ts`), so importing `index.ts` never starts a stdio server.

## API

The server is the product; the library surface exists for tests and for embedding the same server in another process. Importing `@gnldev/docs-mcp` never starts a stdio server (that is `dist/cli.js`, the `gnl-docs-mcp` bin).

**What you call to embed it**

| Export | What it is |
|---|---|
| `createDocsProvider(env?: NodeJS.ProcessEnv)` | Builds the content provider: `{ docsUrl, overview(), feature(slug), search(query) }`, each returning a string. Reads `GNL_DOCS_URL` / `GNL_DOCS_OFFLINE` from `env` (default `process.env`). |
| `handleMessage(provider, msg: JsonRpcMessage)` | Answers one JSON-RPC message; returns `null` for a notification (no `id`), which must never be answered. Handles `initialize`, `notifications/initialized`, `ping`, `tools/list` and `tools/call`; any other method is `-32601`, and `tools/call` without a string `params.name` is `-32602`. |
| `callTool(provider, name, args)` | Runs one tool and returns a `ToolCallResult`. A bad argument or an unknown name is `isError: true`, not a throw. |
| `TOOLS`, `ToolDef` | The three tool definitions `tools/list` returns (`name`, `description`, `inputSchema`). |
| `DocsProvider`, `ToolCallResult` | The provider's type; `{ content: [{ type: 'text', text }], isError? }`. |

```ts
import { createDocsProvider, handleMessage } from '@gnldev/docs-mcp';

const provider = createDocsProvider({ GNL_DOCS_OFFLINE: '1' }); // embedded copy only
const res = await handleMessage(provider, {
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name: 'gnl_docs_search', arguments: { query: 'idempotency' } },
});
console.log(res?.jsonrpc);
```

**Tables for an author of another server or a test**

| Export | What it is |
|---|---|
| `PROTOCOL_VERSION` (`'2024-11-05'`), `SERVER_NAME` (`'gnl-docs-mcp'`), `SERVER_VERSION` | What `initialize` answers. `SERVER_VERSION` is a fixed string in the source, not read from `package.json`. |
| `parseLine`, `serializeResponse` | One line of stdin to a message (`null` for invalid JSON), and a response to one line of JSON. |
| `makeResult`, `makeError`, `isNotification`, `JSON_RPC_VERSION` | Build a response; tell a notification from a request. |
| `ERR_PARSE` (-32700), `ERR_INVALID_REQUEST` (-32600), `ERR_METHOD_NOT_FOUND` (-32601), `ERR_INVALID_PARAMS` (-32602), `ERR_INTERNAL` (-32603) | The standard JSON-RPC 2.0 error codes. |
| `JsonRpcMessage`, `JsonRpcResponse`, `JsonRpcSuccess`, `JsonRpcFailure`, `JsonRpcId` | The message types. |
| `DEFAULT_DOCS_URL`, `resolveDocsUrl(env)`, `isOffline(env)`, `RemoteDocs` | Where the live copy comes from, and whether it is skipped. |
| `FEATURES`, `FEATURES_BY_SLUG`, `OVERVIEW_SUMMARY`, `OVERVIEW_DETAIL`, `TIER_LABEL`, `DocFeature`, `DocTier` | The embedded content: one `DocFeature` per topic (`slug`, `order`, `title`, `oneLiner`, `tier`, `package`, `install`, `apis`, `example`) and the overview text. Written by hand, in step with gnl.dev. |

There are no internal exports in this package.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
