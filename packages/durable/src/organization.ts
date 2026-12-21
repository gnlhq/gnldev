// Multi-organization support: partition the journal by organization. All keys are written/read with the
// `org:<orgId>:` prefix → runs, memory, queue, cache — EVERYTHING is isolated per organization. Every
// guarantee of the store (journal.ts JOURNAL_GUARANTEES) is bridged, and the accelerators and
// JournalReader's methods (readRun/listRuns/readRunStats/listStaleRuns…) when the store has them →
// exactly-once/atomic-CAS/atomic-counter guarantees are PRESERVED in the organization view. A highly requested feature that has no
// counterpart in most agent frameworks.
import { listRunsArray, assertJournalGuarantees } from './journal.js';
import { hidingView } from './journal-view.js';
import { decodeRunCursor, encodeRunCursor, encodeChangeCursor, type ChangePosition } from './run-cursor.js';
import type { Journal, JournalBatch, JournalReader, JournalEntry, RunChange, RunSummary } from './journal.js';
import { withBirth, beginRunIn } from './run-identity.js';
import { ORG_KEY_PREFIX, orgPrefix } from './contract/organization.js';
import { linkMarkOf, linkOrgJournal, linkRootView } from './bundled-store.js';
import { scopeOf } from './store-scope.js';
import { countRunsWithStore, countRunsByStatusWithStore, runChangesWithStore, runPageWithStore, withStoreEntries, withStoreStats } from './store-run-view.js';
import { storeGetCounters, storeIncrBy } from './store-handles.js';
import { madeKindOf } from './store/link.js';
export { ORG_KEY_PREFIX, orgPrefix } from './contract/organization.js';

/** An organization-prefixed key. orgId must not contain ':' (it would break the key schema). */
/**
 * Meta keys the ENGINE writes about the deployment, which `adoptIntoOrg` must never move.
 *
 * `MetaStore` is a port an organization can write through, so most of `gnl_meta` is ordinary data and
 * belongs to whoever is adopting it. `schema_version` is not: every adapter writes it at init to record
 * which schema the file is on. Prefixing it to `org:acme:schema_version` leaves the deployment looking
 * unversioned on the next boot, so the migration would corrupt the thing it is migrating. Caught in a
 * dry run against a real free-tier database, where it was the ONLY meta row present.
 *
 * Shared rather than repeated per adapter: three copies of this list is three chances to add the next
 * engine-level key to two of them.
 */
export const ENGINE_META_KEYS: readonly string[] = ['schema_version', 'run_tombstones_current'];

/**
 * Reserved `__…__` keys that ARE an organization's data and so may be adopted — measured, not assumed.
 *
 * On a live multi-organization deployment these are the only reserved keys ever seen written under an
 * `org:<id>:` prefix. Everything else in the reserved space is platform-level and must stay at the
 * root: `__agent_registry__` (is this code-agent allowed to serve at
 * all), `__eeuser__`/`__eetoken__`/`__eeaudit__` (the paid user store), `__budget__` (set BY the
 * operator, keyed by organization id already), `__policy__` and `__pricing__` (platform-admin
 * endpoints).
 *
 * Moving any of those would not be a cosmetic mistake: the token rows becoming org-scoped means nobody
 * can authenticate at all. (An organization's registration is the store's `organizations` row, not a key.)
 *
 * An ALLOW list rather than a deny list, deliberately. A reserved key added later and forgotten here
 * stays where it is — the operator still sees it and nothing breaks — where a forgotten DENY entry
 * would move platform state into one organization. `adoptIntoOrg` reports what it skipped by name so the
 * decision is visible rather than silent.
 */
