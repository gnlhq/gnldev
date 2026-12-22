// Moved verbatim from the engine modules (move/re-export; no behaviour change). Declarations only: nothing here runs, takes a lock, polls or opens a store.

/** Marks a storage as already scoped, so double-scoping can be refused the way `withOrg` refuses it. */
export const STORAGE_SCOPE = Symbol.for('@gnldev/durable.orgStorageScope');
/** The organization a storage is scoped to, or `undefined` if it is the unscoped root. */
export function orgStorageScopeOf(storage: unknown): string | undefined {
  const v = (storage as Record<symbol, unknown> | null | undefined)?.[STORAGE_SCOPE];
  return typeof v === 'string' ? v : undefined;
}
