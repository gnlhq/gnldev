// The store layer's own errors. Each one names what was refused and the one line that gets past it.
// Not exported from any entry point (phase A): the names are fixed with the port's other names later.

/** The configured key is shorter than 32 bytes (THE KEY: a weak key could be brute-forced against the stored key id). */
export class StoreKeyTooShortError extends Error {
  override readonly name = 'StoreKeyTooShortError';
  constructor(readonly bytes: number, readonly option: string) {
    super(`@gnldev/durable: ${option} is ${bytes} bytes; the store needs a key of at least 32 bytes `
      + '(a shorter one could be guessed offline from the stored key id and the digests). '
      + 'Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"');
  }
}

/** A key id that the store records (the claim key's source) is not among the keys this process has. */
export class StoreKeyMissingError extends Error {
  override readonly name = 'StoreKeyMissingError';
  constructor(readonly keyId: string, readonly what: string) {
    super(`@gnldev/durable: this store's ${what} was made with the key whose id is ${keyId}, and this process does not have it. `
      + 'Configure that key again (as GNL_HMAC_KEY or among the previous keys); nothing was written.');
  }
}

/** The database server is older than the store needs, or of a kind it does not run on. */
export class StoreServerError extends Error {
  override readonly name = 'StoreServerError';
  constructor(message: string) { super(`@gnldev/durable: ${message}`); }
}

/** The store's recorded format is not the one this version writes. */
export class StoreFormatError extends Error {
  override readonly name = 'StoreFormatError';
  constructor(readonly found: number | undefined, readonly expected: number) {
    super(found === undefined
      ? `@gnldev/durable: this store has no recorded format (store_facts 'schema_version'); this version writes format ${expected}. Run \`gnl upgrade\`.`
      : `@gnldev/durable: this store's format is ${found}, and this version reads format ${expected}. `
        + (found > expected ? 'It was written by a later version: run that version.' : 'Run `gnl upgrade`.'));
  }
}

/**
 * A bundled store opened on a database that holds 0.18's tables (PL65l; CHANGELOG A11): refused before any table
 * is created, so the new tables never share a database with 0.18's (2.1 rule 4).
 */
export class StoreUpgradeRequiredError extends Error {
  override readonly name = 'StoreUpgradeRequiredError';
  /**
   * `unfinished`: the tables are the renamed 0.18 tables of an upgrade that has not finished (a `gnl upgrade` stopped
   * or killed after its rename): the store is not served until the upgrade has moved every record, as a 0.18 store is not.
   * `other`: the store records this version's format, and holds 0.18's tables all the same:
   *  - `written-after`: a 0.18 process that still ran wrote rows into tables of its own under these names; `gnl upgrade`
   *    sets those tables aside, every row kept;
   *  - `replaced`: 0.18's tables stand where the core tables of this store were, which no 0.18 process can do (they are
   *    always there): a 0.18 backup was restored over it. No upgrade can tell which rows are current.
   */
  constructor(readonly store: string, readonly tables: readonly string[], readonly unfinished = false, readonly other?: 'written-after' | 'replaced') {
    super(other === 'replaced'
      ? `@gnldev/durable: this ${store} database records a store of this version, but tables of @gnldev/durable 0.18 stand in place of its own (${tables.join(', ')}): `
        + 'most likely a 0.18 backup was restored over it. Which rows are current cannot be told, so nothing was created or changed, and `gnl upgrade` refuses this database too. '
        + 'To use the 0.18 backup, restore it into an empty database and run `gnl upgrade` there; to use the store of this version, restore a backup of it.'
      : other === 'written-after'
      ? `@gnldev/durable: this ${store} database holds a store of this version, and a process of @gnldev/durable 0.18 that still ran wrote rows into `
        + `tables of its own in it (${tables.join(', ')}). This version does not read them, and its own tables take their names. Nothing was created or changed. `
        + 'Stop every 0.18 process, then run `gnl upgrade` (it sets those tables aside under gnl_kept018_ names, every row kept), then start this process again.'
      : unfinished
      ? `@gnldev/durable: this ${store} database holds a store whose upgrade from @gnldev/durable 0.18 has not finished`
        + `${tables.length ? ` (its renamed 0.18 tables are still there: ${tables.join(', ')})` : ''}, so some 0.18 records may not be in the new tables yet. `
        + 'Nothing was created or changed. Run `gnl upgrade` again (it resumes where it stopped), then start this process again.'
      : `@gnldev/durable: this ${store} database holds tables of @gnldev/durable 0.18 (${tables.join(', ')}), which this version neither reads `
        + 'nor writes, and its own tables take their names. Nothing was created or changed. Run `gnl upgrade` once (it moves the 0.18 records into '
        + 'the new tables), then start this process again.');
  }
}

