// THE COMPOSITION RULE (design §9f item 1; plan 2.3a): OVER RESTRICTIONS, NOT OVER OBJECTS. A made object that
// adds no restriction of its own (a handle, `toJournal(x)`, `asReaderJournal(x)`, `operatorJournal(x)`) counts as
// its source, because it carries its source's restriction; so the rule is decided on the INNER RESTRICTION'S
// SHAPE alone, by the pair table below, one row per pair of the design's table. A RESTRICTION TO A PERSON IS
// NEVER DROPPED: a view made from a person's view keeps the person's layer with the new one, or is refused. A
// pair the table does not decide is refused, named.
import { StoreViewRefusedError } from './errors.js';
import { describeRestriction, restriction, shapeOf, type Layer, type Restriction } from './restriction.js';

/** The view makers whose pairs the rule decides. */
export type Outer = 'withOrg' | 'withRootScope' | 'withSubjectJournal' | 'withOrgStorage';

/**
 * What a row does with the inner restriction:
 *   add           the outer layer goes on top of the inner stack;
 *   replace-root  the root layer `''` is replaced by the organization (`rootScopeParentOf`), the rest kept;
 *   same          the given object itself comes back, with its own port;
 *   refuse-*      today's refusal, with today's message.
 */
export type PairResult = 'add' | 'replace-root' | 'same' | 'refuse-already-scoped' | 'refuse-root-of-org' | 'refuse-storage-scoped';

export interface PairRow {
  /** The pair as the design's table names it (outer made from inner). */
  readonly pair: string;
  readonly outer: Outer;
  /** The inner restriction's shape (`shapeOf`), innermost first. */
  readonly inner: string;
  /** For `withSubjectJournal`: whether the row covers `{ root: true }` (the design names it only where it is). */
  readonly personRoot?: 'allowed' | 'refused';
  readonly result: PairResult;
}

/** THE PAIR TABLE: every pair of restrictions the design's table decides, as its "bound port after 0.18.0" column says. */
export const PAIR_TABLE: readonly PairRow[] = Object.freeze([
  { pair: 'ORGANIZATION over NONE: withOrg(raw, o)', outer: 'withOrg', inner: 'none', result: 'add' },
  { pair: 'ORGANIZATION over NONE: withOrgStorage(s, o)', outer: 'withOrgStorage', inner: 'none', result: 'add' },
  { pair: 'ROOT over NONE: withRootScope(raw)', outer: 'withRootScope', inner: 'none', result: 'add' },
  { pair: 'PERSON over NONE: withSubjectJournal(raw, s)', outer: 'withSubjectJournal', inner: 'none', personRoot: 'allowed', result: 'add' },
  { pair: 'withOrg(rootView, o)', outer: 'withOrg', inner: 'root', result: 'replace-root' },
  { pair: 'withOrg(orgView(a), o)', outer: 'withOrg', inner: 'org', result: 'refuse-already-scoped' },
  { pair: 'withOrg(personView(s) over a raw journal, o)', outer: 'withOrg', inner: 'person', result: 'add' },
  { pair: 'withOrg(personView(s) over rootView, o)', outer: 'withOrg', inner: 'root>person', result: 'replace-root' },
  { pair: 'withOrg(personView(s) over orgView(a), o)', outer: 'withOrg', inner: 'org>person', result: 'refuse-already-scoped' },
  { pair: 'withRootScope(rootView)', outer: 'withRootScope', inner: 'root', result: 'same' },
  { pair: 'withRootScope(orgView(a))', outer: 'withRootScope', inner: 'org', result: 'refuse-root-of-org' },
  { pair: 'withRootScope(personView(s) over orgView(a))', outer: 'withRootScope', inner: 'org>person', result: 'refuse-root-of-org' },
  { pair: 'withRootScope(personView(s) over a raw journal)', outer: 'withRootScope', inner: 'person', result: 'add' },
  { pair: 'withRootScope(personView(s) over rootView)', outer: 'withRootScope', inner: 'root>person', result: 'same' },
  { pair: 'withSubjectJournal(orgView(o), s)', outer: 'withSubjectJournal', inner: 'org', personRoot: 'refused', result: 'add' },
  { pair: 'withSubjectJournal(rootView, s, { root })', outer: 'withSubjectJournal', inner: 'root', personRoot: 'allowed', result: 'add' },
  { pair: 'withSubjectJournal(personView(s1), s2)', outer: 'withSubjectJournal', inner: 'person', personRoot: 'allowed', result: 'add' },
  { pair: 'withSubjectJournal(personView(s1), s2), personView(s1) over rootView', outer: 'withSubjectJournal', inner: 'root>person', personRoot: 'allowed', result: 'add' },
  { pair: 'withSubjectJournal(personView(s1), s2), personView(s1) over orgView(o)', outer: 'withSubjectJournal', inner: 'org>person', personRoot: 'refused', result: 'add' },
  { pair: 'withOrgStorage(withOrgStorage(s, a), o)', outer: 'withOrgStorage', inner: 'org', result: 'refuse-storage-scoped' },
] as const satisfies readonly PairRow[]);

