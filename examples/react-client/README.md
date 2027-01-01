# @gnldev/react-client-example

A demo of `@gnldev/client/react`: **useChat + streaming + interrupt approve**. No API key needed (echo mock backend). The backend keeps runs in memory, on port 3000 and loopback only, with open access on purpose (it is a local demo).

Two terminals:

```bash
# 1) backend (echo mock model, :3000)
pnpm --filter @gnldev/react-client-example run server

# 2) frontend (Vite, :5173 → /agents,/runs proxy → :3000)
pnpm --filter @gnldev/react-client-example dev
```

Browser: http://localhost:5173

## What it shows
- [src/App.tsx](src/App.tsx) — `const chat = useChat(client, 'assistant', { stream: true })` → messages, streaming token flow, Approve/Deny for `chat.interrupts`, `chat.loading`/`chat.error`. The echo backend calls no tool, so no interrupt ever appears here: the buttons are wired for an agent whose guard suspends a tool call.
- [src/server.ts](src/server.ts) — auto-REST + SSE via `createRestApi(...)`; echo mock model.
- Proxy ([vite.config.ts](vite.config.ts)) for same-origin → no CORS.

## Connecting to your own backend
For a real agent, run the backend with `@gnldev/cli` (`gnl dev`, which also listens on port 3000 unless you pass `--port`) and point `GnlClient`'s baseUrl at it; or change the proxy target in `vite.config.ts`. `gnl dev` refuses to start with no credential: set `GNL_ADMIN_TOKEN` (or pass `--allow-open-access` on a machine you alone use) and send it as a header with `new GnlClient({ baseUrl, headers: { authorization: 'Bearer <token>' } })`.
