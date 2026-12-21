// THE RESTRICTION a bound port carries (design §9f item 1, THE VIEWS and THE COMPOSITION RULE): DATA, not code
// wrapped around a port. A view is a stack of LAYERS over the raw store (NONE): ROOT (`withRootScope`),
// ORGANIZATION (`withOrg`, `withOrgStorage`), PERSON (`withSubjectJournal`). A store operation turns the stack
// into what it needs: the WHERE clause (or MongoDB filter) of a read, the organization a write lands in,
// whether it may decide, whether it serves the counts and the feed, and a developer counter's answer.
//
// What each layer means for the operations, from the view table's last column:
//   - ORGANIZATION o: `org_id = :o` on every operation (reads, writes, counters, the run-wide reads).
//   - ROOT: `org_id = ''` on every operation, writes included.
//   - PERSON s: reads only through the person's runs (`runs.owner_kind = 'user' AND runs.subject_id = :s`,
//     under the organization of the layers below); with `root: true` the read binding `''` too. Writes, and
//     `incrBy`, go to the parent's organization, unfiltered by the person. The counts and the feed are not
//     served. An operation that DECIDES refuses it.
// Two read bindings of different organizations intersect to nothing readable; two persons both apply.

/** One restriction of a stack. */
export type Layer =
  | { readonly kind: 'root' }
  | { readonly kind: 'org'; readonly orgId: string }
  | { readonly kind: 'person'; readonly subject: string; readonly root: boolean };

/** A bound port's restriction: its layers, innermost first. No layers is NONE (the raw store). */
export interface Restriction {
  readonly layers: readonly Layer[];
}

export const NONE: Restriction = Object.freeze({ layers: Object.freeze([]) as readonly Layer[] });

export function restriction(layers: readonly Layer[]): Restriction {
  return Object.freeze({ layers: Object.freeze(layers.map((l) => Object.freeze({ ...l }))) as readonly Layer[] });
}

/** The stack's shape, innermost first, joined by `>` (`none`, `org`, `root>person`, `person>org`, …). */
export function shapeOf(r: Restriction): string {
  return r.layers.length === 0 ? 'none' : r.layers.map((l) => l.kind).join('>');
}

/** A readable description of a restriction, for a refusal's message. */
export function describeRestriction(r: Restriction): string {
  if (r.layers.length === 0) return 'the raw store';
  return r.layers.map((l) => (l.kind === 'root' ? 'the root scope' : l.kind === 'org' ? `organization '${l.orgId}'` : `the end user '${l.subject}'${l.root ? ' (root)' : ''}`)).reverse().join(' over ');
}

// ── reads ────────────────────────────────────────────────────────────────────────────────────────────

/** Which organization a read reaches: any (NONE), one, or none at all (two bindings that disagree). */
export type ReadOrg = { readonly kind: 'any' } | { readonly kind: 'org'; readonly orgId: string } | { readonly kind: 'nothing' };

/** What a read may see: the organization binding, and the persons whose runs every row must be reached through. */
export interface ReadScope {
  readonly org: ReadOrg;
  /** Each a person predicate (`owner_kind = 'user' AND subject_id = :s`); all of them hold. Empty: no person filter. */
  readonly persons: readonly string[];
}

export function readScope(r: Restriction): ReadScope {
  const orgs = new Set<string>();
  const persons: string[] = [];
  for (const l of r.layers) {
    if (l.kind === 'root') orgs.add('');
    else if (l.kind === 'org') orgs.add(l.orgId);
    else { persons.push(l.subject); if (l.root) orgs.add(''); }
  }
  const org: ReadOrg = orgs.size === 0 ? { kind: 'any' } : orgs.size === 1 ? { kind: 'org', orgId: [...orgs][0]! } : { kind: 'nothing' };
  return { org, persons };
}

/** Whether a row of organization `orgId` is within the read binding (the person predicate aside). */
export function orgReadable(r: Restriction, orgId: string): boolean {
  const o = readScope(r).org;
  return o.kind === 'any' || (o.kind === 'org' && o.orgId === orgId);
}

/** Whether a run row is readable: the organization binding, and every person predicate. */
export function runReadable(r: Restriction, run: { readonly orgId: string; readonly ownerKind: string; readonly subjectId: string | null }): boolean {
  const s = readScope(r);
  if (!orgReadable(r, run.orgId)) return false;
  return s.persons.every((p) => run.ownerKind === 'user' && run.subjectId === p);
}

/** The columns a SQL read filter names. `run` is set when the table's rows are reached through a run. */
export interface SqlReadColumns {
  /** The row's organization column, qualified (`t.org_id`). */
  readonly org: string;
  /**
   * The runs a person predicate is tested on. For the runs table itself: its own `owner_kind` and `subject_id`.
   * For a table under a run: the run's key columns and the runs table, so the row is reached through its run.
   */
  readonly run:
    | { readonly self: { readonly ownerKind: string; readonly subjectId: string } }
    | { readonly through: { readonly runsTable: string; readonly runId: string } };
}

/** A WHERE clause with `$n` placeholders from `firstParam`, and its parameters in order. */
export interface SqlFilter { readonly sql: string; readonly params: readonly unknown[] }