/** A value the gate refuses before it reaches any store (the same refusal on every store). */
export class StoreValueError extends Error {
  override readonly name = 'StoreValueError';
  constructor(readonly field: string, reason: string) { super(`@gnldev/durable: ${field} ${reason}`); }
}

/** A transaction still conflicted after its bounded retries (see `TX_RETRY`, `MONGO_TX_RETRY` in transaction.ts). */
export class StoreContendedError extends Error {
  override readonly name = 'StoreContendedError';
  constructor(readonly reason: string, readonly attempts: number, cause: unknown) {
    super(`@gnldev/durable: a store transaction was rolled back ${attempts} times (${reason}) and was not retried again; `
      + 'nothing of it was written. The caller may run it again.', { cause });
  }
}

/**
 * THE NO-PORT REFUSAL (plan PL65f, PL66c; THE GUARDED READ, PL82k): the object handed in was not made by the
 * store's module (a wrapper, a spread copy, `Object.create` of a made object, a hand-made journal), so it has
 * no port, and nothing falls back to a weaker path. Anything thrown while the link was read is its `cause`.
 * The PUBLISHED name of this refusal is fixed in B1 (PL68f); until then this is the class the store layer
 * raises, and `NO_PORT_ERROR_NAME` (link.ts) is the name a structural reader gives its own error.
 */
/**
 * A KEY-VALUE JOURNAL IS REFUSED WHERE IT ENTERS (design D:7546; CHANGELOG A3): a journal the store did not make (0.18's
 * `{ get, put }` shape, a wrapper, a copy) is refused at the entry that takes it, before any run starts, with the way
 * out in one line.
 */
export function refuseKeyValueJournal(given: unknown, where: string, isMade: (g: unknown) => boolean): void {
  if (isMade(given)) return;
  throw new StorePortMissingError(`${where} (a key-value journal no longer plugs in: pass a bundled store, e.g. \`storage: new SqliteStorage('gnl.db')\`, or implement the store port with \`storageConformance\` as its kit)`);
}

export class StorePortMissingError extends Error {
  override readonly name = 'StorePortMissingError';
  /** `foreignCopy`: the message of `foreignCopyMessage` when the object was made by another copy of the package. */
  constructor(readonly where: string, cause?: unknown, foreignCopy?: string) {
    super(foreignCopy ?? (`@gnldev/durable: ${where} was handed an object the store did not make (a wrapper, a copy, or a hand-made journal), `
      + 'so it has no port and nothing is read or written through it. Pass the store, one of its handles, '
      + 'toJournal(store), or a view made from them.'), cause === undefined ? undefined : { cause });
  }
}

/**
 * The refusal's message when the object was made by ANOTHER COPY of `@gnldev/durable` loaded in the same process
 * (two installed versions, or one package resolving its own copy). Nothing is missing from the store; this copy
 * cannot reach the other copy's port, and the two may disagree on the schema, so the object is still refused.
 */
export function foreignCopyMessage(where: string, theirs: string, mine: string): string {
  return `@gnldev/durable: ${where} was handed a store made by another copy of @gnldev/durable `
    + `(that copy is ${theirs}, this one is ${mine}). Two copies in one process do not know each other's stores and may disagree `
    + 'on the schema, so it is refused. Install one copy: align the @gnldev/* versions and dedupe (e.g. `npm dedupe`, '
    + 'or check with `npm ls @gnldev/durable`).';
}

/**
 * A view the composition rule does not make (design §9f item 1, THE COMPOSITION RULE): a pair of restrictions
 * the pair table does not decide, or `withOrgStorage` of something that is not a store. Refused, never guessed.
 */
export class StoreViewRefusedError extends Error {
  override readonly name = 'StoreViewRefusedError';
  constructor(readonly maker: string, readonly inner: string, reason: string) {
    super(`@gnldev/durable: ${maker} of ${inner} is refused: ${reason}`);
  }
}

/**
 * A developer's counter key that names an engine family (design §9f item 4, THE REFUSAL OF AN ENGINE-FAMILY
 * KEY): refused before any statement. Its NAME is fixed here (A1); the operation that raises it is A10's.
 */
