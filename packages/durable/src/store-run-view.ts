// WHAT THE STORE HOLDS ABOUT A RUN THAT THE JOURNAL NO LONGER DOES. A call-mode call's record, its question and the run's
// admission row (its agent, its parent) live in the store (call-row.ts, store/admission); a storage adapter's run LISTING
// and run READING derive from the journal's keys, so they would miss them. This is the one place that joins the two:
// the listing's summary is the journal's with the store's agent, parent and "suspended" put over what the journal left
// out, and a run's entries are the journal's with the store's call-mode 'tool' entries among them.
//
// A run the journal knows and the store does not (an older run, a windowed call's run) is read from the journal alone.
// A run's own records (its input, memory context, whether it is recorded) live only on the store: a journal with no
// store port is refused there by name (StorePortMissingError), never answered "no such run". Only the
// joins an adapter makes over its own rows (`withStoreFacts`, `withStoreEntries`, `withStoreStats`) read a port-less
// journal's rows as they are. Nothing is written here.
import type { JournalEntry, RunStatus, RunSummary } from './contract/journal.js';
import { StorePortMissingError } from './store/errors.js';
import { scopeOf, type StoreScope } from './store-scope.js';
import { ORG_KEY_PREFIX, orgPrefix, parseOrganizationKey } from './organization.js';
import type { RunChange, RunListQuery } from './journal.js';
import type { Across, RunSummaryRead } from './store/reads/types.js';
import { decodeChangeCursor, decodeRunCursor, encodeChangeCursor, encodeRunCursor } from './run-cursor.js';
import { orgView } from './store/views.js';
import type { OwnerRecord, RunOwner } from './run-identity.js';
export { journalStatusQuery } from './run-cursor.js';

/** The store scope of `journal`, or undefined for a journal that has no port (it holds no call rows to join). */
async function scopeIfAny(journal: object, where: string): Promise<StoreScope | undefined> {
  try { return await scopeOf(journal, where); } catch (e) { if (e instanceof StorePortMissingError) return undefined; throw e; }
}

const orgViews = new WeakMap<object, Map<string, object>>();

/**
 * The store scope a run is read in, and its id there. An organization's view of a root journal names the run by its
 * key in the root's keyspace (`org:<o>:<runId>`, organization.ts `withOrg`): the store holds it under organization
 * `o` as `<runId>`, so it is read through the organization's view of the same store.
 */
async function scopeOfRun(journal: object, runId: string, where: string): Promise<{ s: StoreScope; runId: string }> {
  // A journal with no port is refused (StorePortMissingError): its "no record" would read as "no such run".
  const s = await scopeOf(journal, where);
  const o = s.at.orgId === '' ? parseOrganizationKey(runId) : undefined;
  if (!o) return { s, runId };
  return { s: await scopeOf(orgViewOf(journal, o.orgId), where), runId: o.rest };
}

/**
 * `scopeOfRun`, or undefined for a journal with no port: only for the JOINS an adapter's own listing and reading make
 * (`withStoreFacts`, `withStoreEntries`, `withStoreStats`), which read a port-less journal's rows as they are.
 */
async function scopeOfRunIfAny(journal: object, runId: string, where: string): Promise<{ s: StoreScope; runId: string } | undefined> {
  return (await scopeIfAny(journal, where)) ? scopeOfRun(journal, runId, where) : undefined;
}

/** Organization `orgId`'s view of `journal`'s store, one per journal and organization. */
function orgViewOf(journal: object, orgId: string): object {
  let views = orgViews.get(journal);
  if (!views) orgViews.set(journal, (views = new Map()));
  let v = views.get(orgId);
  if (!v) views.set(orgId, (v = orgView(journal, orgId)));
  return v;
}

/**
 * The model step payloads of many runs, by the journal's run id: one store read per organization the ids fall in (a
 * page of ids per statement), as `readRun` gives each run's model entries. A run the view does not reach, or with no
 * model step, has none. A journal with no store port is refused (StorePortMissingError).
 */
