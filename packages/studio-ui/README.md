# @gnldev/studio-ui

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

The Studio single-page app: a React + Vite build that `@gnldev/studio` serves as prebuilt static
assets. It has no exports: the package is its `dist/` folder.

## When to use it

You do not install this to use Studio. `@gnldev/studio` depends on it, resolves it at runtime and
serves `dist/` at `/` (`createStudioApp`) or through `createStudioAdmin`. Install `@gnldev/studio`
instead and open `/studio` (or wherever you mounted it).

## When you do not need it

- Always, unless you are working on the Studio UI itself (in a repo clone) or rebuilding it.
- If you only want the JSON API without the pages, use `createStudioApi` from `@gnldev/studio`.
- If `dist/` is missing, Studio still serves its API and shows a "UI not built" page at `/`.

## How it is served

`@gnldev/studio` reads `@gnldev/studio-ui/dist`, injects the API prefix (`window.__GNL_STUDIO__.apiBase`)
into `index.html`, and serves `/`, `/assets/*` and `/THIRD-PARTY-NOTICES.txt` (the last without a
credential: it is a legal notice). `/` carries `frame-ancestors 'none'` and `img-src 'self' data:`, so
the page cannot be framed and does not load remote images. Asset paths are relative, so the app works
under any mount prefix. The app keeps the bearer token you sign in with in the browser's
`localStorage` (key `gnl-token`) and sends it as `Authorization: Bearer` on every API call.

## What it renders

Twenty-two views over a run journal — one route and one sidebar row each, both listed in `src/App.tsx`
(`NAV` and `<Routes>`; `PromptEditor.tsx` and `inspector-thread.tsx` live in `views/` but are
components of other views, not views of their own). Most rows show only when `GET /capabilities` says the
surface is on, so the sidebar is mostly the list of what your `createStudioApp` options turned on.

| Group | Views |
|---|---|
| Runs | **Inspector** (a run step by step, time-travel, fork from any point), **Observability**, **Playground** (talk to an agent and watch the journal fill in), **Networks** (the shape a run actually took) |
| Build | **Agents** (always shown; versions when `agentVersions`), **Tools**, **Workflows**, **Knowledge**, **Evals**, **Lab**, **MCP** |
| Operate | **Jobs**, **Dead-letter**, **Cache**, **Optimizer**, **Scheduler** |
| Governance | **Approvals** (the queue of tool calls waiting on a human), **Audit**, **Organizations**, **Users**, **Policy**, **Pricing** |

The UI is in English and Turkish.

## Building it

```bash
pnpm --filter @gnldev/studio-ui build
```

The build runs `vite build`, then regenerates `dist/THIRD-PARTY-NOTICES.txt`. That step **fails the
build** if a bundled dependency has neither a license file nor a license field, so the notices cannot
quietly fall out of date.

Developing the UI against a running API:

```bash
GNL_STUDIO_API=http://localhost:3000 pnpm --filter @gnldev/studio-ui dev
```

Vite proxies `/api` to `GNL_STUDIO_API` (default `http://localhost:3000`); with no injected config
the app fetches from `/api`.

## API

None. `@gnldev/studio-ui` exports no functions or types; its surface is the HTTP API of
[`@gnldev/studio`](../studio/README.md), whose route table lists what each view calls.

## License

Apache-2.0 — see [LICENSE](./LICENSE).

Bundled third-party dependencies keep their own licenses; see `dist/THIRD-PARTY-NOTICES.txt` in the
published package.