export const ADOPTABLE_RESERVED_PREFIXES: readonly string[] = [
  '__usage__', '__metrics__',
  // Managed workflow definitions and managed agent versions. Studio writes both through its
  // ALS-SCOPED reader (`rw.put(WF_STORE_PRE + …)`, the agent store's prefixer), so on a deployment
  // with organizations they are per-organization by construction and read back through the same
  // scope. Left at the root by an upgrade they are not deleted — they are UNREACHABLE, and the
  // operator sees an empty list and concludes the migration dropped them.
  //
  // Both were missing from this list when it was first written, which is the failure mode an allow
  // list has: it leaves data behind. That is the trade it is chosen for — a missing DENY entry moves
  // platform state into one organization and breaks authentication.
  '__studio_wf__', '__studio_agent__',
  // @gnldev/optimizer's replay history: written through the journal it is handed, which through Studio
  // is the caller's org-scoped view — per-organization by construction, like the two above.
  '__optimizer__:',
  // Studio's Lab experiments: written through the same org-scoped reader as the optimizer's history.
  '__lab__:',
  // The fences of runs deleted in the root (erasure-fence.ts): adopted with the runs' scope, so a
  // deleted run id stays refused where its work now runs.
  '__run_erased__:',
  // The tombstones of swept runs (run-tombstone.ts), in the same way: the run is adopted with its scope,
  // and so is the refusal that keeps its id from running again.
  '__run_swept__:',
];

/**
 * Every organization registered in the store `journal` belongs to: its `organizations` row with `registered_at` set
 * (Studio's `POST /organizations`, `registerOrganizationOnStore`), not purged. Through the root's port every
 * organization; through an organization's view its own. A journal with no store port is refused by name.
 */
export async function registeredOrganizations(journal: unknown): Promise<string[]> {
  const s = await scopeOf(journal, 'registeredOrganizations');
  return (await s.store.owners.listOrganizations({ via: s.at.via })).filter((o) => o.registeredAt !== undefined).map((o) => o.orgId);
}

/**
 * Whether `orgId` is registered in the store `journal` belongs to (its `organizations` row has `registered_at`; a
 * deleted organization's is cleared by its purge). Read through the root's port.
 */
export async function isOrganizationRegistered(journal: unknown, orgId: string): Promise<boolean> {
  const s = await scopeOf(journal, 'isOrganizationRegistered');
  return s.store.owners.isOrganizationRegistered({ via: s.at.via, ...(s.at.orgId !== undefined ? { orgId } : {}) });
}

/**
 * Refuses to adopt into an organization that was never registered.
 *
 * `orgPrefix` checks the SHAPE of an id and nothing else, which leaves a one-keystroke, irreversible
 * mistake: an operator typing `acmee` for `acme` moves every row under `org:acmee:`, the real
 * organization sees nothing, and running it again with the right name FIXES NOTHING — those rows now
 * carry a prefix, so they count as `alreadyScoped` and are skipped. Measured end to end. The dry run
 * does not help either: it prints `acmee` and reads as an ordinary success.
 *
 * So the check happens where the name is still correctable. On a free-to-paid upgrade the natural
 * order is: install the paid tier, create the organization, then adopt — and this makes that order
 * required rather than assumed.
 *
 * `allowUnregistered` exists for the deployment that has no registration path at all (no studio, no
 * `registerOrganizationOnStore` caller). It is a deliberate opt-out, not a default.
 *
 * `journal`: the root journal (or storage handle) of the store; the registration is its `organizations` row.
 */
export async function assertOrgRegistered(
  journal: unknown,
  orgId: string,
  allowUnregistered?: boolean,
): Promise<void> {
  if (allowUnregistered) return;
  if (await isOrganizationRegistered(journal, orgId)) return;
  throw new Error(
    `@gnldev/durable: organization '${orgId}' is not registered, so adopting into it would move every row `
    + `under 'org:${orgId}:' where nothing reads them — and a second run with the right name would not `
    + `undo it, because the rows would already carry a prefix. Create the organization first `
    + `(studio: POST /organizations), or pass { allowUnregistered: true } if this deployment has no `
    + 'registration path at all.',
  );
}

/** True when a root-level key belongs to the platform and `adoptIntoOrg` must leave it alone. */
export function isPlatformKey(key: string): boolean {
  if (!key.startsWith('__')) return false;                       // ordinary data — adoptable
  return !ADOPTABLE_RESERVED_PREFIXES.some((p) => key.startsWith(p));
}

/**
 * Whether `id` — a journal key, a run id, a thread id, a work namespace — is in the organizations'
 * reserved space. Case-sensitive, and the same answer `orgSpaceSql` gives in SQL.
 */
export function isOrganizationKey(id: string): boolean {
  return id.startsWith(ORG_KEY_PREFIX);
}