export async function storeModelSteps(journal: object, runIds: readonly string[]): Promise<Map<string, unknown[]>> {
  const out = new Map<string, unknown[]>();
  const groups = new Map<StoreScope, Array<{ id: string; at: string }>>();
  for (const id of runIds) {
    const r = await scopeOfRun(journal, id, 'storeModelSteps');
    let g = groups.get(r.s);
    if (!g) groups.set(r.s, (g = []));
    g.push({ id, at: r.runId });
  }
  for (const [s, ids] of groups) {
    const back = new Map(ids.map((x) => [x.at, x.id]));
    for (const row of await s.store.steps.readModelSteps({ ...s.at, runIds: ids.map((x) => x.at) })) {
      const id = back.get(row.runId);
      if (id === undefined) continue;
      let l = out.get(id);
      if (!l) out.set(id, (l = []));
      l.push(row.value);
    }
  }
  return out;
}

/**
 * The run's frozen input record, read from the store (its `runs` and `run_details` rows, rebuilt in the old `:input`
 * shape: `prompt`/`messages`/`system`, `threadId`, `resourceId`, `agent`, `parentRunId`, `workKey`, `workScope`,
 * `actor`, `at`, ...), through whatever view the journal is (a root journal names an organization's run
 * `org:<o>:<runId>`). `undefined` when the run has no row or is not the view's; a journal with no store port is refused
 * (StorePortMissingError). A run
 * admitted but not yet frozen answers its identity without `prompt`/`messages`/`system`.
 */
export async function readRunInput(journal: object, runId: string): Promise<OwnerRecord | undefined> {
  const at = await scopeOfRun(journal, runId, 'readRunInput');
  return (await at.s.store.reads.readRunRecord({ ...at.s.at, runId: at.runId })) as OwnerRecord | undefined;
}

/**
 * What the run's record says of its answer, through the journal's view: how the run ended (`runs.outcome`; `running` until
 * it has), and the text it returned when an output processor changed the model's (`run_details.output`). A journal with no
 * store port is refused. @internal — engine plumbing shared with the GNL chat door.
 */
export async function readRunAnswer(journal: object, runId: string): Promise<{ status?: string; processedText?: string }> {
  const at = await scopeOfRun(journal, runId, 'readRunAnswer');
  const [outcome, processedText] = await Promise.all([
    at.s.store.reads.readRunOutcome({ ...at.s.at, runId: at.runId }), at.s.store.reads.readRunOutput({ ...at.s.at, runId: at.runId }),
  ]);
  return { ...(outcome ? { status: outcome.status } : {}), ...(processedText !== undefined ? { processedText } : {}) };
}

/**
 * The run's memory context as frozen with its input (`run_details.memory_layout`, today's `:memctx` whole: recall
 * hits, recent window, observations, working memory, the layout), through the journal's view; `undefined` when the
 * run has no row, is not the view's, or froze no memory context; a journal with no store port is refused.
 */
export async function readRunMemoryContext(journal: object, runId: string): Promise<unknown> {
  const at = await scopeOfRun(journal, runId, 'readRunMemoryContext');
  return (await at.s.store.admission.readFrozenRequest({ ...at.s.at, runId: at.runId }))?.memoryLayout;
}

/**
 * The swept run's tombstone (run-tombstone.ts), the store's `swept` row (`owners.readRunTombstone`), through whatever view
 * the journal is (a root journal names an organization's run `org:<o>:<runId>`); `undefined` when there is none or it
 * is `erased`. A journal with no store port is refused (StorePortMissingError).
 */
export async function readStoreRunTombstone(journal: object, runId: string): Promise<{ at: number; workKeyHash?: string; workScope?: 'resource' | 'org' } | undefined> {
  const at = await scopeOfRun(journal, runId, 'readRunTombstone');
  return (await at.s.store.owners.readRunTombstone({ ...at.s.at, runId: at.runId })) as { at: number; workKeyHash?: string; workScope?: 'resource' | 'org' } | undefined;
}

/**
 * THE ERASURE FENCE's read (erasure-fence.ts): whether the store holds an `erased` tombstone of `runId` in the run's own
 * organization (`owners.readRunErased`, a plain read: no transaction, no write lock), through whatever view the journal is (a root journal names an organization's run
 * `org:<o>:<runId>`). A `swept` row answers false: retention's deletions write no fence. A journal with no store port is
 * refused (StorePortMissingError): "no tombstone" from a journal that cannot hold one would read as "not deleted".
 */
export async function storeRunErased(journal: object, runId: string): Promise<boolean> {
  const at = await scopeOfRun(journal, runId, 'the erasure fence');
  return at.s.store.owners.readRunErased({ ...at.s.at, runId: at.runId });
}

