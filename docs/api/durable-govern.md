# @gnldev/durable: governance, approvals, retention, erasure, review

Reference for the exports of `@gnldev/durable` that decide what may run, who may say yes, what gets deleted,
and how you look back at a run. The package README has the guides; this page lists every export by task.

Three kinds of entry:

- **A**: an app developer calls it. Purpose, when / when not, signature, example.
- **B**: only an author of a store adapter, door (HTTP, chat, MCP) or package needs it. One table row.
- **C**: plumbing exported for GNL's own packages. Listed once at the end. Do not build on these.

## Which one do I call?

| You want to | Call | Not this |
|---|---|---|
| Ask "are you sure?" before a tool runs (consent) | tool `confirm` or guard `{ action: 'confirm' }` | `approve` (only staff may say yes) |
| Ask "may this happen?" (permission) | tool `approve` or guard `{ action: 'approve' }` | `confirm` (the requester could grant it to themselves) |
| Refuse a tool call outright | guard `{ action: 'deny', reason }` | throwing from the tool |
| Change tool rules without a deploy | `policyGuard(journal)` | a hand-written guard that reads a file |
| Require a second person on approvals | `createGnl({ approvers: fourEyes() })` | checking in your HTTP route |
| Delete runs by age | `sweepRuns` (preview with `previewSweepRuns`) | `purgeRun` in a loop |
| Delete one run you name | `purgeRun` | `sweepRuns` (it takes by age only) |
| Delete a whole conversation | `purgeThread` | `purgeRun` per run |
| Delete idle conversations by age | `sweepThreads` | `sweepRuns` (it leaves threads) |
| Erase a person (legal request) | `eraseSubject` (wait on `subjectRuns` first) | `purgeResource` (journal share only) |
| Remove a tenant | `purgeOrganization` | `eraseSubject` per member |
| Continue a long-lived run in a new period | `rolloverRun` | `forkRun` |
| Re-run from step N of a recorded run, keeping steps before N | `forkRun` | `replayRun` |
| Run a recorded run's input again, from scratch, with another model | `replayRun` | `forkRun` |
| Compare two runs | `diffRuns` / `regressionReport` | reading journals by hand |
| Answer "did the effect happen?" on a call or step | `gnl pending`; in code `resolveStepInDoubt`, `recoverEndedRunCall` | sending an approval (it never answers this) |

## Guards and questions (A)

A guard runs before every tool call, after the exactly-once check. It gates the side effect; the model still sees every tool.

```ts
import { tool } from 'ai';
import { z } from 'zod';
import { gnlTool, type Guard } from '@gnldev/durable';

const guard: Guard = ({ toolName, args }) =>
  toolName === 'refund' && (args as { amount: number }).amount > 1000
    ? { action: 'approve', reason: 'over the limit' }
    : { action: 'allow' };

const refund = gnlTool(tool({ description: 'refund an order', inputSchema: z.object({ amount: z.number() }), execute: async () => ({ ok: true }) }), {
  sideEffect: true,
  confirm: (a: { amount: number }) => a.amount > 100 && `refund ${a.amount}?`,
});
```

| Export | What it is |
|---|---|
| `Guard` | `(call: GuardCall) => GuardDecision \| Promise<GuardDecision>`. |
| `GuardCall` | `{ toolName, args: unknown, toolCallId, runId, tainted? }`. `tainted` is the run's taint mark, `undefined` on a clean run. |
| `GuardDecision` | `allow`, `deny` (+`reason`), `confirm` (+`reason`), `approve` (+`reason`), `require-approval` (the older name of `approve`). |
| `Interrupt` | One open question, as `result.interrupts` returns it: `toolCallId`, `toolName`, `args`, `reason?`, `needs?` (`'confirm' \| 'approve'`), `semPair?`, `twin?`, `delegatedTo?`, `outcome?`. |
| `SuspendSentinel` | What a suspended call returns in place of its result (`{ __gnl_suspend: Interrupt }`). B: door authors. |
| `isOutcomeQuestion(interrupt)` | True for "did this call's effect happen?". It has `outcome.key` and no `needs`; no approval answers it. Use it to keep such a question out of an approve button. |

What a decision does:

- `deny`: the tool does not run. The model gets `{ __denied: true, reason }` as the tool result (`reason` default `'Denied by policy.'`).
- `confirm` / `approve`: the call stops and the run suspends; `result.interrupts` holds the question. A `confirm` is answered by the requester or by staff. An `approve` only by staff (or whoever `approvers` names). Anybody's **no** goes through.
- Order when several apply: the agent's guard first (a `deny` ends it), then the tool's `confirm`, then its `approve`.

When not to use: a guard is not a permission system for who may call your API. It gates tool calls inside a run.

### `taintGuardian(opts)` (A)

Put it in front of sensitive tools. It sends only the intersection "run is tainted AND tool is sensitive" to your decision; everything else goes to `otherwise`.

```ts
import { taintGuardian } from '@gnldev/durable';

const guard = taintGuardian({
  sensitiveTools: ['sendEmail', 'refund'],      // a list, or (name) => boolean
  // onTainted default: { action: 'approve' }
  // otherwise default: allow
});
```