/**
 * The ONE reading of an id in the reserved space: `org:<orgId>:<rest>` → `{ orgId, rest }`, the id an
 * organization's view writes for its own `rest` (a thread, a run, a key). `undefined` for an id no
 * organization's view can produce: outside the space, or `org:123` (no second separator), or `org::x`
 * (an empty organization id, which `orgPrefix` refuses). `rest` may be empty (`org:acme:`, a prefix).
 * Each regex that parsed this shape by hand answered a slightly different question.
 */
export function parseOrganizationKey(id: string): { orgId: string; rest: string } | undefined {
  if (!isOrganizationKey(id)) return undefined;
  const end = id.indexOf(':', ORG_KEY_PREFIX.length);
  if (end <= ORG_KEY_PREFIX.length) return undefined;
  return { orgId: id.slice(ORG_KEY_PREFIX.length, end), rest: id.slice(end + 1) };
}

/**
 * Scope a journal to an organization. The returned journal implements the same interface (putIfAbsent/
 * listKeys/readRun/listRuns are bridged if present) → it's handed as-is to runDurable/createGnl/
 * BasicMemory/queue. Organizations CANNOT SEE each other's keys; the same runId is independent across
 * different organizations.
 */
/**
 * Marks a journal as scoped to an organization, so code holding only the `Journal` can still tell.
 *
 * Needed because org isolation is implemented as a key prefix captured in a closure: everything
 * downstream sees a plain `Journal` and cannot know an org is in play. That is fine for storage —
 * the prefix does the isolating — but NOT for a value that leaves this process. The cross-run
 * idempotency key is handed to the PROVIDER (Stripe et al.), and without the org in it two isolated
 * orgs charging the same orderId produce the same provider key, so the second charge is deduped
 * against the first: org B is told it succeeded, org A paid, and both journals record success.
 * Money-shaped and silent. Read by durable-tool.ts.
 */
export const ORG_SCOPE = Symbol.for('@gnldev/durable.orgScope');

/**
 * The journal a scoped view wraps.
 *
 * `withOrg` prefixes EVERY key, with no exemptions, which is right for run data and wrong for the few
 * documents that are deliberately global. `__pricing__` is one: Studio's PUT requires a platform admin
 * (an unbound identity, so no scope) and writes it at the root, while a multi-org runtime reads through
 * a scoped journal and therefore looks for `org:<id>:__pricing__`. Measured: the document was written,
 * and `effectivePricingTable` on a scoped journal did not see it — so the spend ceiling a customer just
 * configured went on counting $0 in exactly the deployments that have organizations.
 *
 * Exposing the parent lets a global-document reader fall back without needing the caller to thread a
 * second journal through every call site. `__policy__` has the same shape and is not changed here —
 * naming it so the next person knows it is the same question, not a different one.
 */
export const ORG_PARENT = Symbol.for('@gnldev/durable.orgParent');

/** The unscoped journal behind a `withOrg` view, or undefined if this journal is not a scoped view. */
export function orgParentOf(journal: unknown): Partial<Journal> | undefined {
  return (journal as Record<symbol, Partial<Journal>> | null | undefined)?.[ORG_PARENT];
}

/** The organization a journal is scoped to, if any. */
export function orgScopeOf(journal: unknown): string | undefined {
  const v = (journal as Record<symbol, unknown> | null | undefined)?.[ORG_SCOPE];
  return typeof v === 'string' ? v : undefined;
}

/**
 * One page of `listRunsPaged` over a source that also holds rows the caller may not see.
 *
 * The underlying `listRunsPaged` has NO concept of an organization — keys are prefixed BEFORE reaching
 * it, so its index mixes every organization's runs (and the root's) in ONE keyspace. A single
 * underlying page cannot just be filtered and returned: that under-fills the requested `limit`, or —
 * combined with the underlying `nextCursor` — skips this caller's runs that fell in a page dominated by
 * others (the "filter after slicing" bug the P0.3 filter contract exists to avoid). So this WALKS the
 * source's pages forward, keeping what `keep` maps, until `limit` is reached or the source is
 * exhausted. Its cursor is a cursor of the SOURCE (run-cursor.ts), naming the last source run it
 * read — kept or not — so the next page resumes right after it, whichever way the source orders.
 * Honest cost: a caller holding a small slice of a large shared keyspace pays for walking the rest.
 * Shared by `withOrg` (an organization's runs) and `withRootScope` (the root's).
 */
