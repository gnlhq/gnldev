// FROZEN COPY of `registeredOrganizations` (packages/durable/src/organization.ts) as it was before S2b moved the organization
// registry onto the store: the registered ids of the 0.18 `__org__:<id>` journal documents (a purged organization's key holds
// null and is not registered). The upgrade test compares the upgraded store's answer with it. Not for use outside this test.
interface JournalList { listKeys?: (prefix: string) => Promise<string[]>; get?: <T = unknown>(key: string) => Promise<T | undefined> }

const ORG_REGISTRY_PRE = '__org__:';

export async function registeredOrganizations018(journal: JournalList): Promise<string[]> {
  if (typeof journal.listKeys !== 'function' || typeof journal.get !== 'function') return [];
  const out: string[] = [];
  for (const key of await journal.listKeys(ORG_REGISTRY_PRE)) {
    const v = await journal.get(key);
    if (v != null) out.push(key.slice(ORG_REGISTRY_PRE.length));
  }
  return out.sort();
}