export class CounterKeyReservedError extends Error {
  override readonly name = 'CounterKeyReservedError';
  constructor(readonly key: string, readonly family: string) {
    super(`@gnldev/durable: the counter key ${JSON.stringify(key)} is one of the engine's ${family} records, and a developer's counter cannot write there. `
      + 'Choose a key outside the engine families (a `__` prefix of your own, such as `__ratelimit:…`, is accepted).');
  }
}

/**
 * A counter delta that is not a finite number (`NaN`, `±Infinity`; design §9f item 4): refused before any
 * statement, the same on every store. Its NAME is fixed here (A1); the operation that raises it is A10's.
 */
export class CounterDeltaNotFiniteError extends Error {
  override readonly name = 'CounterDeltaNotFiniteError';
  constructor(readonly key: string, readonly field: string, readonly delta: number) {
    super(`@gnldev/durable: the counter ${JSON.stringify(key)} field ${JSON.stringify(field)} was given the delta ${String(delta)}; `
      + 'a counter adds finite numbers only. Pass a finite number.');
  }
}

/**
 * THE MARK INTENT (design §1 R13, OE1): a mark writer (a person's erasure or an organization's purge) is about
 * to take this owner's mark, or the owner's row went missing between the first-use insert and its read (K1).
 * RETRYABLE: nothing was written; a retry after the mark commits reads the mark and gets its own refusal. The
 * name is the writer's choice the design leaves open.
 */
export class OwnerMarkPendingError extends Error {
  override readonly name = 'OwnerMarkPendingError';
  readonly retryable = true;
  constructor(readonly orgId: string, readonly subjectId: string, readonly reason: 'intent' | 'missing') {
    const who = subjectId === '' ? `organization '${orgId}'` : `the end user '${subjectId}' of organization '${orgId}'`;
    super(reason === 'intent'
      ? `@gnldev/durable: ${who} is being ${subjectId === '' ? 'purged' : 'erased'} right now, so nothing new is written for it. `
        + 'Nothing was written; try again in a moment.'
      : `@gnldev/durable: the record of ${who} was removed while it was read (an erasure ended in between). Nothing was written; try again.`);
  }
}

/**
 * A purge of an organization id that has no `organizations` row (design §7 "purge an organization", K7): there is
 * nothing to purge, and a mistyped id must not be blocked for ever. The name is the writer's choice.
 */
export class OrganizationNotFoundError extends Error {
  override readonly name = 'OrganizationNotFoundError';
  constructor(readonly orgId: string) {
    super(`@gnldev/durable: organization '${orgId}' has no record in this store, so there is nothing to purge and nothing was written. Check the id.`);
  }
}

/**
 * THE BUDGET WRITE's one refusal (design §9g.4 (1)): a limit that is present, not `null`, and not a finite
 * non-negative JavaScript number. Today's status (400) and message (`studio/src/server.ts`, the budget PUT).
 */
export class BudgetValueError extends Error {
  override readonly name = 'BudgetValueError';
  readonly status = 400;
  constructor(readonly field: 'usdLimit' | 'tokenLimit') {
    super(`${field} must be a non-negative number`);
  }
}

/**
 * A run's birth for an owner whose mark is set (design §8 "admit a run", I3): a person being erased (`erasing`), or an
 * organization being purged or purged. PERMANENT: nothing was written, and no retry clears it (the erasure ends
 * by deleting the owner's runs). The name is the writer's choice the design leaves open.
 */
export class RunOwnerDeletedError extends Error {
  override readonly name = 'RunOwnerDeletedError';
  constructor(readonly orgId: string, readonly subjectId: string, readonly mark: 'erasing' | 'purging' | 'purged') {
    const who = subjectId === '' ? `organization '${orgId}'` : `the end user '${subjectId}' of organization '${orgId}'`;
    super(`@gnldev/durable: ${who} is ${mark === 'erasing' ? 'being erased' : mark === 'purging' ? 'being purged' : 'purged'}, so no new run is started for it. Nothing was written.`);
  }
}

/**
 * A delegated child's admission whose parent run has a FINAL ENDING (design §4.1, ruling W2): canceled, or
 * completed. Nothing was written. The name is the writer's choice the design leaves open.
 */
export class RunParentEndedError extends Error {
  override readonly name = 'RunParentEndedError';
  constructor(readonly runId: string, readonly parentRunId: string) {
    super(`@gnldev/durable: run '${runId}' was started by run '${parentRunId}', which has ended (canceled or completed), so it is not started. Nothing was written.`);
  }
}

/**
 * A run's admission, or a continuation's take of the thread's turn, on a thread that is not `live` (design §8: a
 * thread being deleted, C3, or being built, MB5). Nothing was written; the refusal ends a waiting continuation.
 * The name is the writer's choice the design leaves open.
 */