async function walkRunPages(
  reader: Partial<JournalReader>,
  journal: unknown,
  q: Parameters<NonNullable<JournalReader['listRunsPaged']>>[0],
  keep: (r: RunSummary) => RunSummary | undefined,
): Promise<{ items: RunSummary[]; nextCursor?: string }> {
  const limit = q?.limit ?? 50;
  const chunk = Math.max(limit, 50); // read the underlying (mixed) store in reasonably sized chunks
  let seen = decodeRunCursor(q?.cursor)?.seen ?? 0;
  let cursor = q?.cursor;
  const items: RunSummary[] = [];
  for (;;) {
    const page = await reader.listRunsPaged!.call(journal, { ...q, cursor, limit: chunk });
    for (let i = 0; i < page.items.length; i++) {
      const r = page.items[i]!;
      seen++;
      const mine = keep(r);
      if (!mine) continue;
      items.push(mine);
      if (items.length >= limit) {
        const exhausted = i === page.items.length - 1 && !page.nextCursor;
        const next = page.items[i + 1]?.runId;
        // The source run's creation time places the cursor in the source's own order even once that run
        // and the next are gone (run-cursor.ts); a source that gives none is placed by run, then count.
        const at = typeof r.createdAt === 'number' ? { at: r.createdAt } : {};
        return { items, ...(exhausted ? {} : { nextCursor: encodeRunCursor({ runId: r.runId, ...at, ...(next !== undefined ? { next } : {}), seen }) }) };
      }
    }
    if (!page.nextCursor) return { items }; // underlying store exhausted
    cursor = page.nextCursor;
  }
}

/**
 * One page of `listRunsChangedSince` over a source that also holds rows the caller may not see — the
 * change feed's `walkRunPages`. Walks the source's pages until `limit` rows are kept or the source is
 * caught up (a short page), so "a page shorter than `limit` means caught up" stays true through the
 * view. The cursor names the last SOURCE row read, kept or not: the next page resumes after it, and a
 * window of other organizations' changes is never read twice. Honest cost: the rows the source hands
 * over that are not the caller's — under `withOrg` none on Sqlite and Postgres (the run id range goes
 * down), under `withRootScope` every organization's changes in the window, read and dropped.
 */
async function walkChangePages(
  reader: Partial<JournalReader>,
  journal: unknown,
  cursor: string | undefined,
  opts: Parameters<NonNullable<JournalReader['listRunsChangedSince']>>[1],
  keep: (r: RunChange) => RunChange | undefined,
): Promise<{ items: RunChange[]; nextCursor?: string }> {
  const limit = opts?.limit ?? 200;
  const items: RunChange[] = [];
  let cur = cursor;
  let last: ChangePosition | undefined;
  for (;;) {
    const page = await reader.listRunsChangedSince!.call(journal, cur, { ...opts, limit });
    for (const r of page.items) {
      last = { at: r.updatedAt, runId: r.runId };
      const mine = keep(r);
      if (mine) items.push(mine);
      if (items.length >= limit) return { items, nextCursor: encodeChangeCursor(last) };
    }
    if (page.items.length < limit || !last) return { items, ...(last ? { nextCursor: encodeChangeCursor(last) } : {}) };
    cur = encodeChangeCursor(last);
  }
}