/** The row of a pair, or `undefined` when the table does not decide it. */
export function pairRow(outer: Outer, inner: Restriction): PairRow | undefined {
  const shape = shapeOf(inner);
  return PAIR_TABLE.find((r) => r.outer === outer && r.inner === shape);
}

/** What composing gives: a new restriction, or the given object itself. */
export type Composed = { readonly kind: 'new'; readonly restriction: Restriction; readonly row: PairRow } | { readonly kind: 'same'; readonly row: PairRow };

/** The outer layer a maker adds. */
export type OuterLayer =
  | { readonly outer: 'withOrg' | 'withOrgStorage'; readonly orgId: string }
  | { readonly outer: 'withRootScope' }
  | { readonly outer: 'withSubjectJournal'; readonly subject: string; readonly root: boolean };

const innerOrg = (r: Restriction): string => {
  for (const l of r.layers) if (l.kind === 'org') return l.orgId;
  return '';
};

/** THE RULE: the outer layer over the inner restriction, as its pair row says, or a refusal. */
export function compose(inner: Restriction, add: OuterLayer): Composed {
  const row = pairRow(add.outer, inner);
  if (!row) {
    throw new StoreViewRefusedError(add.outer, describeRestriction(inner),
      `the composition rule does not decide this pair of restrictions (${shapeOf(inner)}), so it is refused rather than guessed. `
      + 'Make the view from the store, or from one view of the store.');
  }
  if (add.outer === 'withSubjectJournal' && add.root && row.personRoot !== 'allowed') {
    throw new StoreViewRefusedError(add.outer, describeRestriction(inner),
      'an end user\'s view with `root: true` over an organization\'s view is not a pair the composition rule decides. '
      + 'Make the end user\'s view of the root scope, or of the organization without `root`.');
  }
  switch (row.result) {
    case 'same':
      return { kind: 'same', row };
    case 'refuse-already-scoped': {
      // Today's message (`organization.ts` `withOrg`), unchanged.
      const already = innerOrg(inner);
      const orgId = (add as { orgId: string }).orgId;
      throw new Error(
        `@gnldev/durable: this journal is already scoped to organization '${already}' — scoping it again ` +
        `as '${orgId}' would nest the prefixes (org:${already}:org:${orgId}:…), leaving the data inside ` +
        `'${already}' where that organization can read and delete it. Scope the unscoped journal instead.`,
      );
    }
    case 'refuse-storage-scoped': {
      // Today's message (`org-storage.ts` `withOrgStorage`), unchanged.
      const already = innerOrg(inner);
      const orgId = (add as { orgId: string }).orgId;
      throw new Error(
        `@gnldev/durable: this storage is already scoped to organization '${already}' — scoping it again ` +
        `as '${orgId}' would nest the prefixes (org:${already}:org:${orgId}:…), leaving the data inside ` +
        `'${already}' where that organization can read and delete it. Scope the unscoped storage instead.`,
      );
    }
    case 'refuse-root-of-org':
      // Today's message (`organization.ts` `withRootScope`), unchanged.
      throw new Error(`@gnldev/durable: withRootScope was handed organization '${innerOrg(inner)}''s journal. It hides organizations' rows from the ROOT journal; an organization's view already holds only its own.`);
    case 'add':
    case 'replace-root': {
      const kept: Layer[] = row.result === 'replace-root' ? inner.layers.filter((l) => l.kind !== 'root') : [...inner.layers];
      const top: Layer = add.outer === 'withRootScope'
        ? { kind: 'root' }
        : add.outer === 'withSubjectJournal'
          ? { kind: 'person', subject: add.subject, root: add.root }
          : { kind: 'org', orgId: add.orgId };
      return { kind: 'new', restriction: restriction([...kept, top]), row };
    }
  }
}
