# @gnldev/cli

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

The `gnl` developer CLI. Three groups of commands, all wired straight to `@gnldev/durable`'s own exports
(`reconstructState`/`forkRun`/`resumeRun`/`sweepRuns`/`purgeRun`/`getRunCost`, plus the journal's own
`listRuns`/`readRun`) —
nothing here reimplements durability, it just puts it in your terminal. **One third-party runtime dependency** (`tsx`, to load your
`gnl.config.ts`; the other, `@gnldev/options`, is ours): no commander/yargs/chalk/ora/inquirer — colors, tables and the checkbox are
hand-rolled ANSI (see
[Supply-chain hygiene](../../README.md#supply-chain-hygiene)).

> Install: `npm create gnl@latest` scaffolds a fresh project; `pnpm add -D @gnldev/cli` adds the CLI to an existing one. (Or run it from a [repo clone](https://github.com/gnlhq/gnldev): `pnpm install && pnpm -r build`, then `node packages/cli/dist/cli.js <command>`.)

```bash
npm i -g @gnldev/cli   # or: npx @gnldev/cli <command>
```

## When to use it

- You start a project, or add GNL to one you have (`gnl init`, `gnl add`).
- You develop locally: `gnl dev` (REST API + Studio Playground on one port, hot reload) or `gnl studio`.
- You look at runs from a terminal or a CI job: `gnl runs`, `gnl run`, `gnl inspect`, `gnl doctor`, `gnl eval`.
- You operate a store: fork, resume, sweep, delete, answer a call in doubt, upgrade the store (`gnl fork`, `gnl resume`, `gnl sweep`, `gnl rm`, `gnl pending`, `gnl calls`, `gnl upgrade`, `gnl pricing`).

## When you do not need it

- Your app already runs on its own server (`gnl add host`, or your own). The CLI is not part of the running app: it never serves production traffic, and `gnl dev` / `gnl studio` are for the machine you develop on.
- You only use `@gnldev/durable` as a library. Every command here is also a function there (`forkRun`, `resumeRun`, `sweepRuns`, `purgeRun`, …); the CLI adds the terminal, not new behaviour.
- The inspect and operate commands need a `gnl.config.ts` with `storage` (or `journal`). A project without one can still use `gnl init`, `gnl add` and `gnl eval`.

## Minimal setup

```bash
npm create gnl@latest my-agent      # same as: npx @gnldev/cli init my-agent
cd my-agent && pnpm install
pnpm dev                            # gnl dev — http://127.0.0.1:3000/studio
gnl runs                            # after a run: list it
```

Every command except `init` and `add` loads `gnl.config.ts` through `tsx`, and first reads a `.env` file in the current directory (a variable already set in the shell is never overwritten).

## Project

| Command | What |
|---|---|
| `gnl init [dir]` | Scaffold a new project (mock model, no API key required). In an interactive terminal it opens **one gate question** — Recommended · Let me choose · Same as last time — and, if you choose, **at most four more**: what should happen when the same work arrives twice (`--preset`), whose runs these are (`--identity`), where the record of every run is kept (`--store`), and how people will reach it (`--serving`; choosing a server asks which framework, `--host`). Ends by printing the protections matrix it just configured. Run in an EXISTING project it writes only new files and prints the `pnpm add` line rather than editing your manifest. |
| `gnl init [dir] --features a,b,c` | Names the feature files to write. It answers no QUESTION, so the gate still opens in a terminal — pair it with `--yes` for a silent run. An unknown id errors with the valid list (exit 1). |
| `gnl init [dir] --template minimal [--e2e]` | The static starter. `--e2e` adds a durability test. The retired `--template full` is accepted and resolves to `--features e2e`. Same gate as above; `--yes` is what makes any of these silent. |
| `gnl init [dir] --preset ... --identity ... --store ... --serving ...` | A flag **answers** its question, so that question is not asked. Values: `assistant\|headless\|critical`, `internal\|end-users`, `sqlite\|pg\|mysql\|mongo`, `dev\|own\|mount`. A misspelled value exits 1 rather than scaffolding an unprotected project. |
| `gnl init [dir] --yes` | Every unanswered question takes its recommended default. The prompt also **never opens without a TTY** (`stdin` not a terminal → defaults), so CI and agents are safe. |
| `gnl add <idempotency-tool\|chat\|schedule\|job\|processors\|cache\|otel\|rag\|mcp\|memory\|workflow\|auth>` | Add a feature recipe to an existing project: writes its file under `src/` (never overwrites), **adds the dependencies that file imports** to your package.json, writes any `.env.example` lines it reads, adds a script when the recipe is a process (worker, scheduler), and **wires it into `gnl.config.ts`** (the lines `gnl init --features` would have written). A config you reshaped by hand is left alone and the lines are printed instead; a recipe that is a process (`job`, `schedule`) has nothing to wire and prints how to run it. The config is a plain object — no `defineConfig` needed. `processors` asks which guards you want; `--only a,b` answers that without a prompt. |
| `gnl add model <nvidia\|openai\|anthropic\|openai-compatible>` | Write a real provider next to the mock (never over it), add the AI SDK provider dependency and its `.env.example` keys, and print the one import line to change. |
| `gnl add host <hono\|node\|express\|fastify\|koa\|nest> [--mount]` | Give the project its own server entry, or (with `--mount`) print the measured lines that plug it into the server you already run. |
| `gnl dev [--config gnl.config.ts] [--port N] [--host <addr>] [--allow-open-network] [--allow-open-access]` | Hot-reload dev server: REST API + Studio Playground on one port (default `3000`, or `PORT`, or `port` in the config; `--port` wins). Restarts when `gnl.config.ts` or a file it imports changes. It refuses to start with no credential at all, on any address, unless you pass `--allow-open-access` (or `--allow-open-network`, which implies it): set `GNL_ADMIN_TOKEN` (`gnl init` writes one into `.env`) or `auth` in the config. |
| `gnl studio [--config gnl.config.ts] [--port 4747] [--host <addr>] [--allow-open-network]` | Studio (inspector + Playground) standalone, without the REST API, on port `4747`. Reads auth the same way `gnl dev` does. With no credential it serves open on loopback (and prints `auth: open`); off loopback it refuses unless `--allow-open-network`. |
| `gnl doctor [--share]` | What is protecting this project (the same matrix `gnl dev` prints, from `describeProtections`), plus two local stamps read out of the journal: the first run, the first time a duplicate guard actually refused something, and the gap between them. `--share` prints a copyable block with **no names in it** — no telemetry, no network call. |

```bash
gnl init my-agent --features idempotency-tool,e2e && cd my-agent && pnpm install && pnpm test   # proves idempotency
```

### Templates

- **`minimal`** (default, and the only one) — one agent, a second agent that calls a side-effecting
  `chargeOrder` tool (`idempotency: 'args'`), a mock model that actually calls it, the journal you chose,
  `gnl dev`, and `test/proof.test.ts`: the documented duplicate-toolCallId pattern end to end. The
  smallest thing that runs, and it already shows the point of the framework.
- **`full`** — **retired.** It was a five-file fork of `minimal` that drifted from the original in three
  separate places. The name still works: it now resolves to `--features e2e`, which adds the replay
  durability test (`test/e2e.test.ts`) to the base project. The charge tool and the proof test it used
  to add are part of every project now.

### Where these listen

Both commands bind `127.0.0.1` — reachable only from your machine. They previously passed no hostname
at all, which made Node bind *every* interface while the startup line said `http://localhost:…`; on a
shared network that published an admin surface (run purge, managed-agent promote, cache invalidation,
and a Playground that spends your API keys) to anyone who could reach the port.

To reach the server from elsewhere — a container, another machine — name the address:

```bash
gnl dev --host 0.0.0.0            # refused unless auth is configured
GNL_ADMIN_TOKEN=… gnl dev --host 0.0.0.0
gnl dev --host 0.0.0.0 --allow-open-network   # deliberately open, on a network you trust
```

Auth comes from `gnl.config` (`auth: { admin: { token: … } }`) or from `GNL_ADMIN_TOKEN` /
`GNL_VIEWER_TOKEN`. `gnl studio` now reads it the same way `gnl dev` always has — it previously ignored
auth entirely, so its admin API was open no matter what you had configured.

**If you run `gnl dev` inside a container**, add `--host 0.0.0.0`; without it the port is no longer
reachable from the host.

**Without auth, the server answers only the names that mean this machine** — `localhost`, `*.localhost`
and any IP address (so `http://192.168.1.20:4747` from your phone, and Docker's published
`localhost:<port>`, need nothing). Any other name answers 403 `host_not_allowed`: that is the shape of a
DNS-rebinding page, which could otherwise read your runs and drive the API through your own browser. If
the name is yours — a custom dev hostname, a tunnel, Codespaces — list it in one line:

```bash
GNL_ALLOWED_HOSTS=mybox.test gnl dev
GNL_ALLOWED_HOSTS=.ngrok-free.app,.trycloudflare.com gnl dev   # leading dot: every name under it
GNL_ALLOWED_HOSTS=.app.github.dev gnl studio                   # Codespaces port forwarding
```

`*` answers every name. With auth configured the check does not run — see
[`host_not_allowed`](../../docs/errors/host_not_allowed.md).

## Inspect (read-only)
These need a `gnl.config.ts` with `storage` (recommended, e.g. `SqliteStorage`) or a raw `journal` —
same rule `gnl dev`/`gnl studio` already follow: no storage/journal configured → a clear error, nothing silent.

| Command | What |
|---|---|
| `gnl runs [--status completed\|suspended\|failed\|running\|canceled\|pending] [--work-key <key>] [--limit N] [--json]` | List runs: id · status · model steps · tool calls · cost · thread, newest first. `--work-key` matches the caller's declared name for the work EXACTLY (never a prefix) — the readable question an opaque `run1_` id can no longer answer; a WORK KEY column appears when any run declared one. A run that ended reads its ending; when runs it delegated still wait, a line under the table says how many, and each of those is listed as `suspended` under its own id |
| `gnl run <runId> [--raw] [--json]` | A single run's timeline (materialized messages/tool-calls + cost). `--raw` prints the underlying journal entries instead. |
| `gnl inspect <runId> --step N [--json]` | **Time-travel in the terminal**: the materialized state at journal entry N (`reconstructState`) — messages so far + any tool-calls still pending. `N` ranges `0..<entries for that run>`; the command tells you the valid range if you're out of bounds. |

```bash
$ gnl runs --config gnl.config.ts
RUN ID    STATUS     MODEL STEPS  TOOL CALLS  COST (USD)  THREAD
order-9   completed  2            1           $0.0004     -
order-8   suspended  1            1           $0.0001     -

$ gnl inspect order-9 --step 1
order-9  step 1/3
  assistant  [{"type":"tool-call","toolCallId":"c","toolName":"charge","input":"{\"amount\":20}"}]
  pending (awaiting result): charge[c]
```

### `gnl eval` — an eval gate for CI

`gnl eval [files or dirs…] [--journal .gnl/evals.db] [--resume <id>] [--json]` runs every `*.eval.ts`
under `./evals` (or the paths given), prints each scorer's mean against its threshold, and exits 1 when a
suite falls short, a case does not finish (also when the suite has no `thresholds`; the output names each case), or a threshold names a scorer the suite does not have. It needs
no `gnl.config.ts`; a suite is a file whose default export is `defineEval` from `@gnldev/evals` (see its
README). Each invocation runs every case again — results are kept by case and scorers, not by the code
that produced them, so replaying an earlier run would hide the change a CI run asks about. `--resume <id>`
continues an invocation that was cut off; the id is printed when it starts. `--json` prints the report
for a step that reads it.

## Operate (mutating)
| Command | What |
|---|---|
| `gnl fork <runId> [--step N] [--to newRunId] [--json]` | **Differentiator**: non-destructively copies a run's first `N` model steps (+ referenced tool results) into a new runId (`forkRun`) — continue LIVE from a past step instead of just looking at it. `N` defaults to the run's full length (a complete, independently-continuable copy). The source run is never touched. |
| `gnl resume <runId> --agent <name> [--approve id1,id2] [--deny id3] [--json]` | Resume a suspended (Guard `require-approval`) or crashed run with a registered `config.agents[name]` — `resumeRun` reads the original prompt/messages back from the journal itself, you only supply the agent + any approval decisions. |
| `gnl sweep [--older-than 30d] [--include-suspended] [--include-unfinished] [--dry-run] [--yes] [--json]` | Retention sweep (`sweepRuns`): permanently deletes ended runs older than the threshold. **Dry-run by default** — prints what *would* be deleted; pass `--yes` (or `--force`) to actually delete. `--dry-run` is accepted and changes nothing: it is already the default. Suspended runs are kept unless `--include-suspended` is given, and listed by id with what each waits for, those with a call or a step whose effect is not known first. A run with no recorded ending (`running`, though its worker may be long gone) is kept and listed by id unless `--include-unfinished` is given. A run it could not delete is listed with the reason, and the others are deleted all the same. |
| `gnl pricing [list] \| set <model> --input <usd> --output <usd> [--cached <usd>] \| rm <model> \| test <model> --in <tok> --out <tok>` | The price table `maxCostUsd` and organization spend limits read. `DEFAULT_PRICING` ships compiled into `@gnldev/durable`, so it is stale the day it ships — and a model missing from it prices at **$0**, which means a ceiling cannot fire at any threshold. `set` writes the store's pricing document, LAYERED over the shipped table so adding tomorrow's model cannot un-price `gpt-4o`. Prices are USD per 1M tokens. `test` prices a hypothetical run (`--in`/`--out` default to 1,000,000 tokens, `--cached` to 0) and names **which entry answered**: `priceFor` matches by longest prefix, so a whole model family can share one row and a wrong answer looks exactly like a right one. Writes are compare-and-set — a concurrent edit is reported, not swallowed. |
| `gnl rm <runId> [--yes] [--include-unfinished] [--json]` | Permanently delete one run and its sub-agent/network children (`purgeRun`). Refuses without confirmation: `--yes` skips the prompt, otherwise you get a `y/N` prompt in a TTY, and a hard refusal (exit 1) non-interactively — never a silent no-op. When the run, or one under it, has not ended, the question says so first (its state, its last activity, how many of its calls have an effect that is not known); `--yes` alone does not skip that question, and without a terminal the delete needs `--include-unfinished` as well. |
| `gnl pending [--wait [--timeout 10m]] [--json] [--not-done <call or step key> --yes] [--happened <step key> --output <json>] [--config gnl.config.ts]` | What the store still has in hand, in groups. **Calls in doubt** (a side-effecting call stopped mid-body by a process that is gone, one whose body threw, or one that ran out of retries without reporting) and **running work** block a shutdown or an upgrade; **runs awaiting an approval** do not. **Workflow steps in doubt** (a side-effect step that threw or was cut off) are listed whatever their run reads and answered the same way: "It happened" with what the step returned, because the next step reads it (without a terminal `--happened <step key> --output '<json>'`, `null` for nothing), or "It did not happen" (`--not-done <step key> --yes`); one of a failed or canceled run blocks nothing, and a failed run is then started again by you. A call in doubt is put to its tool's `recover()` first; in a terminal a person decides the rest — "It happened" (`declareInDoubtDone`, recorded on the result as `declaredBy`; the tool is not run again), "It did not happen — run it again" (`declareInDoubtNotDone`; the call runs once more as a new attempt, and the answer covers that one attempt only — asked to confirm first with one sentence, `DID_NOT_RUN_CONFIRMATION` from `@gnldev/durable`: a wrong answer does the work a second time; declining writes nothing), cancel the run, or leave it to the version that started it (the question starts on "Leave it": Enter without moving writes nothing, whether or not the terminal is tall enough to show the choices; the confirmation sentence is shown in full at every width when the terminal can show the question, a shorter terminal shows its first rows). Both answers are offered for any call in doubt. Sending an approval again does not answer it. Without a terminal nothing is asked: the list is printed (`--json` too) and the exit code is 2 while something blocks. `--not-done <call key> --yes` answers "it did not run" for one listed call without a terminal (the keys are in `--json`); without `--yes` it is refused with the same sentence and nothing is written. `--not-done=<call key>` is the same as `--not-done <call key>`; a flag `gnl pending` does not know is refused with a sentence naming the nearest one, and nothing is read or written. See [Guarantees and limits](../durable/README.md#guarantees-and-limits). `--wait` waits while only running work blocks, for `--timeout` at most (default `10m`; the syntax of `gnl sweep --older-than`: `45s`, `30m`, `2h`). It says it is still waiting every 15 s. When the timeout passes, nothing is canceled: the list is printed with the process holding each item and since when, the exit code is 2 as without `--wait`, and `--json` adds `timedOut: true`. A frozen process (SIGSTOP, a paused VM) is alive to every liveness check, so it is waited for until the timeout. |
| `gnl upgrade [--list \| --dry-run] [--only <step>[,<step>]] [--wait [--timeout 10m]]` | Brings a store an earlier version wrote up to this one (`storage.upgrade()`). With no flag it runs every pending step; `--list` shows each step, whether it is pending, what it does and what would stop it, and writes nothing; `--only` runs just those named. The steps: `format-2` (a store 0.19 wrote: the lists of values twelve tables accept, and the status of a run that ended while a run it delegated waits, with the counts and lists kept by it; no row is removed), `legacy-rename`, `legacy-…` (a store 0.18 wrote: its rows moved to this version's tables), then the steps of the installed packages (`<package>/<step>`). A store older than 0.18 goes through 0.18's own `gnl upgrade` first. What `format-2` locks, the database rights it needs, and how runs 0.19 recorded read afterwards (they keep their ending until they run again: a workflow that failed without a wait has no `failed` status, one stopped by `maxSteps` reads `completed`): [Upgrading a store](https://github.com/gnlhq/gnldev/blob/main/packages/durable/README.md#upgrading-a-store-gnl-upgrade). A step whose prerequisite is still pending is refused, with the command that runs both. `gnl doctor` lists pending steps.<br>**The store's own steps do not wait for the work in hand**: they decide and continue nothing. Once every step has run the upgrade is complete, and a call in doubt or a run under way is listed as information: answer it with `gnl pending`, before or after this version starts. Only a package's step that must not run beside the earlier version's processes is held back by such work; `--wait` then waits for running work as `gnl pending --wait` does, with the same `--timeout` (default `10m`), and waits for nothing when no step is held back.<br>**Exit codes, for a deploy script:** `0` every step this version needs has run: start it. `1` a step failed or would be refused (`--list` too), or an installed package's step is not registered: the message says what to do, and the same command continues where it stopped. `2` a step is held back by work in hand, or `--only` left out some of the store's own steps. |
| `gnl adopt-org [<id>] [--yes]` | Moves data written before organizations were configured into one organization (`adoptIntoOrg`). Without `--yes` it only previews. It asks for the organization id and never guesses one; with no id and no terminal it stops. The store refuses an id it has not registered. It reads the config path from the `GNL_CONFIG` environment variable (default `gnl.config.ts`); a `--config` flag is not read. |
| `gnl calls recover <runId> <toolCallId> [--org <id>] [--ran [--note <text>] \| --not-run --yes]` | Settles a call that was executing or in doubt when its run ended and whose holder is gone. The tool's `recover()` is asked; for a tool without one, give your own verdict. "It did not run" is refused while the call's holder process is alive. Nothing is written without a verdict. A run that has not ended is answered with `gnl pending`. `gnl calls recover --claim <dup\|xid\|sem> <scopeKind> <scopeId> <toolName> <keyHash>` does the same for a claim whose run was deleted while the call was in flight (`gnl pending` prints the exact line). |
| `gnl runs release-held --owner queue\|scheduler [--org <id>] [--run <runId>]... [--limit N]` | For a deployment that removed `@gnldev/queue` or `@gnldev/scheduler`: clears that package's hold on runs it owned. It refuses while the package is installed in the project. |
| `gnl triggers release <id>` · `gnl triggers done-horizon-floor <ms>` | Scheduler triggers: free the fire hold of a live process that stopped renewing it; raise (never lower) the floor of the one-shot `done` horizon. |
| `gnl erasures find <id> [--org <org>] [--json]` | Was this person erased? Prints the receipts of the id's erasures in the organization: the erasure id, when it was asked and finished, who asked, and the counts. |

```bash
$ gnl resume order-8 --agent billing --approve call-42
order-8  →  completed  (agent: billing)
  Charged.

$ gnl sweep --older-than 30d
(dry-run — pass --yes to actually delete; older than 30d)
Would delete 3 run(s):
  order-1  (completed, last activity 2026-05-01T00:00:00.000Z)
  ...
```

## Other
- `gnl --version` / `-v` — installed version.
- `gnl help [command]` — this help, or one command's usage.
- `gnl --help` — grouped list (Project / Inspect / Operate) of every command actually implemented.
- Unknown command → an error + a "did you mean" suggestion, exit code 1.
- `gnl <command> --help` (or `-h`) prints that command's usage and does nothing else. Arguments after a bare `--` are never read as flags.
- `--json` is supported on the commands where it helps (listed in the [command reference](#command-reference)); errors always go to
  stderr with a non-zero exit code, never a silently-empty stdout.

## Command reference

Read this table when you need the exact flags, defaults, environment variables and exit codes. The sections above explain each command in prose.

**Rules for every command**

- **Exit codes.** `0` done. `1` any error (a thrown message goes to stderr as `gnl: <message>`; an unknown command or option too). Two commands add `2`: `pending` and `upgrade`. A command that is cut short by `Ctrl-C` in a prompt prints `cancelled` and exits `0`.
- **`--config <path>`** (default `gnl.config.ts`) is read by every command that loads your config. It is not read by `init`, `add` and `eval`, and `adopt-org` takes the path from `GNL_CONFIG`.
- **`.env`** in the current directory is loaded before the config is, by every command that loads the config. A variable already set in your shell wins.
- **A flag that takes a value** is written `--name value`. `pending` and `calls` also accept `--name=value`, and refuse a flag they do not know, naming the nearest one (`init` refuses an unknown flag too). The other commands ignore a flag they do not know, so check the spelling.
- **`--json`** prints one JSON document instead of text. It exists on `runs`, `run`, `inspect`, `eval`, `fork`, `resume`, `sweep`, `pricing`, `rm`, `pending`, `triggers` and `erasures`.
- **One-shot commands close the store** they opened when they finish. `dev` and `studio` keep running.
- **Environment variables the CLI reads**

  | Variable | Read by | What |
  |---|---|---|
  | `GNL_ADMIN_TOKEN`, `GNL_VIEWER_TOKEN`, `GNL_CLIENT_TOKEN`, `GNL_SUPERADMIN_TOKEN` | `dev`, `studio`, `doctor` | A credential per role. Each role can also be given as `GNL_<ROLE>_USER` + `GNL_<ROLE>_PASS`. `auth` in the config wins over the variable. |
  | `GNL_END_USER_SECRET` | `dev`, `studio`, `doctor` | The secret end users' own tokens are signed with (`auth.endUsers.secret`). |
  | `GNL_LICENSE_KEY` | `dev`, `studio`, `doctor` | A paid `@gnldev/auth-ee` licence key (same as `license` in the config). |
  | `GNL_ALLOWED_HOSTS` | `dev`, `studio` | Extra host names the server answers when no auth is configured. See [Where these listen](#where-these-listen). |
  | `PORT` | `dev` | Port when `--port` is not given. |
  | `APP_ORIGIN` | `dev` | One browser origin allowed by CORS (the scaffolded `src/identity.ts` points at it). |
  | `GNL_HOME` | `init` | Folder that holds the remembered answers (`init-answers.json`); default `~/.gnl`. |
  | `GNL_CONFIG` | `adopt-org` | Config path; default `gnl.config.ts`. |
  | `USER` | `pending`, `calls` | Name recorded as who gave an answer (default `operator`). |

### Project

| Command | Flags (default) | When to use it |
|---|---|---|
| `gnl init [dir]` | `--preset assistant\|headless\|critical` (`assistant`) · `--identity internal\|end-users` (`internal`) · `--store sqlite\|pg\|mysql\|mongo` (`sqlite`) · `--serving dev\|own\|mount` (`dev`) · `--features a,b,c` · `--host hono\|node\|express\|fastify\|koa\|nest` · `--template minimal` · `--e2e` · `--yes`. `dir` defaults to `.`. | Start a new project, or add GNL to an existing app. A flag answers its question; `--yes` or no terminal takes every default. `--serving own\|mount` needs `--host` when it cannot ask. Exit `1`: unknown flag or value, a directory that is not empty and has no `package.json`, a directory that already has `gnl.config.ts`. `--template` and `--e2e` are refused in an existing project; so is `--serving own`. Remembers your answers in `~/.gnl/init-answers.json` for "Same as last time". |
| `gnl add <feature>` | `<feature>`: `idempotency-tool` `chat` `schedule` `job` `processors` `cache` `otel` `rag` `mcp` `memory` `workflow` `auth`. `--only a,b` (for `processors`; a prompt in a terminal, its defaults otherwise) · `--yes` (skip that prompt). | Grow a project one feature at a time. Run it in a folder that has `gnl.config.ts`, else exit `1`. Never overwrites a file. |
| `gnl add model <provider>` | `nvidia` `openai` `anthropic` `openai-compatible` | Swap the mock model for a real one. Writes `src/models/<provider>.ts` and the `.env.example` keys; you change one import in the agent. |
| `gnl add host <framework> [--mount]` | `hono` `node` `express` `fastify` `koa` `nest` | The day you deploy: writes `src/app.ts` and `src/server.ts` (with `--mount`: only `src/app.ts`, and prints the lines for the server you already run). Exit `1` if a file it would write exists. |
| `gnl dev` | `--config` · `--port N` (`PORT`, then config `port`, then `3000`) · `--host <addr>` (`127.0.0.1`) · `--allow-open-network` · `--allow-open-access` | Build locally. REST + Studio Playground, restarts on change. Exit `1` at once if the config file does not exist. Any other start-up failure (no credential, a non-loopback `--host` without auth, a busy port, a broken config) prints a message and the watcher waits for you to fix the file. |
| `gnl studio` | `--config` · `--port N` (`4747`, a whole number `0`-`65535`) · `--host <addr>` (`127.0.0.1`) · `--allow-open-network` | Look at runs in the browser without running the REST API. |

### Inspect (read-only)

| Command | Flags (default) | When to use it |
|---|---|---|
| `gnl runs` | `--status completed\|suspended\|failed\|running\|canceled\|pending` · `--work-key <key>` (exact match) · `--limit N` (no limit) · `--json` · `--config` | List runs, newest first, with cost. Filters are applied before `--limit`. |
| `gnl runs release-held` | `--owner queue\|scheduler` (required) · `--org <id>` (the root) · `--run <runId>` (repeatable; default every held run of that owner) · `--limit N` (a whole number from 1) · `--json` · `--config` | A deployment removed `@gnldev/queue` or `@gnldev/scheduler` and runs are still held. Exit `1` while that package is installed. |
| `gnl run <runId>` | `--raw` (journal entries) · `--json` · `--config` | One run's messages, tool calls and cost. Exit `1` when the run is not found. |
| `gnl inspect <runId>` | `--step N` (required, `0..<entries>`) · `--json` · `--config` | The state of a run at journal entry N. |
| `gnl eval [files or dirs…]` | `--journal <file>` (`.gnl/evals.db`) · `--resume <id>` · `--json`. Default path `./evals`. | Run `*.eval.ts` suites in CI. Exit `1` when a threshold is missed, a case does not finish, or no suite is found. Needs `@gnldev/evals` and `@gnldev/durable/sqlite` in the project. Reads no `gnl.config.ts`. |
| `gnl doctor` | `--share` · `--config` | After a change, and before a release: what protects this project, the first run and the first duplicate refused. Exit `1` when a store upgrade would be refused, a package's upgrade step is not registered, or the upgrade state cannot be read. Writes nothing. |

### Operate (changes the store)

| Command | Flags (default) | When to use it |
|---|---|---|
| `gnl fork <runId>` | `--step N` (all model steps) · `--to <newRunId>` · `--json` · `--config` | Continue from a past step under a new run id. The source run is never touched. |
| `gnl resume <runId>` | `--agent <name>` (required, a key of `config.agents`) · `--approve id1,id2` · `--deny id3` · `--json` · `--config` | Finish a suspended or crashed run from a terminal. |
| `gnl sweep` | `--older-than <n><ms\|s\|m\|h\|d>` (`30d`) · `--include-suspended` · `--include-unfinished` · `--dry-run` · `--yes` (alias `--force`) · `--json` · `--config` | Retention. Deletes nothing without `--yes`. |
| `gnl pricing [list]` | `--json` · `--config` | Read the price table. |
| `gnl pricing set <model>` | `--input <usd>` and `--output <usd>` (required, per 1M tokens, `0` allowed) · `--cached <usd>` | Price a model that is missing from the shipped table. A model with no price counts as $0. |
| `gnl pricing rm <model>` | | Remove your override. |
| `gnl pricing test <model>` | `--in <tokens>` (1000000) · `--out <tokens>` (1000000) · `--cached <tokens>` (0) | See which entry prices a model and what a run would cost. |
| `gnl rm <runId>` | `--yes` · `--include-unfinished` · `--json` · `--config` | Delete one run and the runs under it. Exit `1` without `--yes` and without a terminal. |
| `gnl adopt-org [<id>]` | `--yes` (alias `--force`) | After you turn on organizations: move older data into one. Preview first. |
| `gnl pending` | `--wait` · `--timeout <dur>` (`10m`) · `--json` · `--not-done <key> --yes` · `--happened <step key> --output <json>` · `--config` | Before a deploy or shutdown, and whenever a call is in doubt. Exit `2` while something blocks; `1` on an error. |
| `gnl calls recover <runId> <toolCallId>` | `--org <id>` · `--ran [--note <text>]` or `--not-run --yes` · `--config` | A call whose run ended and whose holder is gone. Exit `1` when the call could not be settled. |
| `gnl calls recover --claim <dup\|xid\|sem> <scopeKind> <scopeId> <toolName> <keyHash>` | `--org <id>` · `--ran` or `--not-run --yes` (one is required) · `--config` | A claim whose run was deleted while the call was in flight. `--note` is refused here. |
| `gnl triggers release <id>` | `--json` · `--config` | A scheduler process froze and its trigger still holds the fire. |
| `gnl triggers done-horizon-floor <ms>` | `--json` · `--config` | Raise the floor of the one-shot `done` horizon (a whole number of ms; it only goes up). |
| `gnl erasures find <id>` | `--org <org>` · `--json` · `--config` | Answer "was this person erased, when, by whom". |
| `gnl upgrade` | `--list` or `--dry-run` (write nothing) · `--only <step>[,<step>]` · `--wait [--timeout <dur>]` (`10m`) · `--config` | After installing a new version on a store an older one wrote. Exit `0` complete, `1` a step failed or would be refused, `2` held back by work in hand. |

### Other

| Command | What |
|---|---|
| `gnl help [command]` · `gnl --help` | The grouped list, or one command's usage. `gnl <command> --help` also works. |
| `gnl --version` · `gnl -v` | The installed version. |

## Config
Every command that reads a store accepts `--config` (default `gnl.config.ts`; `gnl adopt-org` reads `GNL_CONFIG` instead, and `gnl eval`, `gnl init` and `gnl add` load no config). The config is GENERATED from your
answers rather than copied — see [`generateConfig`](src/scaffold.ts) for the shape (`defineConfig` /
`GnlDevConfig`: a `CreateGnlConfig` — `journal` or `storage`, `agents` — plus dev server options like
`port`/`studio`/`auth`).

## API

Two entry points, split by what they need installed.

**`@gnldev/cli`** does not name an optional peer, so it type-checks in a project that has only
`@gnldev/durable` — including under `skipLibCheck: false`. **`@gnldev/cli/dev`** boots the dev server
and is typed against the optional peers (`@gnldev/durable`, `server`, `studio`, `studio/ai`, `memory`,
`auth`, `hono`, `@hono/node-server`); importing it means you are running the dev server and have them.

These used to be one entry: `import { scaffold } from '@gnldev/cli'` in a project with none of the
peers produced 16 `TS2307: Cannot find module` errors. Nothing was removed — the dev half moved.

### Programmatic surface

**Config — what you call in `gnl.config.ts`**

| Export | What it is, and when |
|---|---|
| `defineConfig(config: GnlDevConfig): GnlDevConfig` | Types your `gnl.config.ts`: `export default defineConfig({ … })`. It returns its argument, and refuses an option name it does not know, naming the nearest one. Optional: a plain `export default { … } satisfies GnlDevConfig` is the same config, and is what `gnl init` writes. |
| `GnlDevConfig` | A `CreateGnlConfig` (`storage` or `journal`, `agents`, `preset`, …) plus the dev-server options: `port` (default `3000`), `studio` (`false` turns the Playground off; default on), `title` (the OpenAPI title), `subjects` (`'internal'` or `'end-users'`: a declaration for the protections matrix, read by nothing at runtime), `surfaces` (formats mounted on the REST API while `gnl dev` runs), `auth` (`superAdmin`, `admin`, `client`, `viewer`, `endUsers`), `license`, `licensePublicKey`, `licenseStrict`. |
| `loadConfig(path: string): Promise<GnlDevConfig>` | What every command calls: reads `.env`, imports the file (a `default` export, a `config` export or the whole module), and throws unless it has `storage` or `journal`. Use it to run a command's code yourself, in a script or a test. Under plain `node` a `.ts` config needs `tsx` registered first. |

```ts
import { defineConfig } from '@gnldev/cli';
import { SqliteStorage } from '@gnldev/durable/sqlite';

export default defineConfig({
  storage: new SqliteStorage('runs.db'),
  agents: {},
  port: 3000,
});
```

**Scaffolding — for a tool that creates projects (this is what `create-gnl` calls)**

| Export | What it is |
|---|---|
| `scaffold(targetDir: string, opts?: ScaffoldOptions): ScaffoldResult` | Writes a new project. Throws when the directory exists and is not empty. Synchronous. |
| `ScaffoldOptions` | `name` (package name; default the folder name) · `template` (`'minimal'`, or the retired `'full'`) · `features` (ids from `FEATURE_IDS`, overrides `template`) · `answers` (`{ preset, identity, store, serving }`, as `gnl init` collects them) · `e2e` (add the durability test) · `host` + `hostMode` (`'own'` or `'mount'`: write a server entry). An option name it does not know is refused. |
| `ScaffoldResult` | `dir`, `files` (every file written), `template` (`'minimal'` or `'custom'`), `features`, `aliasedFrom` (set when a retired template name was used). |
| `TemplateName` | `'minimal'`. |
| `generateConfig(recipes: Recipe[], answers?: InitAnswers): string` | The text of the `gnl.config.ts` that `gnl init` writes for a set of recipes and answers (default answers: `assistant`, `internal`, `sqlite`, `dev`). |

```ts
import { scaffold } from '@gnldev/cli';

const res = scaffold('./my-agent', { features: ['idempotency-tool', 'e2e'] });
console.log(res.template, res.files.length);
```

**Tables and registry — for an author of a tool that wraps the CLI**

| Export | What it is |
|---|---|
| `RECIPES` | Every recipe by id: the twelve features, and `model-nvidia`, `model-openai`, `model-anthropic`, `model-openai-compatible` (`gnl add model <provider>` maps to these). |
| `FEATURE_IDS` | The ids `--features` accepts, in checkbox order: the twelve features, then `e2e`. The model recipes are not in it. |
| `CHECKBOX_ITEMS`, `CheckboxItem` | One `{ id, label, hint }` row per feature id, for a picker. |
| `isFeature(id)` | `true` when `id` is in `FEATURE_IDS`. |
| `Recipe`, `RecipeWiring`, `WiringPlace` | What a recipe is: `id`, `label`, the `file` it writes, its `contents`, the package it needs (`dep`, `depRange`, `extraDeps`), a `script` for a process, `.env.example` lines (`env`), and the `wiring` that goes into `gnl.config.ts` (`place` is `'agentTool'` or `'configField'`). |
| `QUESTIONS` | The four questions `gnl init` asks, as data: `id`, `flag`, `title`, `options`. |
| `commands`, `commandList`, `GROUP_LABELS` | The command registry `cli.ts` dispatches through: `commands[name]` or the ordered `commandList`. Call `commands.runs.run({ argv: ['--json'] })` to drive a command from a test without spawning `gnl`; it prints to stdout and sets `process.exitCode`, as the binary does. |
| `Command`, `CommandCtx`, `CommandGroup` | `{ name, group, summary, usage, run(ctx) }`, with `ctx = { argv }` (the arguments after the command name), and `group` one of `'project'`, `'inspect'`, `'operate'`. |

**`@gnldev/cli/dev` — resolving the project's own packages**

`gnl` does not bundle the runtime; it loads `@gnldev/durable`, `server`, `studio` and the rest from the
project that owns the `gnl.config.ts`, so a CLI and the project's packages never run as two copies.
A tool that embeds this does the same.

| Export | What it is |
|---|---|
| `projectDirOf(configPath)` | The folder the config lives in: where packages are looked up from. |
| `resolveFromProject(spec, projectDir)` | Imports `spec` from that folder's `node_modules`. |
| `loadDurable`, `loadServer`, `loadStudio`, `loadStudioAi`, `loadMemory`, `loadAuth`, `loadHono`, `loadNodeServer` (each `(projectDir) => Promise<module>`) | `resolveFromProject` for one package each. `loadDurable` refuses a `@gnldev/durable` older than the CLI needs, with a sentence that says so. |

**Internal exports — do not build on these.** They are exported because the CLI's own files use them, or
are tagged `@internal`, and can change in any release: `buildDevApp`, `serveDev`, `loadDevRuntime`,
`resolveAuthProvider`, `DevRuntimeModules` (the steps of `gnl dev`; run `gnl dev` instead) · `reducer`,
`initState`, `selection`, `decodeKey`, `checkboxPrompt`, `SelectState`, `Key`, `PromptItem` (the
hand-rolled checkbox prompt's state machine and terminal loop).

## License

Apache-2.0 — see [LICENSE](./LICENSE).