export class ThreadNotLiveError extends Error {
  override readonly name = 'ThreadNotLiveError';
  constructor(readonly threadId: string, readonly state: string) {
    super(`@gnldev/durable: thread '${threadId}' is ${state === 'deleting' ? 'being deleted' : state === 'building' ? 'being built (a copy not finished yet)' : 'not there'}, so no turn is taken on it. Nothing was written.`);
  }
}

/**
 * "purge a run" REFUSED because a run it would delete is held by an owner (`runs.held_by_owner`, §7 "purge a run",
 * package 2 round 6, D2): a queue job, a trigger's fire or a batch item still owns it. Nothing was deleted: `left` names
 * the run and every run under it, and the same call again deletes them once the owner ends. The exit is one line: cancel the job, remove the trigger or `purgeBatch` the batch,
 * then purge. The name is the writer's choice the design leaves open.
 */
export class RunHeldByOwnerError extends Error {
  override readonly name = 'RunHeldByOwnerError';
  constructor(readonly runId: string, readonly held: readonly { readonly runId: string; readonly owner: 'job' | 'fire' | 'batch item' }[], readonly left: readonly string[]) {
    const list = held.map((h) => `'${h.runId}' (${h.owner})`).join(', ');
    super(`@gnldev/durable: purgeRun('${runId}') is refused: ${list} ${held.length === 1 ? 'is' : 'are'} held by an owner that has not ended. `
      + `Cancel the job, remove the trigger or purgeBatch the batch, then purge again. Runs not deleted: ${left.map((r) => `'${r}'`).join(', ')}.`);
  }
}

/** One run a purge is refused for, as `UnfinishedRun` (cancel/types.ts) reads it. */
interface Unfinished { readonly runId: string; readonly state: string; readonly lastActivity: number; readonly unknownEffects: number; readonly workflow?: true }

const ENDED: ReadonlySet<string> = new Set(['completed', 'failed', 'canceled']);

/** How an unfinished run reads to a person: its state, its last activity, and its calls (a workflow's steps) whose effect nobody has told. */
export function describeUnfinished(r: Unfinished): string {
  const n = r.unknownEffects;
  return `${r.state === 'unrecorded' ? 'started, no outcome recorded' : r.state}, last activity ${new Date(r.lastActivity).toISOString()}`
    + (n > 0 ? `; ${n} ${effectsOf([r], n > 1)} whose effect is not known` : '');
}

/** What holds the unknown effects of these runs: calls, steps (a workflow's), or both. */
function effectsOf(runs: readonly Unfinished[], many: boolean): string {
  const s = many ? 's' : '';
  const steps = runs.some((r) => r.workflow);
  return !steps ? `call${s}` : runs.every((r) => r.workflow) ? `step${s}` : `call${s} or step${s}`;
}

/**
 * "purge a run" over a tree with an UNFINISHED run (no recorded ending, waiting, or a call or a step whose effect a person has yet to
 * tell), without the caller's `allowUnfinished`: refused, nothing deleted. `unfinished` names each of them.
 */
export class PurgeUnfinishedRunError extends Error {
  override readonly name = 'PurgeUnfinishedRunError';
  constructor(readonly runId: string, readonly unfinished: readonly Unfinished[]) {
    // Every one of them has ended: what is not known is what a call or a step of theirs did.
    const ended = unfinished.every((r) => ENDED.has(r.state));
    super(`@gnldev/durable: purgeRun('${runId}') deleted nothing: ${unfinished.length === 1 ? (ended ? `a run has a ${effectsOf(unfinished, false)} whose effect is not known` : 'a run has not ended') : `${unfinished.length} runs have ${ended ? `${effectsOf(unfinished, true)} whose effect is not known` : 'not ended'}`}: `
      + `${unfinished.map((r) => `'${r.runId}' (${describeUnfinished(r)})`).join(', ')}. `
      + `${ended ? 'Its rows are what is left to find out by.' : 'Cancel it, or answer what it waits for, then purge again;'} ${ended ? 'Pass' : 'pass'} { allowUnfinished: true } to delete it as it is.`);
  }
}

/**
 * THE SWEEP'S PREVIEW REFUSED (ruling R3: the preview equals the sweep exactly or it does not answer): a mode whose pass
 * writes what its own later picks read (`"end-first"` ends runs that a later pick of the same pass may take).
 */
