# @gnldev/cli

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

The `gnl` developer CLI. Three groups of commands, all wired straight to `@gnldev/durable`'s own exports
(`reconstructState`/`forkRun`/`resumeRun`/`sweepRuns`/`purgeRun`/`getRunCost`, plus the journal's own
`listRuns`/`readRun`) —
nothing here reimplements durability, it just puts it in your terminal. **One runtime dependency** (`tsx`, to load your
`gnl.config.ts`): no commander/yargs/chalk/ora/inquirer — colors, tables and the checkbox are
hand-rolled ANSI (see
[Supply-chain hygiene](../../README.md#supply-chain-hygiene)).

> Install: `npm create gnl@latest` scaffolds a fresh project; `pnpm add -D @gnldev/cli` adds the CLI to an existing one. (Or run it from a [repo clone](https://github.com/gnlhq/gnldev): `pnpm install && pnpm -r build`, then `node packages/cli/dist/cli.js <command>`.)

```bash
npm i -g @gnldev/cli   # or: npx @gnldev/cli <command>
```

## Project

| Command | What |
|---|---|
| `gnl init [dir]` | Scaffold a new project (mock model, no API key required). In an interactive terminal it opens **one gate question** — Recommended · Let me choose · Same as last time — and, if you choose, **at most four more**: what should happen when the same work arrives twice (`--preset`), whose runs these are (`--identity`), where the record of every run is kept (`--store`), and how people will reach it (`--serving`; choosing a server asks which framework, `--host`). Ends by printing the protections matrix it just configured. Run in an EXISTING project it writes only new files and prints the `pnpm add` line rather than editing your manifest. |
| `gnl init [dir] --features a,b,c` | Names the feature files to write. It answers no QUESTION, so the gate still opens in a terminal — pair it with `--yes` for a silent run. An unknown id errors with the valid list (exit 1). |
| `gnl init [dir] --template minimal [--e2e]` | The static starter. `--e2e` adds a durability test. The retired `--template full` is accepted and resolves to `--features idempotency-tool,e2e`. Same gate as above; `--yes` is what makes any of these silent. |
| `gnl init [dir] --preset ... --identity ... --store ... --serving ...` | A flag **answers** its question, so that question is not asked. Values: `assistant\|headless\|critical`, `internal\|end-users`, `sqlite\|pg`, `dev\|own\|mount`. A misspelled value exits 1 rather than scaffolding an unprotected project. |
| `gnl init [dir] --yes` | Every unanswered question takes its recommended default. The prompt also **never opens without a TTY** (`stdin` not a terminal → defaults), so CI and agents are safe. |
| `gnl add <idempotency-tool\|chat\|schedule\|job\|processors\|cache\|otel\|rag\|mcp\|memory\|workflow\|auth>` | Add a feature recipe to an existing project: writes its file under `src/` (never overwrites), **adds the dependencies that file imports** to your package.json, writes any `.env.example` lines it reads, adds a script when the recipe is a process (worker, scheduler), and prints the `gnl.config.ts` wiring (the config is decoupled — you edit the plain config object, no `defineConfig`). `processors` asks which guards you want; `--only a,b` answers that without a prompt. |
| `gnl add model <nvidia\|openai\|anthropic\|openai-compatible>` | Write a real provider next to the mock (never over it), add the AI SDK provider dependency and its `.env.example` keys, and print the one import line to change. |
| `gnl add host <hono\|node\|express\|fastify\|koa\|nest> [--mount]` | Give the project its own server entry, or (with `--mount`) print the measured lines that plug it into the server you already run. |
| `gnl dev [--config gnl.config.ts] [--host] [--allow-open-network]` | Hot-reload dev server: REST API + Studio Playground on one port. Restarts when `gnl.config.ts` or `src/` changes. |
| `gnl studio [--config ...] [--port 4747] [--host] [--allow-open-network]` | Studio (inspector + Playground) standalone |
| `gnl doctor [--share]` | What is protecting this project (the same matrix `gnl dev` prints, from `describeProtections`), plus two local stamps read out of the journal: the first run, the first time a duplicate guard actually refused something, and the gap between them. `--share` prints a copyable block with **no names in it** — no telemetry, no network call. |

```bash
gnl init my-agent --features idempotency-tool,e2e && cd my-agent && pnpm install && pnpm test   # proves idempotency
```

### Templates

- **`minimal`** (default, and the only one) — one agent, mock model, the journal you chose, `gnl dev`.
  The smallest thing that runs.
- **`full`** — **retired.** It was a five-file fork of `minimal` that existed to add one tool and one
  test, and it drifted from the original in three separate places before anyone noticed. The name
  still works and produces the same project: it now resolves to
  `--features idempotency-tool,e2e` — a side-effecting `chargeOrder` tool with `idempotency: 'args'`
  (`idempotencyKey: (a) => a.orderId`), a mock model that actually calls it, and a `test/e2e.test.ts`
  reproducing the documented duplicate-toolCallId pattern end to end.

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
| `gnl sweep [--older-than 30d] [--include-suspended] [--include-unfinished] [--yes] [--json]` | Retention sweep (`sweepRuns`): permanently deletes ended runs older than the threshold. **Dry-run by default** — prints what *would* be deleted; pass `--yes` (or `--force`) to actually delete. Suspended runs are kept unless `--include-suspended` is given, and listed by id with what each waits for, those with a call or a step whose effect is not known first. A run with no recorded ending (`running`, though its worker may be long gone) is kept and listed by id unless `--include-unfinished` is given. A run it could not delete is listed with the reason, and the others are deleted all the same. |
| `gnl pricing [list] \| set <model> --input <usd> --output <usd> [--cached <usd>] \| rm <model> \| test <model> --in <tok> --out <tok>` | The price table `maxCostUsd` and organization spend limits read. `DEFAULT_PRICING` ships compiled into `@gnldev/durable`, so it is stale the day it ships — and a model missing from it prices at **$0**, which means a ceiling cannot fire at any threshold. `set` writes the store's pricing document, LAYERED over the shipped table so adding tomorrow's model cannot un-price `gpt-4o`. `test` prices a hypothetical run and names **which entry answered**: `priceFor` matches by longest prefix, so a whole model family can share one row and a wrong answer looks exactly like a right one. Writes are compare-and-set — a concurrent edit is reported, not swallowed. |
| `gnl rm <runId> [--yes] [--include-unfinished] [--json]` | Permanently delete one run and its sub-agent/network children (`purgeRun`). Refuses without confirmation: `--yes` skips the prompt, otherwise you get a `y/N` prompt in a TTY, and a hard refusal (exit 1) non-interactively — never a silent no-op. When the run, or one under it, has not ended, the question says so first (its state, its last activity, how many of its calls have an effect that is not known); `--yes` alone does not skip that question, and without a terminal the delete needs `--include-unfinished` as well. |
| `gnl pending [--wait [--timeout 10m]] [--json] [--not-done <call or step key> --yes] [--happened <step key> --output <json>] [--config gnl.config.ts]` | What the store still has in hand, in groups. **Calls in doubt** (a side-effecting call stopped mid-body by a process that is gone, one whose body threw, or one that ran out of retries without reporting) and **running work** block a shutdown or an upgrade; **runs awaiting an approval** do not. **Workflow steps in doubt** (a side-effect step that threw or was cut off) are listed whatever their run reads and answered the same way: "It happened" with what the step returned, because the next step reads it (without a terminal `--happened <step key> --output '<json>'`, `null` for nothing), or "It did not happen" (`--not-done <step key> --yes`); one of a failed or canceled run blocks nothing, and a failed run is then started again by you. A call in doubt is put to its tool's `recover()` first; in a terminal a person decides the rest — "It happened" (`declareInDoubtDone`, recorded on the result as `declaredBy`; the tool is not run again), "It did not happen — run it again" (`declareInDoubtNotDone`; the call runs once more as a new attempt, and the answer covers that one attempt only — asked to confirm first with one sentence, `DID_NOT_RUN_CONFIRMATION` from `@gnldev/durable`: a wrong answer does the work a second time; declining writes nothing), cancel the run, or leave it to the version that started it (the question starts on "Leave it": Enter without moving writes nothing, whether or not the terminal is tall enough to show the choices; the confirmation sentence is shown in full at every width when the terminal can show the question, a shorter terminal shows its first rows). Both answers are offered for any call in doubt. Sending an approval again does not answer it. Without a terminal nothing is asked: the list is printed (`--json` too) and the exit code is 2 while something blocks. `--not-done <call key> --yes` answers "it did not run" for one listed call without a terminal (the keys are in `--json`); without `--yes` it is refused with the same sentence and nothing is written. `--not-done=<call key>` is the same as `--not-done <call key>`; a flag `gnl pending` does not know is refused with a sentence naming the nearest one, and nothing is read or written. See [Guarantees and limits](../durable/README.md#guarantees-and-limits). `--wait` waits while only running work blocks, for `--timeout` at most (default `10m`; the syntax of `gnl sweep --older-than`: `45s`, `30m`, `2h`). It says it is still waiting every 15 s. When the timeout passes, nothing is canceled: the list is printed with the process holding each item and since when, the exit code is 2 as without `--wait`, and `--json` adds `timedOut: true`. A frozen process (SIGSTOP, a paused VM) is alive to every liveness check, so it is waited for until the timeout. |
| `gnl upgrade [--list \| --dry-run] [--only <step>[,<step>]] [--wait [--timeout 10m]]` | Brings a store an earlier version wrote up to this one (`storage.upgrade()`). With no flag it runs every pending step; `--list` shows each step, whether it is pending, what it does and what would stop it, and writes nothing; `--only` runs just those named. The steps: `format-2` (a store 0.19 wrote: the lists of values twelve tables accept, and the status of a run that ended while a run it delegated waits, with the counts and lists kept by it; no row is removed), `legacy-rename`, `legacy-…` (a store 0.18 wrote: its rows moved to this version's tables), then the steps of the installed packages (`<package>/<step>`). A store older than 0.18 goes through 0.18's own `gnl upgrade` first. What `format-2` locks, the database rights it needs, and how runs 0.19 recorded read afterwards (they keep their ending until they run again: a workflow that failed without a wait has no `failed` status, one stopped by `maxSteps` reads `completed`): [Upgrading a store](https://github.com/gnlhq/gnldev/blob/main/packages/durable/README.md#upgrading-a-store-gnl-upgrade). A step whose prerequisite is still pending is refused, with the command that runs both. `gnl doctor` lists pending steps.<br>**The store's own steps do not wait for the work in hand**: they decide and continue nothing. Once every step has run the upgrade is complete, and a call in doubt or a run under way is listed as information: answer it with `gnl pending`, before or after this version starts. Only a package's step that must not run beside the earlier version's processes is held back by such work; `--wait` then waits for running work as `gnl pending --wait` does, with the same `--timeout` (default `10m`), and waits for nothing when no step is held back.<br>**Exit codes, for a deploy script:** `0` every step this version needs has run: start it. `1` a step failed or would be refused (`--list` too), or an installed package's step is not registered: the message says what to do, and the same command continues where it stopped. `2` a step is held back by work in hand, or `--only` left out some of the store's own steps. |
| `gnl adopt-org [<id>] [--yes]` | Moves data written before organizations were configured into one organization (`adoptIntoOrg`). Without `--yes` it only previews. It asks for the organization id and never guesses one; with no id and no terminal it stops. The store refuses an id it has not registered. |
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
- `--json` is supported everywhere it's useful (scriptable, stable-shaped output); errors always go to
  stderr with a non-zero exit code, never a silently-empty stdout.

## Config
Every storage command accepts `--config` (default `gnl.config.ts`). The config is GENERATED from your
answers rather than copied — see [`generateConfig`](src/scaffold.ts) for the shape (`defineConfig` /
`GnlDevConfig`: a `CreateGnlConfig` — `journal` or `storage`, `agents` — plus dev server options like
`port`/`studio`/`auth`).

## Programmatic surface
Two entry points, split by what they need installed.

**`@gnldev/cli`** — `defineConfig`/`loadConfig`, `scaffold`/`generateConfig`, the `RECIPES` feature
list, the checkbox prompt reducer, and `commands`/`commandList`: the same `Command` registry `cli.ts`
dispatches through, for embedding/tests that want to drive a command's `run()` without spawning the
`gnl` binary. Nothing here names an optional peer, so it type-checks in a project that has only
`@gnldev/durable` — including under `skipLibCheck: false`.

**`@gnldev/cli/dev`** — `buildDevApp`/`serveDev`/`loadDevRuntime`/`resolveAuthProvider` and the `load*`
runtime resolvers. Everything here is typed against the optional peers (`@gnldev/durable`, `server`,
`studio`, `studio/ai`, `memory`, `auth`, `hono`, `@hono/node-server`), because it exists to boot them
from the target project. Importing this subpath means you are running the dev server and therefore
have them.

These used to be one entry, which put those peer type references into the program of anyone importing
the package at all: `import { scaffold } from '@gnldev/cli'` in a project with none of them installed
produced 16 `TS2307: Cannot find module` errors. Nothing was removed — the dev half moved.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