A run is tainted once an `untrusted: true` tool returned content, or a processor flagged it (see Taint below). `onTainted` may be an async function over `call.args` and `call.tainted`. Unknown option names throw.

### `policyGuard(journal, opts?)` and the policy document (A)

`policyGuard` reads a rule document from the store on every tool call, so a rule edited in Studio takes effect on the next call.

```ts
import { policyGuard, type Journal } from '@gnldev/durable';

declare const journal: Journal;
const guard = policyGuard(journal, { fallback: 'allow' }); // fallback: action when no rule matches; default 'allow'
```

| Export | What it is |
|---|---|
| `PolicyRule` | `{ tool, action, reason? }`. `tool` is an exact name or `'*'`. `action` is `allow`, `deny`, `confirm`, `approve` or `require-approval`. |
| `PolicyDoc` | `{ version, rules, updatedAt? }`. Every write raises `version`. |
| `evaluatePolicy(doc, toolName, fallback?)` | Pure rule evaluation: the exact tool rule first, then `'*'`, then `fallback`. Use it to test rules without a store. |
| `POLICY_KEY` | The record key (`'__policy__'`) of the policy document. B. |

`policyGuard` options: `key` (another document, default `POLICY_KEY`), `fallback`. In an organization's view (`withOrg`) it reads that organization's document.

### Who may answer (A)

| Export | What it is |
|---|---|
| `fourEyes()` | A ready `approvers` rule: staff only, and not the person who started the work. |
| `Approvers` | `(ctx: ApproverContext) => boolean \| Promise<boolean>`. Set on `createGnl({ approvers })`. Your rule **replaces** the default (staff only) and applies to `approve` questions only. |
| `ApproverContext` | `{ answeredBy?, answeredAs, startedBy?, runId, toolCallId, toolName?, args? }`. |
| `AnsweredAs` | `'staff'` or `'requester'`. What a yes can be. |
| `Answerer` | `{ answeredBy?, answeredAs }`: who answered, as a door knows it. B: door authors build it with `@gnldev/auth` `answererOf(principal)`. |
| `QuestionNeeds` | `'confirm' \| 'approve'`. |
| `answererOfCaller(caller)` | B. The answerer a direct engine call stands for: `user` is the requester, `staff` is staff, nobody named is staff (and warned about once). |

```ts
import { createGnl, fourEyes } from '@gnldev/durable';

declare const agents: Parameters<typeof createGnl>[0]['agents'];
createGnl({ approvers: fourEyes(), agents });
createGnl({ approvers: ({ answeredBy }) => answeredBy === 'operator:head-of-finance', agents });
```

The requester's yes on an `approve` question is refused with `ApprovalNotPermittedError` (code `approval_not_permitted`, HTTP 403); nothing is journaled and the question stays open. When your own server calls the engine, pass `caller: STAFF` for a staff answer; naming only `resourceId` makes the call the requester. A call that names nobody counts as staff and logs a warning once. Do not forward a browser's `approvals` blindly: your server is authorised, so it would turn the browser's yes into a staff yes.

### Incidents (A)

Guard decisions that deserve an operator's eye (duplicate guard, loop detection, `maxToolCalls`, taint, semantic gate) are also stored as small records.

| Export | What it is |
|---|---|
| `readIncidents(journal, runId)` | All incidents of a run, oldest first. |
| `RunIncident` | `{ at, source, action, toolName, toolCallId, message, detail? }`. `source`: `duplicate-guard`, `loop-detection`, `max-tool-calls`, `taint-guard`, `semantic-guard`, `semantic-judge`. `action`: `warn` (ran anyway), `reflect`, `block`, `suspend`, `skip`. |
| `recordIncident(journal, runId, incident)` | B. Writes one. Idempotent per (call, source, action). Never throws; a lost write only loses the annotation, not the enforcement. |

### Repeat-work policy matrix (B)

`limits.sideEffectDuplicates` and the profiles (`preset: 'critical' \| 'assistant' \| 'headless'`) use this table. You normally set `effectClass` on a tool and let the profile pick. See the README's profile section.

| Export | What it is |
|---|---|
| `EffectClass` | `'transactional' \| 'notification' \| 'idempotent-write' \| 'delete' \| 'external-api'`. The tool's declaration of what a repeat costs. |
| `DupAction` | `'off' \| 'warn' \| 'reflect' \| 'block' \| 'suspend' \| 'skip'`. |
| `DupSpec` | `{ action, scope?: 'run' \| 'thread', ttlMs? }`. |
| `PRESET_MATRIX` | Profile x effect class to `DupSpec`. Read-only data. |
| `PRESET_DEFAULT` | Profile to the cell a tool with no `effectClass` gets. |

## Human-in-the-loop: outcomes in doubt (A)

An approval answers "may this call run?", never "did it already run?". A call whose process died inside its body, or whose body threw, has an unknown outcome. The run then waits (`waiting-outcome`) and a person answers in `gnl pending`.