export class SweepPreviewRefusedError extends Error {
  override readonly name = 'SweepPreviewRefusedError';
  constructor(readonly reason: 'mode') {
    super("@gnldev/durable: the sweep's preview reads the pass of `mode: 'delete'` only: an `\"end-first\"` pass ends runs that its own later picks then read, which cannot be read without writing.");
  }
}

/**
 * "enqueue a job" with `maxDepth` REFUSED (design §5 ENQUEUE (5)): the organization's LIVE jobs, counted by index up to
 * the limit plus one, are at the limit or over it. Today's text and `detail { type, depth, maxDepth }`
 * (`QueueDepthExceededError`, `queue/src/index.ts:394-397`); the queue package's door maps it to its own class.
 */
export class JobDepthRefusedError extends Error {
  override readonly name = 'JobDepthRefusedError';
  constructor(readonly detail: { readonly type: string; readonly depth: number; readonly maxDepth: number }) {
    super(`@gnldev/queue: queue depth limit exceeded (${detail.depth} >= ${detail.maxDepth}) — job rejected (type='${detail.type}').`);
  }
}

/**
 * A run of a PURGED batch id (design §5 `batch_tombstones`, D13): `purgeBatch` left a tombstone, so no item runs
 * again. Nothing was written. The name is the writer's choice the design leaves open.
 */
export class BatchPurgedError extends Error {
  override readonly name = 'BatchPurgedError';
  constructor(readonly batchId: string) {
    super(`@gnldev/durable: batch '${batchId}' was purged, so it is not run again. Use a fresh batchId. Nothing was written.`);
  }
}

/**
 * A plan or an item birth of a batch whose `purgeBatch` is unfinished (its row is `purging`, QC2). Nothing was
 * written; the exit is one line: call `purgeBatch` again.
 */
export class BatchPurgeUnfinishedError extends Error {
  override readonly name = 'BatchPurgeUnfinishedError';
  constructor(readonly batchId: string) {
    super(`@gnldev/durable: a purge of batch '${batchId}' is unfinished; call purgeBatch('${batchId}') again. Nothing was written.`);
  }
}

/**
 * "register a trigger" REFUSED (§5 statement 10; today `scheduleWorkflow`, `scheduler/src/index.ts:617-623`): the id is
 * registered with a DIFFERENT definition and `ifExists` is `'refuse'` (the default). Nothing was written.
 */
export class TriggerDefinitionConflictError extends Error {
  override readonly name = 'TriggerDefinitionConflictError';
  /** `detail.differs`: the definition parts that differ, as today's message names them (the schedule first, then the fields). */
  constructor(readonly triggerId: string, readonly detail: { readonly differs: readonly string[] } = { differs: [] }) {
    super(`@gnldev/durable: trigger '${triggerId}' is already scheduled with a different spec${detail.differs.length ? ` (differs in ${detail.differs.join(', ')})` : ''}. Nothing was changed. `
      + `Pass ifExists: 'replace' to apply this spec, ifExists: 'keep' to leave the stored one, or use a new id.`);
  }
}

/**
 * THE KEY's BOOT CHECK (design §7d, TC26): the store holds digests made under a key this process was not given, so a
 * tombstone or a receipt could no longer be found (an erased run id would be admitted again). The exit is one line.
 */
export class StoreKeyUnknownError extends Error {
  override readonly name = 'StoreKeyUnknownError';
  constructor(readonly rows: ReadonlyArray<{ readonly table: string; readonly keyId: string }>) {
    const ids = [...new Set(rows.map((r) => r.keyId))].sort();
    super(`@gnldev/durable: this store holds digests under key id${ids.length > 1 ? 's' : ''} ${ids.join(', ')} (${[...new Set(rows.map((r) => r.table))].sort().join(', ')}), which this process does not know, so it refuses to start. `
      + 'Give that key again (`hmacKey`, or in `previousHmacKeys` after a rotation) and start again.');
  }
}

/**
 * A `.catch` handler for a best-effort read: any failure answers `fallback`, except a journal with no store port, which
 * is refused loudly (StorePortMissingError) — it is a caller's mistake, not an answer about the record.
 */
export function unlessPortMissing<T>(fallback: T): (e: unknown) => T {
  return (e) => { if (e instanceof StorePortMissingError) throw e; return fallback; };
}

/** A workflow run's row names another call that executes it (`RunCall`): whether that call lives is its reader's to ask. Never leaves the engine. */
export class RunHeldError extends Error {
  override readonly name = 'RunHeldError';
  constructor(readonly runId: string, readonly holder: { readonly processId?: string; readonly holdId: string }) {
    super(`@gnldev/durable: run '${runId}' is executed by another call`);
  }
}