/**
 * A run deleted THROUGH its lineage (its parent's `erased` tombstone) erased by the store as a deletion erases it: its
 * rows, whatever its attempt wrote, and its own `erased` tombstone, in one transaction (`cancel.eraseRuns`, never
 * refused by a hold: the attempt settling it is the holder). A run the store no longer holds gets its tombstone alone,
 * so every other reader refuses it by its own id. A journal with no store port is refused.
 */
export async function eraseRunOnStore(journal: object, runId: string): Promise<void> {
  const at = await scopeOfRun(journal, runId, 'the erasure fence');
  const gone = await at.s.store.cancel.eraseRuns({ ...at.s.at, runIds: [at.runId] });
  if (gone.includes(at.runId)) return;
  if (await at.s.store.owners.readRunErased({ ...at.s.at, runId: at.runId })) return;
  await at.s.store.owners.writeTombstone({ ...at.s.at, runId: at.runId, kind: 'erased' });
}

/** `reads.isRealRun` (the run's row exists through the view AND `owner_recorded`); a journal with no store port is refused. */
export async function storeIsRealRun(journal: object, runId: string): Promise<boolean> {
  const at = await scopeOfRun(journal, runId, 'isRealRun');
  return at.s.store.reads.isRealRun({ ...at.s.at, runId: at.runId });
}

/**
 * Whether the store records the run (`reads.isRunRecorded`: its row exists through the view and it has an owner
 * record, details or an outcome), for a reader handed any journal. A journal with no store port is refused.
 */
export async function storeIsRunRecorded(journal: object, runId: string): Promise<boolean> {
  const at = await scopeOfRun(journal, runId, 'isRunRecorded');
  return at.s.store.reads.isRunRecorded({ ...at.s.at, runId: at.runId });
}

/**
 * Whose a run is, by the store, for a reader handed any journal (a root journal names an organization's run
 * `org:<o>:<runId>`, read through the organization's view as `scopeOfRun` does). A journal with no store port
 * cannot say: `unreadable`, never `missing` — a view that asks fails closed on it.
 */
export async function storeRunOwnerOf(journal: object, runId: string): Promise<RunOwner> {
  let at;
  try { at = await scopeOfRun(journal, runId, 'storeRunOwnerOf'); } catch (error) { return { state: 'unreadable', error }; }
  return at.s.store.admission.runOwnerOf({ ...at.s.at, runId: at.runId });
}

/**
 * `runs` with the store's agent, parent and "suspended" over what the journal's summary lacks. The journal's own values
 * stand where it has them (an older run's `:input`); the store's 'suspended' only turns a 'running' run, since the journal
 * already says canceled, failed and completed, and a run's row in the store does not yet carry those.
 */
export async function withStoreFacts(journal: object, runs: RunSummary[]): Promise<RunSummary[]> {
  if (runs.length === 0) return runs;
  if (!(await scopeIfAny(journal, 'withStoreFacts'))) return runs;
  // ONE read for the page per organization it names (a root journal's page holds `org:<o>:` keys), joined by id.
  const groups = new Map<StoreScope, Map<string, string>>();
  for (const r of runs) {
    const at = await scopeOfRun(journal, r.runId, 'withStoreFacts');
    const ids = groups.get(at.s) ?? new Map<string, string>();
    ids.set(at.runId, r.runId);
    groups.set(at.s, ids);
  }
  const rows = new Map<string, Awaited<ReturnType<StoreScope['store']['reads']['runsByIds']>>[number]>();
  for (const [sc, ids] of groups) {
    for (const x of await sc.store.reads.runsByIds({ ...sc.at, runIds: [...ids.keys()] })) rows.set(ids.get(x.runId)!, x);
  }
  return runs.map((r) => {
    const row = rows.get(r.runId);
    return !row ? { ...r, modelSteps: 0 } : {
      ...r,
      ...(r.agent === undefined && row.agent !== undefined ? { agent: row.agent } : {}),
      ...(r.parentRunId === undefined && row.parentRunId !== undefined ? { parentRunId: row.parentRunId } : {}),
      ...(row.waitingChildren !== undefined ? { waitingChildren: row.waitingChildren } : {}),
      ...(r.status === 'running' && row.status === 'suspended' ? { status: 'suspended' as RunStatus } : {}),
      // The run's model steps are the store's (`model_steps`): a 0.18 store's are moved there by `gnl upgrade`.
      modelSteps: row.modelSteps,
      // A call-mode call is the store's row (counted there); a windowed call is still a journal record (until S4).
      toolCalls: r.toolCalls + row.toolCalls,
    };
  });
}