| Export | What it is |
|---|---|
| `pendingWork(journal)` | Reads, writes nothing: what the store still has in hand. Returns `{ inDoubt, stepsInDoubt, erasedClaims, running, awaitingApproval, blocking }`. `blocking` is true when a shutdown or upgrade should wait. Through an organization's view: that organization only. |
| `stepsInDoubt(journal, { runId? })` | Workflow `sideEffect` steps that threw or were cut off with no output and no verdict. |
| `resolveStepInDoubt(journal, step, verdict)` | A person's answer on such a step: `{ kind: 'landed', output }` or `{ kind: 'never-fired' }`. Returns a boolean. `@gnldev/workflow` has `resolveWorkflowStep` for the same. |
| `outcomeQuestionsOf(journal, runId)` | The outcome questions a run waits on, as `Interrupt`s. |
| `effectsRanIn(view, runId)` | True when any tool call of the run has `succeeded`. Used to word a provider-failure answer ("something ran"). A completed read counts too. |
| `stepBlocks(step)` | Whether an in-doubt step holds back a shutdown or upgrade. |
| `DID_NOT_RUN_CONFIRMATION` | The exact text a person must be shown before answering "it did not run", wherever you build such a screen. |
| `recoverEndedRunCall(journal, call, how)` | `gnl calls recover`: answer a call of a run that already **ended**. `how.toolOf` gives the tool whose `recover()` is asked; `how.operator` gives `{ ran, by, note? }` for a tool without one. Returns a string: `ran`, `not-run`, `unknown` (nothing written), or a refusal such as `not-ended`, `windowed`, `not-open`, `still-running`. |
| `recoverErasedClaim(journal, { scope?, key }, { ran })` | `gnl calls recover --claim`: the same for a side row (`dup`, `xid`, `sem`) of a call whose run was deleted while the call was in flight, so no call row is left. `key` is an `ErasedClaimKey` (kind, scope, tool, digest). `ran: true` settles it as succeeded (output erased); `ran: false` removes it, refused with `still-running` while the holder is alive. The tool's `recover()` is not asked: the input went with the run. Returns `ErasedClaimRecovery`. |
| `recoverInDoubt` | See Internal. |

Types: `PendingWork`, `InDoubtCall`, `InDoubtStep`, `RunningWork`, `AwaitingApproval`, `ErasedClaimInDoubt`, `EndedCallRecovery`, `ErasedClaimRecovery`.

`declareInDoubtDone` and `declareInDoubtNotDone` (the "It happened" / "It did not happen" actions of `gnl pending`) are tagged `@internal`, and only the CLI calls them. The public way to answer is `gnl pending` (terminal; without one, `--not-done <call or step key> --yes`, and `--happened <step key> --output '<json>'` for a workflow step) and, for a run that already ended, `gnl calls recover`.

## Semantic duplicate-candidate gate (A, B)

Opt-in finder of "same work, other words". Read the README section first: it never decides by itself, it only turns a candidate into a `confirm` question. You turn it on twice: `limits.sideEffectDuplicates.semantic` (run level) and `semanticIdentity` on the tool (tool level).

| Export | What it is |
|---|---|
| `SemanticDupConfig` | Run level: `embed(texts) => Promise<number[][]>`, `embedModelId` (required stamp), `minSimilarity` (default 0.6), `topK` (default 3), `rules` (`true` or `SemanticRulesConfig`), `judge`. |
| `SemanticIdentity` | Tool level: `keys` (required, non-empty), `describe?(args)` (the only string that reaches the embedder and the judge), `amountFields?`, `discriminatorFields?`. |
| `SemanticRulesConfig` | Tunes the rule ladder: `sizeLadders` (default `xs`..`xxxl`), `gazetteers` (default none), `shortCodeMaxLen` (default 4), `disable`. |
| `SemanticJudgeConfig` | `complete({ system, user }) => Promise<string>` (transport only), `judgeModelId`, `qualification` (a `JudgeCert`, required), `maxCallsPerRun` (default 10), `timeoutMs` (default 8000). |
| `JudgeCert` | The qualification certificate the bench `@gnldev/semantic-qualify` writes. Paste it as data. Refused at config time when recall < 0.70, false alarms > 0.05, a count is under 5, model or prompt version differs, or `passedAt` is older than 180 days. |
| `validateJudgeConfig` | Runs those checks. B. |
| `JudgeVerdict`, `JudgeOutcome`, `JudgeCause` | `same`/`different`/`unsure`; a verdict or a skip with a cause (`budget`, `canonical-too-long`, `timeout`, `error`, `parse-fail`). |

