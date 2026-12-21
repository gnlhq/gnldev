// THE ADOPTION RULES — what `adoptIntoOrg` (the store's `adoption.adoptRoot`, one transaction, §7e) does with a root
// row whose organization twin exists, decided by its KIND (`onAdoptionCollision`): a counter is summed, a
// content-addressed cache entry is the organization's already, and any other record refuses the whole adoption before
// anything moves (`AdoptionConflictError`). B18: 0.18's `org:<id>:` key renames are gone with the old tables.
import { AdoptionConflictError } from './errors.js';


/** Whether a root key is a scope fact (`SCOPE_FACT_KEYS`), which `adoptIntoOrg` leaves where it is. */




/**
 * What a store keeps under an adopted id, for the one question adoption asks of it:
 *  - `counter` — an increment-only total (`Journal.incrBy`: usage, metrics, a run's counters). Its value
 *    is the sum of what was added, wherever it was added;
 *  - `content-addressed` — a cache entry whose key names its content (`CacheStore`): two entries under
 *    one key hold the same thing;
 *  - `record` — everything else: a journal record (a thread's owner record among them), a run, a
 *    thread, its messages, a working memory, a meta row.
 */
export type AdoptedKind = 'record' | 'counter' | 'content-addressed';

/**
 * THE ADOPTION RULE FOR A COLLISION — a root entry whose organization twin already exists:
 *  - a counter is SUMMED into the organization's, in the same transaction as the move;
 *  - a content-addressed entry is the organization's already: the root's copy is dropped;
 *  - a record REFUSES the adoption, before anything moves (`adoptionConflict`). Adoption never replaces
 *    what the organization holds — a thread's owner moved by an adoption is an owner nobody chose —
 *    and neither copy may silently win.
 */
export function onAdoptionCollision(kind: AdoptedKind): 'sum' | 'keep-organization' | 'refuse' {
  return kind === 'counter' ? 'sum' : kind === 'content-addressed' ? 'keep-organization' : 'refuse';
}

/** How many colliding ids an `AdoptionConflictError` names (`count` says how many there are). */
export const ADOPTION_CONFLICT_LIST = 20;

/** The refusal for records the organization already holds — see `onAdoptionCollision`. */
export function adoptionConflict(orgId: string, orgKeys: Iterable<string>): AdoptionConflictError {
  const all = [...new Set(orgKeys)].sort();
  const keys = all.slice(0, ADOPTION_CONFLICT_LIST);
  return new AdoptionConflictError(
    `@gnldev/durable: adoptIntoOrg would move ${all.length} root entr${all.length === 1 ? 'y' : 'ies'} onto ids the organization '${orgId}' `
      + `already holds (${keys.join(', ')}${all.length > keys.length ? ', …' : ''}). Adoption never replaces what the organization holds — `
      + 'a thread\'s owner record least of all. Nothing was moved. Delete or rename one side of each, then adopt again.',
    { orgId, keys, count: all.length },
  );
}