/** The step of a model entry `<runId>:model:<n>`, or undefined. */
function stepOfModel(e: JournalEntry): number | undefined {
  if (e.kind !== 'model') return undefined;
  const n = Number(e.key.slice(e.key.lastIndexOf(':model:') + ':model:'.length));
  return Number.isSafeInteger(n) ? n : undefined;
}

/** The step that asked for a tool entry's call: the id carries it (`<id>.gnl-<run>-<step>-<n>`), else undefined. */
function askedBy(e: JournalEntry): number | undefined {
  if (e.kind !== 'tool') return undefined;
  const callId = e.key.slice(e.key.lastIndexOf(':tool:') + ':tool:'.length);
  const step = /\.gnl-[0-9a-z]{8}-(\d+)-\d+(?:~q\d+)?$/.exec(callId)?.[1];
  return step === undefined ? undefined : Number(step);
}

/** Each entry of one source's list with the step it belongs to: its own (a model step), the asking one, else the last before it. */
function anchored(list: readonly JournalEntry[]): { e: JournalEntry; step: number; model: boolean }[] {
  let last = -1;
  return list.map((e) => {
    const own = stepOfModel(e);
    if (own !== undefined) { last = own; return { e, step: own, model: true }; }
    return { e, step: askedBy(e) ?? last, model: false };
  });
}

/**
 * A run's replay snapshot from the store (`journal.ts loadReplayCache`): its size (`reads.readRunStats`) and its entries
 * (`reads.readRun`: `steps.readRun` through the port's view, keyed as the journal names them). A journal with no store port is refused.
 */
export async function storeRunReplay(journal: object, runId: string): Promise<{ stats: () => Promise<{ entries: number; bytes: number }>; entries: () => Promise<Array<{ key: string; value: unknown }>> }> {
  const at = await scopeOfRun(journal, runId, 'loadReplayCache');
  const rename = (key: string) => (at.runId === runId ? key : runId + key.slice(at.runId.length));
  return {
    stats: () => at.s.store.reads.readRunStats({ ...at.s.at, runId: at.runId }),
    entries: async () => (await at.s.store.reads.readRun({ ...at.s.at, runId: at.runId })).map((e) => ({ key: rename(e.key), value: e.value })),
  };
}

/**
 * A run's entries: the store's (its model steps and call-mode calls, in THE RUN'S ENTRY ORDER, `ord`) with the
 * journal's that are not a model step (a windowed call's records) put in. With nothing else in the journal, the
 * store's order as it is. Else by step: each model step, then what it asked for — the two sources' entries of one step
 * merged by their write time, each source's own order kept. A key the journal holds is not added twice. `seq` is
 * renumbered over the joined list.
 */
export async function withStoreEntries(journal: object, runId: string, entries: JournalEntry[]): Promise<JournalEntry[]> {
  const at = await scopeOfRunIfAny(journal, runId, 'withStoreEntries');
  if (!at) return entries;
  const { s } = at;
  // A run's model steps are the store's only (a 0.18 store's journal keys are moved there by `gnl upgrade`).
  entries = entries.filter((e) => e.kind !== 'model');
  const held = new Set(entries.map((e) => e.key));
  const stored: JournalEntry[] = (await s.store.reads.readRun({ ...s.at, runId: at.runId }))
    // The store names its entries by its own run id: an organization's are put back in the journal's keyspace.
    .map((e) => (at.runId === runId ? e : { ...e, key: runId + e.key.slice(at.runId.length) })).filter((e) => !held.has(e.key))
    .map((e) => ({ key: e.key, runId, kind: e.kind, value: e.value, seq: 0, ...(e.ts !== undefined ? { ts: e.ts } : {}) }));
  if (stored.length === 0) return entries.map((e, seq) => ({ ...e, seq }));
  if (entries.length === 0) return stored.map((e, seq) => ({ ...e, seq }));
  type Group = { models: JournalEntry[]; journal: JournalEntry[]; store: JournalEntry[] };
  const groups = new Map<number, Group>();
  const groupOf = (n: number) => { let g = groups.get(n); if (!g) groups.set(n, (g = { models: [], journal: [], store: [] })); return g; };
  for (const x of anchored(entries)) (x.model ? groupOf(x.step).models : groupOf(x.step).journal).push(x.e);
  for (const x of anchored(stored)) (x.model ? groupOf(x.step).models : groupOf(x.step).store).push(x.e);
  const out: JournalEntry[] = [];
  for (const n of [...groups.keys()].sort((a, b) => a - b)) {
    const g = groups.get(n)!;
    out.push(...g.models);
    let i = 0;
    let j = 0;
    while (i < g.journal.length || j < g.store.length) {
      const a = g.journal[i];
      const b = g.store[j];
      if (b === undefined || (a !== undefined && (a.ts ?? 0) <= (b.ts ?? 0))) { out.push(a!); i++; } else { out.push(b); j++; }
    }
  }
  return out.map((e, seq) => ({ ...e, seq }));
}

