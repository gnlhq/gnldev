# create-gnl

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

`npm create gnl <project-name>` — scaffolds a durable agent project. A thin door: it forwards to
`@gnldev/cli`'s `init` command (single source), which is also what `gnl init` runs inside an existing
project. Template files live in `packages/cli/templates/minimal` (plus the `_e2e` add-on `--e2e`
copies in); everything beyond the base comes from the recipes in `packages/cli/src/recipes.ts`.

## When to use it

- You have no project yet and want one that runs in a minute: a mock model (no API key), a tool that is never silently run twice, a proof test, and `gnl dev`.
- A script or CI job creates projects: every question has a flag, and `--yes` (or no terminal) never prompts.

## When you do not need it

- You already have an app. Run `pnpm add -D @gnldev/cli` and `npx gnl init` in it: it writes only new files and prints the `pnpm add` line, and never edits your `package.json`. (`npm create gnl` in a folder that has a `package.json` does the same thing, because it is the same command.)
- The project already has a `gnl.config.ts`. Use `gnl add <feature>` to grow it.

## Setup

```bash
npm create gnl@latest my-agent
cd my-agent && pnpm install
pnpm test   # the proof: one order, three duplicate tool-calls in one turn → charged once
pnpm dev    # REST API + Studio Playground → http://localhost:3000/studio
```

In an interactive terminal it opens one gate — Recommended · Let me choose · Same as last time — and,
if you choose, four questions: what a repeated piece of work should do, who each run belongs to,
where the record is kept, and how people will reach it. `--yes` skips all of them, so CI never sees a
prompt.

## Options

It takes exactly the options of `gnl init` — `npm create gnl --help` prints them, read from `@gnldev/cli`
so the two cannot differ. Every question has a flag that answers it, and a flag that is not one of them is
refused (exit `1`), never ignored:

```bash
npm create gnl@latest my-agent -- --yes --store pg --features idempotency-tool,e2e
```

| Flag | Values (default) |
|---|---|
| `--preset` | `assistant` (default) · `headless` · `critical` |
| `--identity` | `internal` (default) · `end-users` |
| `--store` | `sqlite` (default) · `pg` · `mysql` · `mongo` |
| `--serving` | `dev` (default) · `own` · `mount` |
| `--host` | `hono` `node` `express` `fastify` `koa` `nest`; needed with `--serving own\|mount` when nothing can ask |
| `--features` | a comma list of feature ids, for example `idempotency-tool,e2e` |
| `--template`, `--e2e`, `--yes` | `minimal` (the only template) · add the durability test · never prompt |

The full description of each flag, and of every command the new project gets, is in the
[`@gnldev/cli` README](../cli/README.md#command-reference).

## API

This package has no importable API: it exports nothing, and its `create-gnl` bin calls `commands.init.run()` from `@gnldev/cli`. To scaffold from code, use `scaffold()` from [`@gnldev/cli`](../cli/README.md#api).

## License

Apache-2.0 — see [LICENSE](./LICENSE).
