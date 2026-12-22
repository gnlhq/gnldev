# @gnldev/upgrade-tests (private)

Opens databases written by an earlier release with the current code, and checks the upgrade
contract on every run instead of leaving it to a reviewer:

- the schema migrates, and a second open (a restart, another process) changes nothing;
- nothing the old release left pending is skipped, and nothing it finished runs again;
- no side effect repeats (a charge, a tool call, a workflow step);
- old data is still reachable through a documented API — or the documented refusal holds, and the
  documented way through works;
- erasure and retention leave nothing behind (or name what they could not reach).

Not published, and not part of the root `pnpm test` (it needs the published older releases and a Postgres to
be complete). CI runs it in full, in the `upgrade-from-0-9-0` job, and a red there stops a release. Run it
with `pnpm test:legacy`.

## Layout

| Path | What |
| --- | --- |
| `fixtures/0.9.0/*.db` | SQLite files exactly as 0.9.0 left them, one per area. |
| `fixtures/0.9.0/postgres-work*.sql` | Postgres dumps (plain SQL) of the queue and events scenarios. |
| `fixtures/0.9.0/notes-*.json` | What 0.9.0 did while writing them (what ran, its cursors, its errors). Tests read these. |
| `generate/0.9.0.mjs` | Writes the fixtures, with the 0.9.0 code. |
| `generate/shapes.mjs` | The workflows, models, documents and ids both sides build: the generator from 0.9.0, the tests from the workspace. |
| `test/from-0.9.0/` | One file per area: queue, events, workflow, scheduler, memory, rag, evals, PII tool results; `work-real-backends` for Postgres. |
| `test/mixed-0.9.0/` | A rolling deploy: a 0.9.0 process (a child, `run-0.9.0.mjs`) and the current code on one file. |
| `fixtures/0.10.0/runs.db`, `postgres-runs.sql` | A store as 0.10.0 left it: runs of every kind (completed, suspended, failed, canceled, one left running, sub-agents, staff, approved), a person erased on 0.10.0, an organization. |
| `fixtures/0.10.0/notes-*.json` | What each call answered on 0.10.0 while writing them, and the side effects in order. |
| `generate/0.10.0.mjs` | Writes the 0.10.0 fixtures, with the 0.10.0 code. |
| `generate/runs.mjs` | The run history and the questions asked of it: the generator writes it with 0.10.0, the tests write it again with the current code and compare every answer. |
| `test/from-0.10.0/` | 0.10.0 → this version (the `run-status` upgrade): opening and listing change nothing; after `gnl upgrade`, and after `--only run-status,schema` alone, every answer equals a store this version wrote with the same history; what a user does next repeats no side effect. |
| `fixtures/0.16.0/queue*.db`, `postgres-queue*.sql`, `mysql-queue*.sql`, `mongo-queue*.ejson` | A queue as 0.16.0 left it, on each backend: every job in the one `qjob` log, the first few run by a 0.16.0 worker (one dead-lettered); `queue-many` also has 0.16.0's `qcursor`. MongoDB's is canonical Extended JSON (per collection a line with its index specs, then its documents sorted by `_id`), not a `mongodump` archive, which is not byte-for-byte reproducible. |
| `fixtures/0.16.0/notes-*.json` | What 0.16.0's writer printed: ids, names, what ran, what finished, the dead letter, `qcursor`. |
| `fixtures/0.16.0/runs.db`, `postgres-runs.sql` | A store as 0.16.0 left it outside the queue: a completed run (with a thread's messages), two runs stopped inside a tool (one whose tool declares `recover()`, one whose does not), a run waiting for an approval. The process is left as a crash leaves it: not closed, claims held. |
| `fixtures/0.16.0/notes-runs-*.json` | What each call answered on 0.16.0 while writing them, and the tool bodies that ran, in order. |
| `generate/0.16.0-runs.mjs`, `generate/crash-runs.mjs` | Write those with the published 0.16.0 and the fixed clock; `crash-runs.mjs` holds the agents and tools, which the tests build again with the current code. |
| `test/from-0.16.0/` | R1 to R8: opening changes no record; the completed run reads and runs nothing again; `pendingWork` names the calls in doubt; the crash ladder (`recover()`, then a person) runs no tool blindly; the approval waits and runs once; no record is lost; a process that merely starts takes the dead one's runs over by itself. |
| `generate/load-0.16.0.mjs` | Installs the published 0.16.0 (`@gnldev/durable`, `@gnldev/queue`, `pg`) outside the workspace: `GNL_016_ROOT` for the queue's deploy window, which runs 0.16.0's worker and producer beside this version's. |
| `generate/0.16.0.mjs` | Writes the 0.16.0 fixtures by running the queue's own 0.16.0 writer (`packages/queue/test/fixtures/k5-q016-writer.mjs`) with the fixed clock. Read by `packages/queue/test/k5-queue-upgrade.test.ts` (the `queue/lanes` and `queue/lanes-cleanup` steps), which runs in the root `pnpm test`. |
| `fixtures/0.18.0/r3-*.db`, `postgres-r3-*.sql`, `mysql-r3-world.sql`, `mongo-r3-world.ejson` | Stores as 0.18.0 left them, for the `run-tombstones` step (0.18's plain-id tombstones `<id>:swept`): `r3-world` (all four backends) — swept ids with family words inside, neighbour ids, the engine's `wf:` / `net:` children, organizations named like record families, neighbours born after the sweep; on SQLite and Postgres also `r3-half` (0.18's own sweep SIGKILLed at the write after which a run is half-swept), `r3-sched` (a trigger next to neighbour schedules), `r3-cost` (the rows the cost test replicates). |
| `fixtures/0.18.0/notes-r3-*.json` | What 0.18.0 answered for every id with its own gate (`tombstonePolicy: 'reject'`), the fires its scheduler ran, the kill point. Tests read these. |
| `generate/0.18.0-r3.mjs`, `generate/run-0.18.0-r3.mjs`, `generate/k7a-r3.mjs`, `generate/k7a-r3-stores.mjs` | Write those with the published 0.18.0 (each action a child process with the fixed clock); `k7a-r3.mjs` holds the world, the agent and the scheduler scripts both sides run; `k7a-r3-stores.mjs` loads a fixture into a fresh store. |
| `fixtures/0.18.0/r4-shapes.db`, `postgres-r4-shapes.sql`, `notes-r4-*.json`, `generate/0.18.0-r4.mjs` | K-7a R4: a store as 0.18.0 left it with every shape a key ending in `:swept` can hold (`{ at }`, `{ at, workKeyHash, workScope }`, and a per-run metrics row with NO `at`); the notes hold each value. The second `run-tombstones` upgrade must convert nothing and change nothing. |
| `test/from-0.18.0/` | K-7a R3 (and R4: the mark is written last — SIGKILL at every write, then the store refuses and a plain upgrade finishes; the second upgrade of every 0.18 tombstone shape changes nothing): after `gnl upgrade` every id answers as 0.18 did (RunSweptError where 0.18 had a tombstone); the step deletes nothing, also when SIGKILLed at any write; its cost is one pass and one write per tombstone; a trigger next to neighbour schedules fires what 0.18 fires, never twice. |
| `test/mixed-0.18.0/`, `generate/load-0.18.0.mjs` | A 0.18.0 process (`run-0.18.0-r3.mjs`, from `GNL_018_ROOT`) on a store the current code upgraded still refuses what it refused before. `load-0.18.0.mjs` installs the published `@gnldev/durable` and `@gnldev/scheduler` 0.18.0 outside the workspace (the workspace's own version is 0.18.0: an alias would link the current source). |

## Run

```sh
pnpm -r build
pnpm test:legacy                      # SQLite fixtures; the real-backend and mixed files skip themselves

# + Postgres (the variable the other real-backend tests use; the URL must allow CREATE DATABASE)
GNL_INTEGRATION=1 GNL_PG_URL=postgres://postgres:postgres@localhost:5432/postgres pnpm test:legacy

# + the rolling-deploy tests, which need the 0.9.0 code
node packages/upgrade-tests/generate/load-0.9.0.mjs /tmp/gnl-090    # npm install of the published 0.9.0, ~8 s
GNL_090_ROOT=/tmp/gnl-090 pnpm test:legacy

# + the queue's deploy window: 0.16.0's worker and producer beside this version's (the test lives in the queue package)
node packages/upgrade-tests/generate/load-0.16.0.mjs /tmp/gnl-016   # ~6 s
GNL_016_ROOT=/tmp/gnl-016 GNL_INTEGRATION=1 GNL_PG_URL=… pnpm exec vitest run packages/queue/test/k5-queue-upgrade.test.ts packages/queue/test/upgrade-due-notes.test.ts   # ~1 min

# + the 0.18.0 store opened again by a 0.18.0 process (test/mixed-0.18.0); MySQL / MongoDB fixtures with GNL_MYSQL_URL / GNL_MONGO_URL
node packages/upgrade-tests/generate/load-0.18.0.mjs /tmp/gnl-018   # ~12 s
GNL_018_ROOT=/tmp/gnl-018 pnpm test:legacy
```

The 0.9.0 code comes from outside the workspace on purpose. The repository sets
`link-workspace-packages=true`, and while the workspace version is 0.9.0, pnpm links even an alias
such as `"gnl-090-durable": "npm:@gnldev/durable@0.9.0"` to the current source (measured: the
lockfile records `version: link:../durable`). A test written that way would compare the current code
with itself.

## Regenerate

Only when a scenario is added or changed: a fixture records what a released version wrote, and that
does not change.

```sh
cd packages/upgrade-tests
node generate/0.9.0.mjs                                  # installs @gnldev/*@0.9.0 from npm into a temp dir
GNL_090_ROOT=/path/to/0.9.0 node generate/0.9.0.mjs      # or a built checkout of the 0.9.0 tag
node generate/0.9.0.mjs --check                          # regenerate into a temp dir and compare: exit 1 on any difference

GNL_PG_URL=postgres://postgres:pw@localhost:5432/postgres GNL_PG_DUMP='docker exec -i <container> pg_dump' \
  node generate/0.9.0.mjs --backend postgres
```

For 0.10.0 (`GNL_0100_ROOT`: a built checkout of the 0.10.0 tag, or an install of the published packages;
without it the generator installs them from npm):

```sh
node generate/0.10.0.mjs                                 # fixtures/0.10.0/runs.db
node generate/0.10.0.mjs --check
GNL_PG_URL=… GNL_PG_DUMP='docker exec -i <container> pg_dump' node generate/0.10.0.mjs --backend postgres [--db <name>]
```

For 0.16.0 (`GNL_016_ROOT`: an install of the published packages; without it the generator installs them from npm):

```sh
node generate/0.16.0.mjs                                 # fixtures/0.16.0/queue.db, queue-many.db
node generate/0.16.0.mjs --check
GNL_PG_URL=… GNL_PG_DUMP='docker exec -i <container> pg_dump' node generate/0.16.0.mjs --backend postgres [--check]
GNL_MYSQL_URL=mysql://root:pw@localhost:3306/mysql GNL_MYSQL_DUMP='docker exec -i <container> mysqldump' node generate/0.16.0.mjs --backend mysql [--check]
GNL_MONGO_URL='mongodb://root:pw@localhost:27017/admin?authSource=admin' node generate/0.16.0.mjs --backend mongo [--check]
```

Every 0.16.0 fixture is reproducible (measured with `--check`). For MongoDB, `generate/deterministic-bson.mjs`
also fixes the driver's ObjectIds and keeps the driver's own clock reads (pool events, handshakes on its
timers) from moving the fixed clock: without it two runs differed by a few milliseconds from one write on.
`k5-queue-upgrade.test.ts` loads the MySQL and MongoDB fixtures when `GNL_MYSQL_URL` / `GNL_MONGO_URL` is set.

For the 0.16.0 runs (`GNL_016_ROOT` must also hold `ai` and `zod`; without it the generator installs them):

```sh
node generate/0.16.0-runs.mjs                            # fixtures/0.16.0/runs.db
node generate/0.16.0-runs.mjs --check
GNL_PG_URL=… GNL_PG_DUMP='docker exec -i <container> pg_dump' node generate/0.16.0-runs.mjs --backend postgres
```

The Sqlite file is reproducible (measured: five regenerations, one hash). The Postgres dump is not, for the
reason below: the journal's claim and outcome times come from the database's own clock. MySQL and MongoDB
fixtures for the runs do not exist.

The 0.10.0 Postgres dump is not byte-for-byte reproducible: 0.10.0's metrics counters read the database's
own clock (`now()`), and the dump's row order is the heap's. The Sqlite file is.

The clock, `Math.random` and `randomUUID` are fixed, and reset before each fixture
(`generate/deterministic.mjs`), so a regeneration writes the same bytes: the SQLite files and the
Postgres dump compare equal under `--check`, from a 0.9.0 checkout and from the npm packages alike.

For 0.18.0 (K-7a R3; `GNL_018_ROOT`: an install from `load-0.18.0.mjs`, without it the generator installs the published packages):

```sh
node generate/0.18.0-r3.mjs                                   # fixtures/0.18.0/r3-*.db, notes-r3-sqlite.json
GNL_PG_URL=… GNL_PG_DUMP='docker exec -i <container> pg_dump' node generate/0.18.0-r3.mjs --backend postgres
GNL_MYSQL_URL=… GNL_MYSQL_DUMP='docker exec -i <container> mysqldump' node generate/0.18.0-r3.mjs --backend mysql
GNL_MONGO_URL='mongodb://…/?authSource=admin&directConnection=true' node generate/0.18.0-r3.mjs --backend mongo
node generate/0.18.0-r4.mjs                                   # fixtures/0.18.0/r4-shapes.db (+ --backend postgres), notes-r4-*.json
```

There is no `--check`: 0.18.0's own sweep is not deterministic with neighbour ids on Postgres (measured: two writes of the same world
differed in which neighbours kept a tombstone), so the committed fixture and its notes are the record of one run, and the tests
compare against the notes, never against a second run. The Postgres dump keeps `SET check_function_bodies = false` (a 0.18 SQL
function names a table created later in the dump).


## A failing test here

Read its name: each one states a promise of the upgrade. A failure means the current code breaks it
for data 0.9.0 wrote. Fix the code, not the fixture. A test that pins what 0.9.0 itself does (in
`test/mixed-0.9.0/`) is not a promise of this release; its comment says so.