/**
 * A run's statistics (`readRunStats`, the replay snapshot's size guard): the journal's rows with the store's (its model
 * steps and call-mode calls, "read a run"'s rows), so the guard measures what a resume will load.
 */
export async function withStoreStats(journal: object, runId: string, stats: { entries: number; bytes: number }): Promise<{ entries: number; bytes: number }> {
  const at = await scopeOfRunIfAny(journal, runId, 'withStoreStats');
  if (!at) return stats;
  const st = await at.s.store.reads.readRunStats({ ...at.s.at, runId: at.runId });
  return { entries: stats.entries + st.entries, bytes: stats.bytes + st.bytes };
}

// ── THE RUN LIST ─────────────────────────────────────────────────────────────────────────────────────────────────────
// The store's alone (B5-S2: a run's ending, its status, is the store's): one keyset read of the store per chunk, with
// the caller's filters (its person, its thread, its status, its agent, its work key, top-level only). A person and a
// thread are an organization's: on the raw root journal the root scope's, under `org:<o>:` organization o's; the raw
// root journal's list spans every organization. The cursor is run-cursor.ts's (`r1:`); the store places the next page
// by the cursor's run.

type RunTarget = { readonly s: StoreScope; readonly add: string; readonly idPrefix?: string; readonly across?: undefined } | { readonly s: StoreScope; readonly across: Across };

/** Where a run list reads the store: an organization-scoped relation (`relation`), or the whole list. */
async function runTarget(journal: object, runIdPrefix: string | undefined, relation: boolean): Promise<RunTarget> {
  const s = await scopeOf(journal, 'listRunsPaged');
  const p = runIdPrefix ?? '';
  if (s.at.orgId === undefined) return { s, add: '', ...(p ? { idPrefix: p } : {}) }; // a port bound to its scope
  const o = parseOrganizationKey(p);
  if (o) return { s: await scopeOf(orgViewOf(journal, o.orgId), 'listRunsPaged'), add: orgPrefix(o.orgId), ...(o.rest ? { idPrefix: o.rest } : {}) };
  if (!relation) {
    if (p.startsWith(ORG_KEY_PREFIX)) return { s, across: { root: false, orgs: p.slice(ORG_KEY_PREFIX.length) || true } };
    if (ORG_KEY_PREFIX.startsWith(p)) return { s, across: { root: p || true, orgs: true } };
  }
  return { s, add: '', ...(p ? { idPrefix: p } : {}) };
}

function targetInput(t: RunTarget): Record<string, unknown> {
  if (t.across) return { via: t.s.at.via, across: t.across };
  return { ...t.s.at, ...(t.idPrefix ? { runIdPrefix: t.idPrefix } : {}) };
}
const journalIdOf = (t: RunTarget, r: { runId: string; orgId?: string }): string => (t.across ? (r.orgId ? orgPrefix(r.orgId) + r.runId : r.runId) : t.add + r.runId);
function storeIdOf(t: RunTarget, id: string): { runId: string; orgId?: string } {
  if (t.across) { const o = parseOrganizationKey(id); return o ? { runId: o.rest, orgId: o.orgId } : { runId: id, orgId: '' }; }
  return { runId: id.startsWith(t.add) ? id.slice(t.add.length) : id };
}
function summaryIn(t: RunTarget, r: RunSummaryRead): RunSummary {
  const { orgId: _orgId, ...rest } = r;
  return { ...rest, runId: journalIdOf(t, r) };
}
const pick = (q: RunListQuery | undefined, keys: readonly (keyof RunListQuery)[]): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (q?.[k] !== undefined) out[k] = q[k];
  return out;
};
const statusOk = (r: RunSummary, q: RunListQuery | undefined) => (q?.status === undefined || r.status === q.status) && (q?.statuses === undefined || q.statuses.includes(r.status));