export function withOrg(scopedFrom: Journal, orgId: string): Journal & Partial<JournalReader> {
  // An organization's view of the root scope's view is the organization's view of the root: the root
  // view hides `org:` keys, and every key this view reads is one.
  const journal = rootScopeParentOf(scopedFrom) ?? scopedFrom;
  // Refuse to scope a journal that is ALREADY scoped. Nesting produces `org:acme:org:globex:<key>`:
  // the marker says 'globex' and the data sits inside acme, so acme can list, read and DELETE it —
  // measured, including `acme.deletePrefix('')` sweeping globex's rows. That is the exact opposite of
  // this module's contract ("Organizations CANNOT SEE each other's keys"), and the provider-facing
  // idempotency key would carry only `org:globex:` while the record lives under acme.
  //
  // No first-party code nests (studio and server both wrap the root journal). It became reachable as a
  // PATTERN because a test wrote `withOrg({ ...withOrg(base, 'acme') }, 'globex')` and asserted only
  // that the label had changed. Detecting it costs one line now that the marker is readable, and a
  // caller that wants a different organization should scope the ROOT journal again.
  const already = orgScopeOf(journal);
  if (already !== undefined) {
    throw new Error(
      `@gnldev/durable: this journal is already scoped to organization '${already}' — scoping it again ` +
      `as '${orgId}' would nest the prefixes (org:${already}:org:${orgId}:…), leaving the data inside ` +
      `'${already}' where that organization can read and delete it. Scope the unscoped journal instead.`,
    );
  }
  const prefix = orgPrefix(orgId);
  // The organization's view keeps every guarantee of the store it scopes (each key prefixed), so an
  // organization's run is as exactly-once, as lockable and as erasable as a root one.
  assertJournalGuarantees(journal, 'withOrg');
  // K34: the view holds no key method (no `get`/`put`/`putIfAbsent`/`listKeys`/`deletePrefix`/`putIfMatch`/
  // `applyBatch`): only the clock, the developer's counters and the reads, each the store's bound to the organization
  // over a linked store (below).
  const out: Journal & Partial<JournalReader> = {
    now: () => journal.now(), // time is not an organization's: no prefix
    incrBy: (key, fields) => journal.incrBy(prefix + key, fields),
    getCounters: (key) => journal.getCounters(prefix + key),
  };
  // Enumerable, deliberately — and this used to be `enumerable: false` on the reasoning that a marker
  // for in-process code "must not appear in a spread, a JSON round-trip, or a key listing". Two of
  // those three are free: this is a SYMBOL, and symbols are invisible to JSON.stringify, Object.keys
  // and for-in whatever their enumerability. Only the spread was actually affected — and there,
  // hiding it is the dangerous direction. `{ ...journal, put: log(journal.put) }` is the obvious way
  // to wrap a journal, and with a hidden marker it silently returns an org-scoped journal that no
  // longer reports its org: durable-tool then builds the provider-facing idempotency key WITHOUT the
  // `org:<id>:` part, and two isolated orgs charging the same orderId collide at the provider. That
  // is the money-shaped failure this symbol exists to prevent, reintroduced by the wrapper.
  //
  // Carrying it through a spread cannot produce the opposite mistake: re-wrapping with withOrg
  // defines its own value over the copy, so a journal never keeps a stale org.
  Object.defineProperty(out, ORG_SCOPE, { value: orgId, enumerable: true, configurable: true });
  linkOrgJournal(out, journal, orgId); // B2: the organization's journal carries the store's port bound to the organization
  // Same enumerability, same reason: a wrapper built by spreading this object must keep both markers or
  // it silently becomes a journal that cannot answer where its global documents live.
  Object.defineProperty(out, ORG_PARENT, { value: journal, enumerable: true, configurable: true });
  // P1.6b: `countRunsByStatus` is DELIBERATELY NOT bridged here (unlike every other optional capability
  // above) — it's an ENGINE-LEVEL aggregate over the WHOLE underlying store (e.g. SQL `GROUP BY` on
  // `gnl_runs`), with NO per-organization filter parameter to push the `org:<id>:` prefix into. Bridging
  // it naively would leak EVERY organization's counts into this one's view (a real cross-organization data
  // leak) — so it's left undefined; callers (studio's /metrics) fall back to the already org-safe
  // `listRuns`-based count.
  const reader = journal as unknown as Partial<JournalReader>;
  if (typeof reader.readRun === 'function') {
    out.readRun = async (runId: string): Promise<JournalEntry[]> =>
      (await reader.readRun!.call(journal, prefix + runId)).map((e) => ({
        ...e,
        key: e.key.startsWith(prefix) ? e.key.slice(prefix.length) : e.key,
        runId: e.runId.startsWith(prefix) ? e.runId.slice(prefix.length) : e.runId,
      }));
  }
  if (typeof reader.listRuns === 'function') {
    // listRunsArray, not a direct `.filter`: the underlying reader may hand back a Page (every
    // first-party `storage.runs` does, and that is what the README's quickstart passes as `journal`).
    // Calling `.filter` on it threw, which took the ORG USAGE/quota path down with it.
    out.listRuns = async (): Promise<RunSummary[]> =>
      (await listRunsArray({ listRuns: (q) => (reader.listRuns as (qq?: unknown) => Promise<unknown>).call(journal, q) }))
        .filter((r) => r.runId.startsWith(prefix))
        .map((r) => ({ ...r, runId: r.runId.slice(prefix.length) }));
  }
  // Paged: walked, not filtered per page — see `walkRunPages`.
  if (typeof reader.listRunsPaged === 'function') {
    // The organization's own range of the run id (`runIdPrefix`): Sqlite and Postgres read just that
    // slice of their index, so an organization with few runs on a large store is not answered by
    // walking everyone else's (measured: an empty organization's first page read 4 000 pages of
    // 200 000 root runs, 661 ms). `keep` still decides each row — a journal that ignores the filter
    // stays exact, and only walks.
    out.listRunsPaged = (q) => walkRunPages(reader, journal, { ...q, runIdPrefix: prefix + (q?.runIdPrefix ?? '') }, (r) => (r.runId.startsWith(prefix) ? { ...r, runId: r.runId.slice(prefix.length) } : undefined));
  }
  // The count and the change feed take the organization's range the same way — the prefix goes down,
  // so the store counts and reads only this organization's runs. Unlike `countRunsByStatus` (above),
  // both take a prefix BY CONTRACT, which is what makes bridging them here safe.
  if (typeof reader.countRuns === 'function') {
    out.countRuns = (q) => reader.countRuns!.call(journal, { runIdPrefix: prefix + (q?.runIdPrefix ?? '') });
  }
  if (typeof reader.listRunsChangedSince === 'function') {
    out.listRunsChangedSince = (cursor, opts) => walkChangePages(reader, journal, cursor, { ...opts, runIdPrefix: prefix + (opts?.runIdPrefix ?? '') },
      (r) => (r.runId.startsWith(prefix) ? { ...r, runId: r.runId.slice(prefix.length) } : undefined));
  }
  // H8c (run size statistics): runId is prefixed, the result (entries/bytes) is independent of the
  // organization — returned as-is. If not bridged, retention/budget's stats path would silently disappear in the org view.
  if (typeof reader.readRunStats === 'function') {
    out.readRunStats = (runId: string) => reader.readRunStats!.call(journal, prefix + runId);
  }
  // B18 (6.12 K23): over a linked store the kept members are THE STORE BOUND TO THE ORGANIZATION (the port
  // `linkOrgJournal` gave `out`, `org_id = :o` on every operation): the reads, the counts (`countRunsByStatus`
  // too: the store counts this organization's rows only), the change feed and the developer's counters. No
  // `org:<id>:` key reaches the store, so no other organization's row can be read or counted through this view.
  if (madeKindOf(out) !== undefined) {
    out.readRun = (runId: string) => withStoreEntries(out, runId, []);
    out.readRunStats = (runId: string) => withStoreStats(out, runId, { entries: 0, bytes: 0 });
    out.listRunsPaged = (q) => runPageWithStore(out, q);
    out.listRuns = async (): Promise<RunSummary[]> => listRunsArray({ listRuns: (q) => runPageWithStore(out, q as never) });
    out.countRuns = (q) => countRunsWithStore(out, q);
    out.countRunsByStatus = () => countRunsByStatusWithStore(out);
    out.listRunsChangedSince = (cursor, opts) => runChangesWithStore(out, cursor, opts);
    out.incrBy = (key, fields) => storeIncrBy(out, key, fields);
    out.getCounters = (key) => storeGetCounters(out, key);
  }
  return withBirth(out);
}