B and constants, for authors of the qualification bench or a tool that reads the records: `JUDGE_MIN_RECALL` (0.7), `JUDGE_MAX_FP` (0.05), `JUDGE_MIN_PAIRS` (5), `JUDGE_CERT_MAX_AGE_MS` (180 days), `JUDGE_CANONICAL_MAX` (512 characters: a longer canonical sentence is not judged), `JUDGE_PROMPT_VERSION`, `SEM_TEMPLATE_VERSION`, `SEM_RULESET_VERSION`, `parseJudgeVerdict(raw)` (whole-string equality only: `'DIFFERENT.'` or a JSON envelope is a parse failure and means today's behaviour), `renderJudgePrompt(toolName, x, y)` (sorts the two sentences so arrival order tells the judge nothing), `GrayCandidate`, `SemDupRecord`, `semKey`.

Rule ladder internals (B): `DEFAULT_RULES`, `RULE_CLASS`, `RuleClass` (`normalizer` may conclude "match", `separator` may conclude "separate"), `RuleId` (`punct-space`, `digit-value`, `digit-concat` are normalizers; `size-ladder`, `shortcode-edit1`, `gazetteer` are separators), `RuleDir` (`match`, `separate`, `gray`), `RuleTrace` (`{ rule, cls, field, dir }`: one rule's effect on one field, the "why" in the incident), `LadderOutcome`, and the text helpers `charNorm(v)` (diacritic folding, punctuation and separator collapse), `squash(v)` (`charNorm` without whitespace: `Air Fryer` and `Airfryer` compare equal), `tokenize(v)` (splits on letter/digit boundaries: `tv42` and `tv 42` give the same tokens).

## Taint (A reads, C writes)

A run is tainted once untrusted content entered it. Taint is stored, first source wins, and survives a resume. Sub-agents inherit it. With `limits.taintScope: 'thread'` it also marks the thread.

| Export | What it is |
|---|---|
| `readRunTaint(journal, runId)` | The run's mark or `undefined` (clean). Type `RunTaint`: `{ at, toolCallId, toolName, source: 'tool' \| 'processor' \| 'inherited', reason? }`. |
| `readThreadTaint(journal, threadId)` | The thread's mark (written only under `taintScope: 'thread'`). |
| `readTaintProvenance(journal, threadId)` | The thread's content-provenance record, `TaintProvenance` `{ hashes, overflow? }`. `overflow` means visibility can no longer be proven absent, so the thread stays gated. |

`markRunTainted` is `@internal` (Internal list); the engine calls it when an `untrusted: true` tool returns.

## Suggestions (learned lessons behind an approval) (A)

After a completed run, a learning pass may propose a lesson. It is never applied until a person approves it. Approved lessons go into future system prompts.

```ts
import { createSuggestions, type Journal } from '@gnldev/durable';

declare const journal: Journal;
const suggestions = createSuggestions(journal, { generate: true, apply: true, model: 'provider/model' });
const inbox = await suggestions.list({ status: 'pending' });
if (inbox[0]) await suggestions.decide(inbox[0].id, { approve: true, by: 'operator:ayse' });
```

`SuggestionsConfig`: `generate` (may it propose; needs `model`), `apply` (may approved lessons be injected), `model`, `embed` + `embedModelId` (optional: merge similar lessons), `minSimilarity` (default 0.85), `maxInject` (default 5), `promotion: { strategy: 'on-approval', threshold?: { minUsers?, ratio? } }` (org-wide lessons; absent means no cross-user path exists).

`SuggestionsApi`: `prepareInjection(runId, resourceId?)` (the engine calls it; the lesson block is frozen per run), `generateFor(input)` (at most once per run), `list(filter?)` (records with computed `EvidenceQuality`), `decide(id, { approve, by? })` (first decision wins), `lessons(resourceId?)`.

Also: `validateSuggestionsConfig(cfg, journal)` (B, config check), `evidenceQualityOf(evidence)` and `EvidenceQuality` (effective vs raw evidence counts), `SuggestionRecord`, `SuggestionEvidence`, `LessonRecord`, `normalizeRule(text)` (B). Erasing a person erases their suggestions and lessons.

## Organizations (A, B)

An organization is a tenant: its rows carry its id and other tenants cannot see them.

| Export | What it is |
|---|---|
| `withOrg(rootJournal, orgId)` | A's main entry: the organization's view of a root journal. Throws if handed an already-scoped journal. |
| `withRootScope(journal)` | The root's own view: every organization's rows are hidden from its reads. |
| `registeredOrganizations(journal)` | Organizations registered in the store (not purged). |
| `isOrganizationRegistered(journal, orgId)` | One of those, as a boolean. |
| `orgScopeOf(journal)` | The organization a journal is scoped to, or `undefined`. |
| `assertOrgRegistered(journal, orgId, allowUnregistered?)` | B: refuses to adopt into a never-registered id (a typo would move rows where nothing reads them). |
| `isOrganizationKey(id)`, `parseOrganizationKey(id)` | B: is this id in the `org:<id>:<rest>` space; split it. |
| `isPlatformKey`, `ADOPTABLE_RESERVED_PREFIXES`, `ENGINE_META_KEYS` | B: rules `adoptIntoOrg` uses to decide which root rows move. |

## One user's view (A)

`withSubjectJournal(journal, userId, { root? })` and `withSubjectMemory(memory, userId, { journal, root? })` return readers narrowed to one end user. A run or thread whose recorded owner is not that user reads as nothing; one with no owner also reads as nothing. `root: true` hides every organization's rows. Counts and change feeds across owners are withheld. `withSubjectMemory` needs the raw journal because ownership is decided by the same question the engine's gate and the erasure ask. Types `SubjectViewOptions`, `SubjectMemoryOptions`. Staff never get this view.

## Retention (A)

All deletions here are permanent. A journal with no store port is refused with `StorePortMissingError`. Unknown option names throw.

| Call | What it does |
|---|---|
| `sweepRuns(journal, { olderThanMs, keepSuspended?, keepUnfinished?, suspendedTtlMs?, tombstoneTtlMs?, now? })` | Deletes ended runs at least `olderThanMs` old, with the runs they delegated, whole or not at all. `keepSuspended` (default `true`) and `keepUnfinished` (default `true`) keep runs that wait or have no recorded ending; a run a living process executes is never deleted. Every swept run leaves a tombstone, so a late retry gets `RunSweptError`; tombstones are kept forever unless you set `tombstoneTtlMs`. Returns `SweepResult` (`purged`, `keptSuspended`, `waitingRuns`, `keptUnfinished`, `unfinishedRuns`, `failedTrees`, `keptNoTs`, ...). |
| `previewSweepRuns(journal, opts)` | Exactly the runs the same `sweepRuns` call would delete. Writes nothing. Returns `SweepPreview` (`SweepPreviewRun`: `runId`, `status`, `lastActivity`). |
| `createRetentionSweeper(journal, { sweep, intervalMs?, logSweep?, onError? })` | Opt-in periodic `sweepRuns` (+ `sweepLog`). Nothing runs until `start()`. Default `intervalMs` one hour. `runOnce()` does one round and returns `RetentionSweepSummary`. It also expires cache entries and finishes batch purges a crash left half done. It does not sweep threads. |
| `sweepThreads(journal, { olderThanMs })` | Deletes idle threads (last activity at least that old) with their runs. Threads with a run in flight, held by a job or batch item, or waiting on a person are kept and named in `keptInFlight`. State under a thread id with no thread row is listed in `orphanThreadState`, not deleted. |
| `sweepLog(journal, ns, { olderThanMs, markerFor?, now? })` | Deletes entries of one durable-log namespace by their `at`. Entries whose age cannot be read are kept and counted in `keptNoTs`. The audit trail is `'__audit__'`. |
| `purgeRun(journal, runId, undefined, { allowUnfinished? })` | One run and every run under it. Refuses (`PurgeUnfinishedRunError`) while one has not ended, unless `allowUnfinished: true`. Refuses a run an owner holds (`RunHeldByOwnerError`). A run whose id merely starts with this one is left alone. |
| `unfinishedRuns(journal, runId)` | Read only: what `purgeRun` would refuse for. |
| `purgeThread(journal, threadId, { memory?, vectors?, allowInFlight? })` | A conversation with its runs and every row it owns. Refuses while a run on it is in flight (`ThreadRunsInFlightError`). Pass `memory` (a memory store) and `vectors` for halves kept outside the journal. |
| `purgeBatch(journal, batchId)` | One batch's plan, report and item runs. |
| `purgeCrossRunClaims(storage, { orgId?, batchSize? })` | The cross-run dedup window of the root or of one organization. Takes the root storage; an organization's storage is refused. |
| `listOrphanThreadState(journal)` | Read only: thread state with no thread row. `gnl doctor` prints its count. |

B and helpers: `isRealRun(journal, runId)` (does a run row belong to a run that ran; the sweep uses it to refuse ghost ids), `purgeThreadState(journal, threadId)` (a thread's state without its runs: half of a thread move), `LogSweepOptions`, `LogSweepResult`, `LogSweepTarget`, `ThreadSweepOptions`, `ThreadSweepResult`, `PurgeRunOptions`, `PurgeCrossRunClaimsOptions`, `SweepOptions`, `RetentionSweeper`, `RetentionSweeperOptions`.

Run tombstones (B): `RunTombstone` (`at` plus diagnosis, never content), `readRunTombstone(journal, runId)` (the tombstone in the journal's scope or `undefined`), `sweptRunRefusal(runId, tomb, derived)` (builds the `RunSweptError` and its detail; `derived` ids minted from a `workKey` are told to name the work differently), `assertTombstoneTtl` (a finite number greater than zero), `RUN_TOMBSTONE_PREFIX` (an earlier build's key family, carried by `gnl upgrade`). `RunErasedError` is thrown to a worker whose run was deleted while it ran, and at the birth of an id that was erased.

## Erasure (A)

| Call | What it does |
|---|---|
| `subjectRuns(storage, resourceId, { orgId? })` | Read only. A person's runs, each with `inFlight` (it may still write). Call it before erasing. |
| `eraseSubject(storage, resourceId, { orgId?, erasers?, memory?, deleteCrossRunCalls? })` | Erases one person from every store the storage holds: runs, their own threads, messages, observations, working memory, documents, owned jobs and events, suggestions and lessons, plus what `erasers` reach. Her audit lines are anonymised and a receipt is written. Takes the root storage; an organization's storage is refused. |
| `findErasures(storageOrJournal, subjectId, { orgId? })` | "Was this person erased?" Receipts (who asked, when, counts; never the person's id). `gnl erasures find`. |
| `purgeOrganization(storage, orgId, { erasers?, memory? })` | A tenant: its rows in every store, its members' owned jobs and events, its registration and budget last. Refuses an id with no organization row (`OrganizationNotFoundError`), and refuses erasers without `eraseOrganization`. Keeps the purge mark and the root audit trail. Call again to finish a deletion that was cut off. |
| `purgeResource(journal, resourceId, { vectors?, memory?, outsideOrganizations? })` | The journal's share of a person. Building block of `eraseSubject`; use `eraseSubject` for a request. |

`eraseSubject` is not a snapshot. A turn running at that moment can still write afterwards. The order that closes this: revoke the person's credential, wait until `subjectRuns(...)` shows no `inFlight` (cancel what should not finish), erase, ask again.

```ts
import { InMemoryStorage, subjectRuns, eraseSubject, findErasures } from '@gnldev/durable';

const storage = new InMemoryStorage();
while ((await subjectRuns(storage, 'ayse', { orgId: 'acme' })).some((r) => r.inFlight)) {
  await new Promise((r) => setTimeout(r, 100));
}
const report = await eraseSubject(storage, 'ayse', { orgId: 'acme' });
if (report.unreachedThreads.length) console.warn('not everything was reached', report.unreachedThreads);
const receipts = await findErasures(storage, 'ayse', { orgId: 'acme' });
```

`EraseReport`: `journalRows`, `workRecords`, `memoryThreads`, `workingMemory`, `unreachedThreads` (not empty means the erasure did **not** reach everything; pass the storage your memory was built over as `memory`), `byEraser`, `erasureId`, `keptCrossRunCalls?`. The report counts what was deleted, never what was looked for.

`deleteCrossRunCalls: true` also deletes the person's cross-run tool-call records (default `false`: they belong to the window). A record still running or in doubt is kept and counted in `keptCrossRunCalls`.

Types and helpers: `EraseOptions`, `SubjectRun`, `OrganizationErasureReport` (`{ deleted, byEraser }`), `SubjectEraser` (B: `{ name, erase(owner), eraseOrganization?(orgId) }`; `jobEraser`, `triggerEraser` and `eventEraser` are the ones `@gnldev/queue`, `@gnldev/scheduler` and `@gnldev/events` provide).

### Vector stores outside the storage (A)

A document store that is not the storage's own must be attached, or an erasure cannot delete from it.

```ts
import { InMemoryStorage, attachVectorStore } from '@gnldev/durable';

declare const ragStore: Parameters<typeof attachVectorStore>[1];
const storage = new InMemoryStorage();
await attachVectorStore(storage, ragStore, { name: 'docs' });
```

Attach once at setup, in every process that erases, to the **root** storage. The name is recorded in the store: an erasure in a process that did not attach it is refused before deleting anything (`VectorStoreErasureError` with `notAttached: true`). If the store cannot be reached the erasure fails (`VectorStoreErasureError`), nothing after it runs, no receipt is written; call the same erasure again to finish. `detachVectorStore(storage, name)` gives a store up on purpose (its documents stay). `attachedVectorStore(storage, name)` returns the attached store as the storage may use it. Options type: `AttachVectorStoreOptions` (`name?`, default the class name). `attachedVectorStores`, `attachedEraser`, `assertRecordedAttached`, `onAttached` are plumbing for the erasure itself.

### Memory layout (B)

A run records where memory put its rows inside the frozen input, so "what did memory inject" is answerable by position. `readRunMemoryLayout(journal, runId)` and `readMemoryLayout(record, inputLength?, inputToken?)` return a `MemoryLayoutReading`; `absent` is a definite answer (this run cannot be diagnosed by position). `memoryRowsOf` (Internal) turns a reading into `MemoryRows`. `cutWorkingMemory(system, span)` removes the working-memory span from a system text. Types: `MemoryLayout`, `MemoryLayoutPart`, `MemoryLayoutSpan`, `SystemSpans`. This is what `replayRun({ stripMemoryContext: true })` uses.

## Memory (A, B)

| Export | What it is |
|---|---|
| `Memory` | The interface a memory implements: `getMessages(threadId, opts?)`, `append(threadId, messages, batchKey?)`; optional `retract`, `appendOnce`, `getWorkingMemory`, `setWorkingMemory`, `getThreadResource`, `createThread`, `listThreads({ resourceId })`, `listAllThreads`. |
| `BasicMemory(journal)` | A: the built-in memory. A thread's messages and working memory are rows in the store of the journal. No vectors. For recall by meaning use `@gnldev/memory` or `@gnldev/rag`. |
| `BasicThread` | A thread as `BasicMemory` lists it. `createdAt` is `0` for a thread with no owner record. |
| `MemoryContextProvenance`, `RecalledMessageRef` | What memory injected into a turn and why (recalled message: where from, why selected, `score` when it came from a similarity search). |
| `PROVENANCE_RECENT_CAP` | Cap on `provenance.recent` refs, to keep the `:memctx` record small. |
| `memKey`, `MemLeaf`, `MEM_LEAVES`, `OM_VECTOR_SOURCE` | B: the `mem:` key shape and vector label that retention and memory packages share. |
| `messagePreview(message, max = 120)` | B: short human preview of any message, used by both provenance builders. |
| `observationEmbedding(given, threadId, level, seq, compute)` | B: an observation's embedding, stored once per observation on the thread's store (`compute` runs only while none is stored; a thread that is not live is refused with `ThreadMissingError`). |

## Processors (A)

A processor hooks a run: change or block input, tools, each step, the output, and tool results. Pass them as `processors`.

```ts
import type { Processor } from '@gnldev/durable';
import { ProcessorTripwire } from '@gnldev/durable';

const noSecrets: Processor = {
  name: 'no-secrets', // required, stable, unique: used in journal keys
  processOutput(output) {
    if (JSON.stringify(output).includes('sk-')) throw new ProcessorTripwire('secret in output', 'no-secrets');
    return output;
  },
};
```

Hooks (all optional): `processInput`, `processTools`, `processInputStep`, `processOutputStep`, `processOutput`, `processToolResult`, `processToolError`, plus `resumeGate`.

- `processInput` transforms on the first attempt and its result is journaled. On every resume it runs again as a **gate**: its return value is discarded, only a throw counts. Set `resumeGate: false` for one that cannot be safely re-entered.
- A throw from `processOutput` fails the run, and the caller never gets the model's text. `ProcessorTripwire` says the block is meant.
- `processToolResult` and `processToolError` run before the outcome is written. On a replay they do not run a second time.
- `processInputStep` and `processOutputStep` run for each model step and fire for replayed steps too; make side effects go through `ctx.step`.

| Export | What it is |
|---|---|
| `ProcessorTripwire(message, processor, detail?)` | Throw to block. The run stops. |
| `ProcessorRetry(feedback, processor, { maxRetries? })` | Throw from `processOutputStep` or `processOutput`: "this turn is unacceptable, try again with this feedback". Per-processor `maxRetries` default 1; a hard cap of 3 retries per run. Turn-scoped, not step-scoped. Only `runDurable` has the ladder; a stream fails with the `ProcessorRetry`. |
| `RetryExhaustedByProcessorError` | Thrown when a retry can no longer be honoured (own bound or global cap hit). Carries the last `feedback`. |
| `ProcessorCtx`, `createProcessorCtx(journal, runId)` | What hooks receive. `ctx.step(name, compute)` records a non-deterministic decision once. `createProcessorCtx` is B: for tests and for code that runs processors itself. |
| `durableProcessorStep(journal, runId, name, compute)` | B: the recorded step behind `ctx.step`. First insert wins; a replay returns the recorded value. |
| `recordProcessorReport` / `readProcessorReports(journal, runId)` | Write and read audit findings (`ProcessorReport`: PII redaction, injection detection, ...). Reads return all reports of the run. B for the writer. |
| Types | `Processor`, `ProcessorInput`, `ProcessorOutput`, `ProcessorStepInput`, `ProcessorStepOutput`, `ProcessorStepOverride` (transient: not persisted), `ProcessorToolResult`, `ProcessorToolError`, `ProcessorReport`. |

## Scoring runs (B)

Used by `@gnldev/evals`, Lab and Studio to score a run once and reuse the score.

| Export | What it does |
|---|---|
| `scoreRunMemoized(journal, runId, scorer, sample)` | Scores one run and stores the score. A replay reuses it only for the same sample and the same scorer fingerprint; first write wins. |
| `FingerprintedScorer`, `scorerFingerprint(scorer)` | A scorer is `{ name, score, fingerprint? }`. Without `fingerprint`, the source text of `score` is used. Change the scorer and the memo is recomputed. |
| `memoizeScoring(journal, runId, step, basisOf, compute)` | The generic memo behind it. A `step` starting with `eval:` is the run's score memo; any other step is an `evals:memo` record keyed by run and step. `compute` runs only when no memo with the same basis (`argsHash(basisOf)`) exists. |
| `assertDistinctScorerNames(scorers, runner)` | Two scorers with one name would be one score: refused. |
| `inputText(input)` | The question a run's or case's input stands for, as text (what `answerRelevancy` reads). |
| `ScoreSampleFields` | The fields a scorer reads. |
| `checkEvalThresholds(result, thresholds?)` | `{ pass, failures }`. A threshold is a number (least mean) or `{ mean?, every? }`; values 0 to 1. A case that did not finish fails the suite; a scorer name the suite lacks fails too. `describeEvalFailure(f)` gives one sentence. Types: `EvalThreshold`, `EvalThresholdFailure`, `EvalSuiteScores`. `@gnldev/evals` re-exports this rule. |

## Time travel, fork, rollover, regression (A)

| Call | What it does |
|---|---|
| `forkRun(journal, srcRunId, step, newRunId?)` | Non-destructive "re-run from here". Copies the first `step` model steps, the tool calls they asked for, and the frozen input into a new run. Resuming the fork replays that prefix and runs **live** from step `step`. The source is untouched. Refuses a compensated run. Default id: `run1_<digest>#fork-<n>` for an engine-derived source, `<srcRunId>:fork:<timestamp>` for a raw one. Returns `ForkResult` `{ newRunId, copiedModel, copiedTool }`. |
| `replayRun({ journal, runId, model, tools?, system?, guard?, approvals?, stopWhen?, replay?, stripMemoryContext?, trustRecordedInput?, newRunId? })` | Reads the recorded input and runs it **fresh** under a new run id, with the model and tools you give. It copies no steps and never writes to the source. Use it for regression tests ("does the new model still do this?"). `stripMemoryContext: true` re-asks without what memory injected (refused when the run's memory layout cannot prove what to cut); rows it could not tell are counted in `keptAmbiguous`. Returns `{ newRunId, result, keptAmbiguous? }`. Without `tools`, the replay gets none. |
| `rolloverRun(journal, runId, { newRunId?, carry? })` | Period handoff: carries the old run's final state into a new run's frozen input. Without `carry`, messages are carried exactly; pass `carry(messages)` to summarise. **Once only**: the old run records its next period, so a second call (even with another `newRunId`) returns the decided target. The owner, thread, work key and limits travel. The old run is not deleted. Default id: `run1_<digest>#2` for derived, `<runId>@2` for raw. Returns `{ newRunId, seededMessages, messages }`. |
| `diffRuns(reader, runIdA, runIdB)` | Aligns the decision points (model steps and tool calls) of two runs. Returns `RunDiff` `{ steps, divergentAt?, summary }`. Each `DiffEntry` is `same`, `changed`, `missing` or `added` with a `DiffDetail`. |
| `regressionReport(reader, baseRunId, newRunId, { scorer? })` | `diffRuns` plus an optional `scorer(diff)`. Returns `{ baseRunId, newRunId, diff, score? }`. Scoring logic is yours (or `@gnldev/evals`). |

```ts
import { forkRun, replayRun, regressionReport, type Journal, type JournalReader } from '@gnldev/durable';
import type { LanguageModel } from 'ai';

declare const journal: Journal & JournalReader;
declare const candidateModel: LanguageModel;

const fork = await forkRun(journal, 'order-1', 2);
const replay = await replayRun({ journal, runId: 'order-1', model: candidateModel });
const report = await regressionReport(journal, 'order-1', replay.newRunId);
console.log(fork.newRunId, report.diff.summary);
```

B (for Studio, Lab and other readers of a run): `reconstructState(entries, uptoStep, seed?)` (pure: the model messages and pending tool calls as they stood at a step; `toModelMessages(raw)` turns the result into what `generateText` accepts), `settleModelContent(value)` (turns a recorded model step, whether stored as `content` or as streamed `parts`, into one ordered content array), `modelStepFinishReason(value)` (`'stop'`, `'length'`, ...; `undefined` when not recorded), `buildDecisionSequence(entries)` (pure: model steps in order, each followed by the tool calls of that step; `@gnldev/evals` uses it for trajectory scoring), `beginFork(journal, srcRunId, newRunId?, fields?)` (the birth every fork path takes, `forkRun` and Studio's workflow fork: the fork's owner record, the source's, is written before any row is copied; returns the fork's id; a composed family id such as `agent:` is refused), and the types `ReconstructedState`, `ReconstructSeed`, `DecisionPoint`, `DiffDetail`, `DiffEntry`, `RunDiff`, `RegressionReport`, `RegressionReportOptions`, `RegressionScorer`, `ReplayRunConfig`, `ReplayRunResult`, `RolloverOptions`, `RolloverResult`, `WorkflowRunRow`.

## Audit trail (B)

`AuditLine` is the shape of one audit line. The writer `appendAuditLine` and reader `readAuditPage` are `@internal`: Studio and `@gnldev/server` write and read the trail (`GET /audit`). To age it out, use `sweepLog(journal, '__audit__', ...)`. Erasing a person anonymises their lines and keeps the rest.

## Suite version check (A)

`assertSuiteConsistent({ packages?, onMismatch?, fromDir? })` compares every installed `@gnldev/*` package with this one's version. `onMismatch` is `'warn'` (default: one `console.warn`) or `'throw'` (`SuiteVersionMismatchError`). Call it at startup when several packages are installed by hand. `versionsEqual(a, b)` compares `major.minor.patch` only. Type `AssertSuiteConsistentOptions`.

## Testing a vector store (`@gnldev/durable/testing`) (B)

`vectorStoreConformance(name, make, options)` registers the conformance scenarios for a vector-store adapter with your test runner. `VectorStoreConformanceOptions` configures it; `VectorStoreUnderTest` is what your `make` returns: the store, or the store and a way to release it (a pool, a file).

## Internal exports: do not build on these (C)

Exported because GNL's own packages use them, or tagged `@internal`:

`needsOfSuspend`, `appendAuditLine`, `readAuditPage`, `markRunTainted`, `readPolicy`, `writePolicy`, `recoverInDoubt`, `declareInDoubtDone`, `declareInDoubtNotDone`, `cancelPendingRun`, `listOrganizationsOnStore`, `orgPurgedAt`, `registerOrganizationOnStore`, `memoryRowsOf`, `STORE_KEPT`, `builderStep`, `conversationStoreOf`, `keptMessages`, `keptWorkingMemory`, `ConversationStore`, `KeptMessages`, `KeptWorkingMemory`, `StoreKept`, `BuilderStepOutcome`, `readRunOutputOf`, `runScoreSample`, `scoreSample`, `rulesConfigOf`, `runRuleLadder`, `cancelWorkflowRunFromStudio`, `forkWorkflowRunFromStudio`, `listWorkflowRunRows`, `listWorkflowStepRows`, `workflowRunStatusOf`, `workflowStepOutputOf`.
