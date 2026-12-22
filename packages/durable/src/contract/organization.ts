// Moved verbatim from the engine modules (move/re-export; no behaviour change). Declarations only: nothing here runs, takes a lock, polls or opens a store.

/**
 * Where every organization's rows live in the root store: `org:<id>:…`. The ONE spelling of the
 * reserved space — `orgPrefix` builds an organization's key under it, `isOrganizationKey` and
 * `orgSpaceSql` ask whether a key is in it. Read through those, never restated: eight restatements
 * (`startsWith('org:')`, `LIKE 'org:%'`, two local constants) had drifted by the time they were
 * counted — SQLite's `LIKE` ignores case, so its adopt treated a root key `ORG:x` as already scoped and
 * never moved it.
 */
export const ORG_KEY_PREFIX = 'org:';
/**
 * The key prefix for an organization, and the single place an organization id is validated.
 *
 * EXPORTED so `withOrgStorage` shares this guard rather than computing its own prefix. Six ports
 * each deriving `` `org:${id}:` `` inline is six places the empty-string check can be forgotten, and
 * `''` produces `org::` — one shared partition that every organization writes into and none notices.
 */
export function orgPrefix(orgId: string): string {
  if (!orgId || orgId.includes(':')) {
    throw new Error(`@gnldev/durable: invalid orgId '${orgId}' — must be non-empty and must not contain ':'`);
  }
  return `${ORG_KEY_PREFIX}${orgId}:`;
}