/** The journal a `withRootScope` view hides organizations' rows of. */
const ROOT_SCOPE_OF = Symbol.for('@gnldev/durable.rootScopeOf');

/**
 * The journal behind a `withRootScope` view, or undefined if `journal` is not one.
 * @internal — thread-owner.ts probes the raw store under a root view in bounded pages.
 */
export function rootScopeParentOf(journal: unknown): Journal | undefined {
  return (journal as Record<symbol, Journal> | null | undefined)?.[ROOT_SCOPE_OF];
}

/**
 * The ROOT scope's reader: the same journal, with every organization's rows hidden from its reads.
 *
 * ADR-0001: "In the root scope, every organization's rows are hidden." Memory held that from the
 * store's own methods (`MEMORY_PARTITION`); runs did not. An organization's run sits physically in the
 * root journal as `org:<id>:<runId>`, and the root scope read through the raw journal — so Studio's and
 * the REST API's `GET /runs` at the root listed `org:acme:r-acme`, and `GET /runs/org:acme:r-acme`
 * returned acme's journal (measured: the model's answer, the prompt). This is the one owner of that
 * rule for runs; a door hands it out wherever it serves the root scope.
 *
 * READS ONLY. Every read of the Journal port answers as if no `org:` key existed (`isOrganizationKey`) — the
 * reads by key derived from that one rule (journal-view.ts `hidingView`, which also refuses a method the
 * port does not have), the reads by run (`readRun`, `listRuns`, `countRuns` …) answered below;
 * `countRunsByStatus` answers only while no organization holds a row — it counts every organization's
 * runs and takes no filter — and otherwise resolves `undefined` (a caller falls back to `listRuns`, as
 * it does under `withOrg`). Writes pass through unchanged: a
 * root caller cannot name an `org:` run in the first place (`assertRunId`), and root management that is
 * DEFINED over every organization — a retention sweep, a platform admin's purge — takes the raw journal
 * on purpose.
 *
 * THE WAY THROUGH, for an operator who must read an organization's runs: that organization's scope.
 * `withOrg(view, orgId)` scopes the journal underneath (it does not stack on the hiding), and a door
 * serves it to a platform admin who names the organization (`x-gnl-org`).
 */
