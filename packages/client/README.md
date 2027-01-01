# @gnldev/client

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

A typed client for talking to agents exposed by `@gnldev/server` — plain HTTP and SSE streaming,
with React hooks on top. It runs in the browser, in Node or in any runtime with `fetch`.

## When to use it

- Your front end (or another service) calls a GNL server's own REST/SSE endpoints and you want the
  typed calls, the stream parser, the failure classes and the token refresh done for you.
- You want React hooks (`useChat`, `useGnlAgent`) that also handle tool approvals.

## When you do not need it

- Your front end already uses the Vercel AI SDK `useChat`: use [`@gnldev/chat-adapter`](../chat-adapter) instead (it serves the AI SDK's wire format).
- Your front end speaks the AG-UI protocol (CopilotKit and other AG-UI clients): use [`@gnldev/agui`](../agui).
- The code that calls the agent lives in the same process as the server: call the agent directly, no HTTP needed.

| You have | Use |
|---|---|
| A custom UI or a service, talking to `@gnldev/server` | `@gnldev/client` (this package) |
| A UI built on the AI SDK `useChat` | `@gnldev/chat-adapter` |
| A UI built on AG-UI (CopilotKit and friends) | `@gnldev/agui` |

The client only talks to the server. It holds no agent code and starts no runs by itself.

## Install

> Install: `pnpm add @gnldev/client` — or use it from a [repo clone](https://github.com/gnlhq/gnldev): `pnpm install && pnpm -r build`.

```bash
npm i @gnldev/client   # peer: @gnldev/durable  ·  optional: react (for the hooks)
```

## One-shot run

```ts
import { GnlClient } from '@gnldev/client';

const api = new GnlClient({ baseUrl: 'http://localhost:3000' });
const result = await api.run('support', { prompt: 'where is my order?' });
console.log(result.text, result.runId);
```

Naming the run matters — and there are two ways to do it. Pass a **`workKey`**, your name for the
unit of work (`api.run('billing', { workKey: 'invoice-4471', resourceId: 'u-ayse', prompt })`), and
the same key later is routed to the same run: the journal replays instead of repeating side effects.
The engine mints the id and hands it back as `result.runId`. Or pass a raw **`runId`** you already
hold. Send neither and the client generates a runId for you; send both and the server refuses, so it
never invents one beside your `workKey`.

## An end user's own token

When the browser holds a short-lived end-user token (`@gnldev/auth` `roleAuth({ endUsers })`), give
the client a way to get a fresh one. It asks before the token expires, and once after a `401` (then
retries the request once). Concurrent requests share one refresh.

```ts
import { GnlClient, tokenFrom } from '@gnldev/client';

const gnl = new GnlClient({
  baseUrl: 'https://gnl.example.com',
  // Your app's own route (see @gnldev/auth `subjectTokenEndpoint`), called with your session cookie.
  getToken: tokenFrom('/gnl-token'),
  refreshSkewSec: 30, // refresh this long before `exp` (default 30)
});
```

`getToken` can be any function returning a token, or `null` when there is no session. The token is
kept in memory, never in `localStorage`. A read that fails (`401`, `404`, …) throws `GnlHttpError`.
`getToken` overrides an `Authorization` header passed in `headers`.

`tokenFrom(url)` POSTs to `url` with same-origin cookies and reads `{ token }` from the JSON answer. A `401` or `403`
means "no session" and gives `null`; any other failure throws, so a network blip is not read as a logout.

Call **`client.clearToken()`** at logout, and whenever the signed-in user changes without a page reload. Otherwise the
next user's requests go out on the previous user's token until it expires.

## Reads and the other calls

```ts
import { GnlClient } from '@gnldev/client';

const api = new GnlClient({ baseUrl: 'http://localhost:3000', headers: { authorization: 'Bearer …' } });
const agents = await api.listAgents();               // GET /agents -> AgentMeta[]: { name, model, system?, hasTools, maxSteps }
const runs = await api.listRuns({ topLevel: true }); // GET /runs -> RunSummary[]; topLevel: requests only, not the sub-agents they started
const journal = await api.getRun(runs[0].runId);     // GET /runs/:id -> JournalEntry[], the run's timeline
```

`run(name, input)` answers `RunResult` (`runId`, `text?`, `finishReason?`, `interrupts`, `replayedToolCalls?`). A refusal
is returned, not thrown: `error`, `status`, `code`, `detail`, `retryAfter` and `resumable` are set, and `runId` is filled
in from the `X-Gnl-Run-Id` header or your own id (it is `''` when no run existed). `resume(name, runId, approvals, input?)`
sends the approvals with the same `runId` and releases the suspended tool calls; `approvals` maps a `toolCallId` to
`true` or `false`. A run that was started through `stream` must be resumed through `stream` (`stream(name, { runId,
approvals })`): the hooks do this for you. Every method URL-encodes the agent name.

`RunInput` has `prompt`, `messages`, `threadId` (a conversation), `resourceId` (whose it is), `approvals`, and the
`workKey` / `runId` pair above.

Constructor options: `baseUrl` (required), `headers`, `fetch` (for a runtime without one, or a test), `getToken`,
`refreshSkewSec`. An unknown option is refused with an error that names the closest one.

## Streaming

```ts
for await (const ev of api.stream('support', { prompt: 'hello' })) {
  if (ev.event === 'text-delta') process.stdout.write(ev.data.text);
}
```

`stream(name, input, signal?)` yields `StreamEvent`s; pass an `AbortSignal` to stop it. Streaming the same run again
(after an approval, or after a reconnect) replays what the journal holds first: the client hands your code each
content event only once, so a chat UI does not show a tool call twice. With `streamTo(name, input, handlers, signal?)`
you give callbacks instead: `onText`, `onToolCall`, `onToolResult`, `onReasoning`, `onInterrupt`, `onError`, `onDone`,
and `onEvent` for every event without its own callback (`source`, `file`, `step-*`, `tool-input-*`, `tool-error`, `raw`).
It returns `{ runId, finishReason? }`. When you passed a `workKey`, that `runId` is the id the engine derived, read from
the `done` event.

A stream ends on `done`, `error` or `interrupt`. A server `error` event is yielded like any other
event (and goes to `onError(message, failure)` in `streamTo`). `failure` is a `GnlRunError`: `code` (see `docs/errors`),
`retryable`, `runId`, and `retryAfter` and `detail` when the server gave them. `retryable` means the same request may
succeed if it is sent again unchanged with that `runId` (another worker holds the run, the provider or the server
failed): what the run did is read from its record, not done twice. Two failures have no server event and are thrown instead,
from `stream` and `streamTo` alike: a refusal (`GnlHttpError`, e.g. `409`/`422`/`429`) and a stream
whose connection closed before the run's ending (`GnlStreamIncompleteError`, `code:
'stream_incomplete'`). The text received before a cut is not a finished answer; the run is durable, so
streaming the same `runId` again replays what it journaled and carries on. Both carry `code`, `retryable` and `runId`
too. The React hooks put every one of them in `error`:

```tsx
import { useGnlAgent } from '@gnldev/client/react';
import type { GnlClient } from '@gnldev/client';

function Failure({ api }: { api: GnlClient }) {
  const { error, stream } = useGnlAgent(api, 'support');
  if (!error) return null;
  return <p>{error.message}{error.retryable && <button onClick={() => stream({ runId: error.runId })}>Try again</button>}</p>;
}
```

## React

```tsx
import { useChat } from '@gnldev/client/react';
import type { GnlClient } from '@gnldev/client';

function Chat({ api }: { api: GnlClient }) {
  const { messages, input, setInput, send, loading, interrupts, approve } = useChat(api, 'support');
  return (
    <>
      {messages.map((m, i) => <p key={i}><b>{m.role}</b>: {m.content}</p>)}
      {interrupts.map((it) => (
        <button key={it.toolCallId} onClick={() => approve(it.toolCallId, true)}>approve</button>
      ))}
      <input value={input} onChange={(e) => setInput(e.target.value)} disabled={loading} />
      <button onClick={send} disabled={loading}>send</button>
    </>
  );
}
```

`useGnlAgent(client, name)` is the lower-level hook if you want `run`/`stream`/`resume`/`reset` without the
input-box state. Both hooks surface `interrupts` — the tool calls the server paused for approval — and `approve`
(`useChat`) or `resume(approvals)` (`useGnlAgent`) resumes the **same run** rather than starting a new one. It goes back
through the endpoint the turn used: a streamed turn is resumed by streaming, a one-shot turn by `POST .../run`.
`resume` acts on the last run the hook saw, so it does nothing before the first turn has produced a `runId`.

Both hooks also give:

- `finishReason`: `'length'` means the last answer was cut at the model's output limit. `run()` returns it, and `streamTo()` returns it and hands it to `onDone`.
- `toolErrors`: the tools that failed during the current turn (`{ toolCallId, toolName?, error }`). A failed tool does not end the run, and the model often still writes an answer, so an empty `error` does not mean every tool worked. Cleared when the next turn starts.
- `error`: why the last turn failed (see Streaming above). `loading`, `runId` and `messages` (`{ role, content, reasoning? }`; `reasoning` is the thinking trace of a reasoning model).

`useChat(client, name, opts)` takes `{ stream?: boolean; threadId?: string; resourceId?: string }`. `stream` defaults to
`true`; `false` makes every turn a one-shot `run`. `threadId` and `resourceId` are sent with every prompt. An option it
does not know is refused with an error that names the closest one. `send()` ignores an empty input and a call made
while a turn is running. React 18 or newer; `react` is an optional peer.

## API

Everything below is exported from `@gnldev/client`, except the two hooks (`@gnldev/client/react`).

### What an app calls

| Export | What it is |
|---|---|
| `GnlClient` | The client: `run`, `resume`, `stream`, `streamTo`, `listAgents`, `listRuns`, `getRun`, `clearToken` |
| `GnlClientOptions` | Constructor options: `baseUrl`, `headers`, `fetch`, `getToken`, `refreshSkewSec` |
| `tokenFrom(url, { fetch? })` | A `getToken` that asks your app's own token endpoint |
| `GnlHttpError`, `GnlStreamIncompleteError` | What a refused request and a cut stream throw. `GnlHttpError` has `status`, `code`, `detail`, `retryAfter`, `runId`, `retryable` |
| `GnlRunError`, `GnlFailure` | A run's failure with `code`, `retryable`, `runId`, `retryAfter`, `detail`; what `onError` and the hooks' `error` carry |
| `RunInput`, `RunResult`, `AgentMeta`, `StreamEvent`, `StreamHandlers` | The request, the answer, the agent list entry, the event union and the `streamTo` callbacks |
| `Interrupt`, `RunSummary`, `JournalEntry` | Types re-exported from `@gnldev/durable`: a tool call waiting for approval, a run in the list, one journal entry |
| `useGnlAgent` / `useChat` | React hooks (from `@gnldev/client/react`), with the types `UseGnlAgent`, `UseChat`, `UseChatOptions` and `AgentError` (an `Error` that may carry `GnlFailure` fields) |
| `genRunId()` | A run id generator (`crypto.randomUUID()`, else time plus random), if you want to mint one client-side |

### For people who build their own UI state

| Export | What it is |
|---|---|
| `parseSSEStream(body)` | The SSE parser, usable on its own (yields complete frames only: a frame still open when the body ends is dropped) |
| `applyStreamEvent`, `appendUserMessage` | The pure reducers the hooks are built from — testable without a renderer |
| `initialChatState`, `ChatState`, `ChatMessage` | The state they work on: `messages`, `interrupts`, `runId?`, `finishReason?`, `replayedToolCalls?`, `toolErrors?` |

### Internal exports — do not build on these

`applyRunResult` is exported for the package's own tests and for server-response handling inside the hooks
(`@internal`: it reduces a server response, and a newer server may add fields). Use `useGnlAgent` or `client.run` instead.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
