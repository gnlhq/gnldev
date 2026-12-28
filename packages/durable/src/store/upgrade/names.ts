// THE UPGRADE FROM 0.18 (plan A15): the names it uses. The legacy prefix of the renamed 0.18 tables (R0: "the
// renamed form's names are chosen at code time"), the nine clashing tables, and the upgrade's own step names,
// FIXED HERE (design §9f item 7: `schema_migrations.step` is text and the design does not name the steps).

/**
 * The prefix a renamed 0.18 table, index and constraint carries: `gnl_runs` becomes `gnl_legacy018_runs`,
 * `gnl_runs_pkey` becomes `gnl_legacy018_runs_pkey`. No table of the new schema starts with `legacy018_`, so the
 * first `CREATE` of the new schema meets no old name (R0, PL130a).
 */
export const LEGACY_PREFIX = 'gnl_legacy018_';

/**
 * THE CLASHING TABLES (R0, the plan's F12, PL14, PL78d): the 0.18 key-value tables whose names the new tables
 * take, on every engine (MongoDB: the collections of the same names, `mongo-storage.ts:279-280`).
 */
export const CLASHING_TABLES = [
  'gnl_runs', 'gnl_threads', 'gnl_messages', 'gnl_message_batches', 'gnl_observations', 'gnl_vectors', 'gnl_working_memory', 'gnl_cache', 'gnl_counters',
] as const;
/**
 * Those of the `core` package: a store that records its format holds them (the record goes in after them), so no 0.18
 * process ever makes one there.
 */
export const CORE_CLASHING_TABLES: readonly string[] = ['gnl_runs', 'gnl_threads', 'gnl_counters'];
export type ClashingTable = (typeof CLASHING_TABLES)[number];

/** The longest identifier Postgres keeps whole (it cuts a longer one silently, which could make two names one). */
const PG_IDENTIFIER_LIMIT = 63;

/** The legacy form of an old name: its `gnl_` replaced by the legacy prefix, or the prefix put before it. */
export function legacyName(name: string): string {
  const out = name.startsWith('gnl_') ? LEGACY_PREFIX + name.slice(4) : LEGACY_PREFIX + name;
  if (out.length > PG_IDENTIFIER_LIMIT) throw new Error(`@gnldev/durable: the legacy name of ${name} (${out}) is longer than ${PG_IDENTIFIER_LIMIT} characters`);
  return out;
}

/**
 * The prefix of a table SET ASIDE: rows a 0.18 process wrote after the upgrade, in a table of its own under a clashing
 * name (stray.ts). Not the legacy prefix, whose tables an upgrade moves and then drops: these are kept.
 */
export const KEPT_PREFIX = 'gnl_kept018_';

/** A name that already carries the legacy prefix. */
export const isLegacyName = (name: string): boolean => name.startsWith(LEGACY_PREFIX);