/** The WHERE clause of a read under `r` (`1 = 1` for NONE, `1 = 0` when nothing is readable). */
export function sqlReadFilter(r: Restriction, cols: SqlReadColumns, firstParam = 1): SqlFilter {
  const s = readScope(r);
  if (s.org.kind === 'nothing') return { sql: '1 = 0', params: [] };
  const parts: string[] = [];
  const params: unknown[] = [];
  const p = (v: unknown) => { params.push(v); return `$${firstParam + params.length - 1}`; };
  if (s.org.kind === 'org') parts.push(`${cols.org} = ${p(s.org.orgId)}`);
  if (s.persons.length) {
    if ('self' in cols.run) {
      for (const person of s.persons) parts.push(`${cols.run.self.ownerKind} = 'user' AND ${cols.run.self.subjectId} = ${p(person)}`);
    } else {
      const { runsTable, runId } = cols.run.through;
      const preds = s.persons.map((person) => `pr.owner_kind = 'user' AND pr.subject_id = ${p(person)}`).join(' AND ');
      parts.push(`EXISTS (SELECT 1 FROM ${runsTable} pr WHERE pr.org_id = ${cols.org} AND pr.run_id = ${runId} AND ${preds})`);
    }
  }
  return { sql: parts.length ? parts.join(' AND ') : '1 = 1', params };
}

/** The MongoDB filter of a read of the runs collection under `r`. */
export function mongoRunReadFilter(r: Restriction): Record<string, unknown> {
  const s = readScope(r);
  if (s.org.kind === 'nothing') return { $expr: { $eq: [0, 1] } };
  const f: Record<string, unknown> = {};
  if (s.org.kind === 'org') f.org_id = s.org.orgId;
  if (s.persons.length) {
    f.owner_kind = 'user';
    if (s.persons.length === 1) f.subject_id = s.persons[0];
    else f.$and = s.persons.map((p) => ({ subject_id: p }));
  }
  return f;
}

// ── writes, decisions, the counts ────────────────────────────────────────────────────────────────────

/** The organization a write lands in: bound by the view, or unbound (the raw store: the operation names it). */
export type WriteOrg = { readonly kind: 'unbound' } | { readonly kind: 'bound'; readonly orgId: string };

/** Writes go to the parent's organization, unfiltered by a person (the person layer binds no write). */
export function writeOrg(r: Restriction): WriteOrg {
  let bound: string | undefined;
  for (const l of r.layers) {
    if (l.kind === 'root') bound = '';
    else if (l.kind === 'org') bound = l.orgId;
  }
  return bound === undefined ? { kind: 'unbound' } : { kind: 'bound', orgId: bound };
}

/** Whether the port carries a person binding (then an operation that decides refuses it). */
export function hasPerson(r: Restriction): boolean {
  return r.layers.some((l) => l.kind === 'person');
}

/** An operation that DECIDES calls this first: a port bound to a person is refused, with today's message. */
export function refuseDecision(r: Restriction, fn: string): void {
  // Today's message (`run-identity.ts` `assertRaw`), unchanged.
  if (hasPerson(r)) throw new TypeError(`@gnldev/durable: ${fn} was handed an end user's VIEW — decisions read the raw journal`);
}

/** Whether the counts (`countRuns`, `countRunsByStatus`) and the feed (`listRunsChangedSince`, `listStaleRuns`) are served. */
export function servesCountsAndFeed(r: Restriction): boolean {
  return !hasPerson(r);
}

// ── a developer's counter, read through a person's view ─────────────────────────────────────────────

/** A candidate run's owner as the runs table holds it; `undefined` when no such run; `'error'` when the read failed. */
export type RunOwnerRead = { readonly orgId: string; readonly ownerKind: string; readonly subjectId: string | null } | undefined | 'error';

const WF_REGISTRY = 'wfrun:';
const ORG_KEY = 'org:';

/**
 * Whether `getCounters` of a developer counter answers through `r` (PL82g): with no person, the organization
 * binding alone decides; with a person, today's key rule (`subject-view.ts` `keyIsMine`) on the counter's
 * stored full key, each candidate run read in the counter's organization, one read per candidate:
 *   (1) every `:`-bounded prefix that is a run is the person's, and at least one is: ANSWERED;
 *   (2) one such run is another owner's, an ownerless one, or its read failed: not answered;
 *   (3) no prefix is a run: not answered;
 *   (4) `wfrun:<runId>` is read as `<runId>:`;
 *   (5) a person view with `root: true` answers no `org:` key.
 */
export async function counterAnswered(
  r: Restriction,
  counter: { readonly orgId: string; readonly key: string },
  readOwner: (orgId: string, runId: string) => Promise<RunOwnerRead>,
): Promise<boolean> {
  if (!orgReadable(r, counter.orgId)) return false;
  if (!hasPerson(r)) return true;
  const rootPerson = r.layers.some((l) => l.kind === 'person' && l.root);
  if (rootPerson && counter.key.startsWith(ORG_KEY)) return false;
  const base = counter.key.startsWith(WF_REGISTRY) ? `${counter.key.slice(WF_REGISTRY.length)}:` : counter.key;
  const owners = new Map<string, Promise<RunOwnerRead>>();
  let claimed = false;
  for (let i = base.indexOf(':'); i > 0; i = base.indexOf(':', i + 1)) {
    const runId = base.slice(0, i);
    let p = owners.get(runId);
    if (!p) { p = readOwner(counter.orgId, runId).catch(() => 'error' as const); owners.set(runId, p); }
    const owner = await p;
    if (owner === 'error') return false;
    if (owner === undefined) continue;
    if (!runReadable(r, owner)) return false;
    claimed = true;
  }
  return claimed;
}
