// 0.18's journal-kept memory logs as the upgrade reads them (`mem:<thread>:messages`, `sem:<thread>:log`): a list of
// parts, each one append's entries serialised, with each part's append time (`gnlLog: 1`), or a 0.9.0 bare array.
// 0.19 writes no such log (the memories write the store's `messages`); only `legacy-threads` reads one.
import { deserialize } from '../../serialize.js';

interface JournalLogValue { gnlLog: 1; parts: string[]; appendedAt?: Array<number | null>; batches?: Array<string | null> }

function isLogValue(v: unknown): v is JournalLogValue {
  return typeof v === 'object' && v !== null && (v as JournalLogValue).gnlLog === 1 && Array.isArray((v as JournalLogValue).parts);
}

/** Each entry in append order, with the time its append was written when the log recorded one. */
export async function readJournalLogDated<T = unknown>(journal: { get<V = unknown>(key: string): Promise<V | undefined> }, key: string): Promise<Array<{ entry: T; appendedAt?: number }>> {
  const stored = await journal.get<unknown>(key);
  if (stored === undefined || stored === null) return [];
  if (Array.isArray(stored)) return (stored as T[]).map((entry) => ({ entry })); // 0.9.0: the entries themselves
  if (!isLogValue(stored)) return [];
  const out: Array<{ entry: T; appendedAt?: number }> = [];
  stored.parts.forEach((part, i) => {
    const at = stored.appendedAt?.[i];
    for (const entry of deserialize<T[]>(part)) out.push(typeof at === 'number' && Number.isFinite(at) ? { entry, appendedAt: at } : { entry });
  });
  return out;
}