export function withRootScope<J extends Partial<Journal> & Partial<JournalReader>>(journal: J): J {
  if (rootScopeParentOf(journal) !== undefined) return journal;
  const org = orgScopeOf(journal);
  if (org !== undefined) {
    throw new Error(`@gnldev/durable: withRootScope was handed organization '${org}''s journal. It hides organizations' rows from the ROOT journal; an organization's view already holds only its own.`);
  }
  const j = journal as Partial<Journal> & Partial<JournalReader>;
  const hidden = isOrganizationKey;
  // Every read by key follows `hidden` (journal-view.ts); the reads by run are this scope's own answers.
  // The root scope offers the birth (run-identity.ts `withBirth`) through its own view.
  const view: J = hidingView(journal, {
    hides: hidden,
    hidesPrefix: hidden,
    marks: { [ROOT_SCOPE_OF]: journal, ...linkMarkOf(journal), beginRun: (runId: string, ctx?: Parameters<typeof beginRunIn>[2]) => beginRunIn(view as unknown as Journal, runId, ctx) },
    runs: {
      readRun: j.readRun && (async (runId: string) => (hidden(runId) ? [] : j.readRun!(runId))),
      readRunStats: j.readRunStats && (async (runId: string) => (hidden(runId) ? { entries: 0, bytes: 0 } : j.readRunStats!(runId))),
      listRuns: j.listRuns && (async () =>
        (await listRunsArray({ listRuns: (q) => (j.listRuns as (qq?: unknown) => Promise<unknown>).call(journal, q) }))
          .filter((r) => !hidden(r.runId))),
      listRunsPaged: j.listRunsPaged
        && ((q?: Parameters<NonNullable<JournalReader['listRunsPaged']>>[0]) => walkRunPages(j, journal, q, (r) => (hidden(r.runId) ? undefined : r))),
      // THE ROOT'S COUNTS AND FEED ARE THE STORE'S ROOT SCOPE (ADR-0001: the root view hides organizations): read
      // through this view's own port, bound to the root (`org_id = ''`, linkRootView), so no organization's run is
      // counted or fed, whatever the journal's keys say. A prefix inside the organizations' space names nothing here.
      // A source with no store port is refused there (StorePortMissingError), as every store read through it is.
      countRuns: j.countRuns && (async (q?: { runIdPrefix?: string }) => (hidden(q?.runIdPrefix ?? '') ? 0 : countRunsWithStore(view, q))),
      listRunsChangedSince: j.listRunsChangedSince
        && (async (cursor?: string, o?: Parameters<NonNullable<JournalReader['listRunsChangedSince']>>[1]) =>
          (hidden(o?.runIdPrefix ?? '') ? { items: [] } : runChangesWithStore(view, cursor, o))),
      countRunsByStatus: j.countRunsByStatus && (() => countRunsByStatusWithStore(view)),
    },
  });
  linkRootView(view, journal); // B2: the root's view carries the store's port bound to the root ('')
  return view;
}