/** One page of a run list (`RunJournal.listRuns(q)`, `listRunsPaged(q)`): see THE RUN LIST above. */
export async function runPageWithStore(journal: object, q: RunListQuery | undefined): Promise<{ items: RunSummary[]; nextCursor?: string }> {
  const limit = q?.limit ?? 50;
  const desc = q?.order === 'desc';
  const relation = !!(q?.resourceId || q?.threadId);
  const pos = decodeRunCursor(q?.cursor);
  const t = await runTarget(journal, q?.runIdPrefix, relation);
  const chunk = Math.max(limit + 1, 50);
  const reads = t.s.store.reads;
  const base = { ...targetInput(t), ...(desc ? { order: 'desc' } : {}), limit: chunk };
  const filters = pick(q, ['resourceId', 'threadId', 'status', 'statuses', 'agent', 'workKey', 'topLevel']);
  const out: RunSummary[] = [];
  let cursor: string | undefined;
  let after: Record<string, unknown> | undefined = pos && {
    ...storeIdOf(t, pos.runId), seen: pos.seen, ...(pos.at !== undefined ? { atMs: pos.at } : {}), ...(pos.next !== undefined ? { next: storeIdOf(t, pos.next) } : {}),
  };
  for (;;) {
    const page = await reads.listRuns({ ...base, ...filters, ...(cursor ? { cursor } : after ? { after } : {}) } as never);
    for (const r of page.items.map((x) => summaryIn(t, x))) {
      if (statusOk(r, q)) out.push(r);
      if (out.length > limit) break;
    }
    if (out.length > limit || !page.nextCursor) break;
    cursor = page.nextCursor;
    after = undefined;
  }
  const items = out.slice(0, limit);
  const last = items[items.length - 1];
  const following = out[limit];
  return {
    items,
    ...(following && last ? { nextCursor: encodeRunCursor({ runId: last.runId, ...(last.createdAt !== undefined ? { at: last.createdAt } : {}), next: following.runId, seen: (pos?.seen ?? 0) + items.length }) } : {}),
  };
}

// ── THE RUN COUNTS AND THE CHANGE FEED ───────────────────────────────────────────────────────────────────────────────
// The store's alone, as the list is: `countRuns`, `countRunsByStatus` and `listRunsChangedSince` of a storage adapter
// read the store's rows in the same scopes the list reads (runTarget), so a count and a feed hold exactly the runs the
// list hands out. Each is one engine read (a COUNT, the counters, one page of the change index): never the listing.

/** `countRuns(q?)`: the runs `listRuns()` holds under the prefix, counted by the store. */
export async function countRunsWithStore(journal: object, q?: { runIdPrefix?: string }): Promise<number> {
  const t = await runTarget(journal, q?.runIdPrefix, false);
  return t.s.store.reads.countRuns(targetInput(t) as never);
}

/** `countRunsByStatus()`: the store's counters by status; the raw root journal's span every organization, as its list does. */
export async function countRunsByStatusWithStore(journal: object): Promise<Record<string, number>> {
  const s = await scopeOf(journal, 'countRunsByStatus');
  return s.store.reads.countRunsByStatus((s.at.orgId === undefined ? { ...s.at } : { via: s.at.via, across: true }) as never);
}

/**
 * `listRunsChangedSince(cursor?, opts?)`: one page of the store's change feed in `(updated_at, run_id)` order. The
 * cursor is run-cursor.ts's change cursor (`c1:`), the last run handed out and its change time: the store continues
 * after that run's change.
 */
export async function runChangesWithStore(journal: object, cursor: string | undefined, opts?: { limit?: number; since?: number; runIdPrefix?: string }): Promise<{ items: RunChange[]; nextCursor?: string }> {
  const pos = decodeChangeCursor(cursor);
  const t = await runTarget(journal, opts?.runIdPrefix, false);
  const after = pos && { ...storeIdOf(t, pos.runId), atMs: pos.at };
  const page = await t.s.store.reads.listRunsChangedSince({
    ...targetInput(t), ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
    ...(after ? { after } : opts?.since !== undefined ? { since: opts.since } : {}),
  } as never);
  const items: RunChange[] = page.items.map((x) => ({ ...summaryIn(t, x), updatedAt: x.updatedAt }));
  const last = items[items.length - 1];
  return { items, ...(last ? { nextCursor: encodeChangeCursor({ at: last.updatedAt, runId: last.runId }) } : {}) };
}