/**
 * THE UPGRADE'S STEP NAMES (plan A15, PL79l, PL79m), in the order they run. Each is one row of
 * `schema_migrations` when it ends. B18 publishes them as `UPGRADE_STEPS`.
 *  - `legacy-rename`: the nine 0.18 tables, their indexes and constraints moved out of the way (R0). Reported again, not
 *    recorded again, when it sets aside a table a 0.18 process wrote after the upgrade, or drops an index one left (stray.ts).
 *  - `format-2`: a store in format 1 (0.19's) brought to format 2: twelve tables' value lists, and the runs' status with
 *    what was counted by it (format-2.ts, format-2-runs.ts). On the raw connection (the store refuses format 1 at open), after the rename and before the build;
 *    a store with no 0.18 table runs it alone. On a store that does not record format 1 (a 0.18 store, built in format 2
 *    by this upgrade) it records that the build made format 2.
 *  - `legacy-debt-notes`: today's `__upgrade_due__:<step>` notes as `blocked` steps (D:5608).
 *  - `legacy-counters`: the developer's counters and the `suggstats` counters into `counters` (PL77a, PL78b, PL78c).
 *  - `legacy-tombstones`: today's run tombstones into `run_tombstones`, as stored (before the runs: their insert reads them).
 *  - `legacy-runs`: a run's own records into `runs`, `run_details`, `steps`, `tool_calls` and its late reports (U-1,
 *    U-2, U-3, the limits, the run's own tool records of U-8, compensation).
 *  - `legacy-windows`: the windows' records (THE ROW of each `xreq:`/`xthr:`/`xrun:` record, its owner, its late
 *    reports) and the legacy args records adopted into their request window (U-8).
 *  - `legacy-sides`: the side and mark rows beside the calls and windows (`dup`, `xid`, `sem`, `declined`,
 *    `dup_nudge`, `taint_nudge`) into `call_claims`, and the thread's semantic pairs into `semantic_pairs`.
 *  - `legacy-executions`: the executor's records (`__exec__:`) onto their runs (the exec and park columns), with
 *    A PARK ROW for a run parked on a window key.
 *  - `legacy-questions`: the questions of the suspended calls into `questions`, their answers (`<run>:approval:<C>`)
 *    on them, and a "no" with no question into `call_denials`.
 *  - `legacy-request-totals`: each request's spend into `request_totals` (seats 0, G6).
 *  - `legacy-threads`: the threads (U-5's root threads under an `org:` id as `legacy-<id>`), their owner, seen mark and
 *    taint, their batches and messages (renumbered, THE OWNER RULE), observations (U-7, MC5) and observation vectors (P15).
 *  - `legacy-vectors`: the other vectors into `vectors` (an organization's namespace as `org_id`, PL95e).
 *  - `legacy-working-memory`: working memory into `working_memory`, 0.6's keys moved or kept (U-4).
 *  - `legacy-cache`: the cache entries into `cache`.
 *  - `legacy-jobs`: the queue's jobs (the lanes' logs, their markers, the ready set's order) into `jobs` and
 *    `job_lanes`, a live job's run held (the queue's records; B18 hands the step to `queueUpgrade`).
 *  - `legacy-triggers`: the scheduler's triggers (definition, state, failure and deferral records) into `triggers`,
 *    their fires into `trigger_fires`, a fire in flight's run held (B18 hands the step to `schedulerUpgrade`).
 *  - `legacy-events`: the events' logs into `events` (numbered), their consumers and per-event markers into
 *    `event_consumers` and `event_deliveries` (dead letters among them), `event_topics` (the events' records).
 *  - `legacy-metrics`: today's metrics counters into `daily_stats` and `daily_scores`, each moved run's metrics marks
 *    (`counted_outcome`, `counted_day`, `counted_agent`, `scores_counted_at`), and `org_usage` per scope (U-6).
 *  - `legacy-organizations`: the registration records and purge marks into `organizations` (IN8, `adopted_root`).
 *  - `legacy-budget`: the budget documents into `org_settings`, the default into the fact `budget_default` (U-7).
 *  - `legacy-pricing`, `legacy-policy`, `legacy-agents`: each scope's (root and organizations) `__pricing__` and
 *    `__policy__` documents and `__agent_registry__:<name>` records into the `ext_records` rows the runtime reads
 *    (`registry:pricing`, `registry:policy`, `registry:agent`); an unreadable document is listed, not carried (I:67-69).
 *  - `legacy-mcp-pins`: each scope's `__mcp_pin__:<server>:<tool>` pins into `mcp_pins`, the 0.18 16-hex hash kept
 *    with `hash_len = 16` (widened by the firewall when the description is unchanged; P9-11); a key that cannot be
 *    split with certainty is carried fail-closed under `unparsed_key` (P9-18) (I:109).
 *  - `legacy-idem-ledger`: each scope's `idem:conflict:<run>:…` refusal records into `ext_records` `idem:conflict` (I:50).
 *  - `legacy-suggestions`: each scope's suggestions (`sugg:<id>` with its decision claim) into `suggestions` and
 *    `suggestion_evidence`, the lessons (`lesson:res:`, `lesson:org:`) into `person_records` and `ext_records` namespace
 *    `lesson`, each run's lessons freeze (`<run>:cfg:lessons`) into `run_details.lessons` and its learning memo
 *    (`<run>:sugg:gen`) onto its run row (I:23, I:37, I:92-I:95); a record the store cannot hold is dropped (suggestions.ts).
 *    The same step carries the packages' kept records (the lab's scenarios, a person's into `person_records`; the evals'
 *    datasets and experiments; the optimizer's replays; the Studio lab's experiments, labelled with their run; Studio's
 *    managed workflows, agent versions and alert markers) into the
 *    store's records (package-records.ts).
 *  - `legacy-staff`: the journal store's staff directory (users, tokens, roles and permissions in order, seats,
 *    the licence's seat count) and its audit trail into the staff tables (§7c Upgrade, P8-8).
 *  - `legacy-journal-delete`: the 0.18 journal rows the steps above moved (each recorded in the bookkeeping table
 *    `gnl_upgrade_moved_keys` in the transaction that placed it) deleted, page by page, then the bookkeeping table
 *    dropped (moved-keys.ts); it runs only once every step before it is done. A key no step moved stays.
 *  - `legacy-drop`: the renamed tables dropped, last, once every row of them was placed.
 */
export const STORE_UPGRADE_STEPS = [
  'legacy-rename', 'format-2', 'legacy-debt-notes', 'legacy-counters', 'legacy-tombstones', 'legacy-runs', 'legacy-windows', 'legacy-sides', 'legacy-executions', 'legacy-questions',
  'legacy-request-totals', 'legacy-threads', 'legacy-vectors', 'legacy-working-memory', 'legacy-cache',
  'legacy-jobs', 'legacy-triggers', 'legacy-events', 'legacy-metrics', 'legacy-organizations', 'legacy-budget', 'legacy-pricing', 'legacy-policy', 'legacy-agents', 'legacy-mcp-pins', 'legacy-idem-ledger', 'legacy-suggestions', 'legacy-staff', 'legacy-journal-delete', 'legacy-drop',
] as const;
export type StoreUpgradeStep = (typeof STORE_UPGRADE_STEPS)[number];

/** The 0.18 step names the new module does not have (`upgrade({ only })` refuses them, `upgrade.ts:168-175`). */
export const OLD_STEP_LIST = ['run-status', 'schema', 'thread-records', 'run-tombstones', 'relations', 'verify-relations'] as const;
