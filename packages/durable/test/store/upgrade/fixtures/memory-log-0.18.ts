// FROZEN COPY of the 0.18 journal-kept memory writer (packages/durable/src/memory.ts before B5-S3, commit 328439b4^): the
// `mem:<thread>:messages` / `mem:<thread>:working` and `sem:<thread>:log` journal keys and the log value `appendToJournalLog`
// wrote (`{ gnlLog: 1, parts: string[], appendedAt, batches? }`, each part one append's entries serialised). The live
// BasicMemory and SemanticMemory keep their messages in the store and cannot write this layout; the upgrade test writes its
// 0.18 world with this. Single writer only (no compare-and-set loop: the test world is built in one process, one call at a
// time). Not for use outside the upgrade tests.
import { deserialize, serialize } from '../../../../src/serialize.js';
import type { Journal } from '../../../../src/journal.js';

interface LogValue { gnlLog: 1; parts: string[]; appendedAt: Array<number | null>; batches?: Array<string | null> }

/** 0.18 `memKey` (a leaf of `MEM_LEAVES`). */
export const memKey018 = (threadId: string, leaf: 'messages' | 'working'): string => `mem:${threadId}:${leaf}`;
/** 0.18 `semanticLogKey`. */
export const semanticLogKey018 = (threadId: string): string => `sem:${threadId}:log`;

/** 0.18 `appendToJournalLog`, one writer. */
export async function appendLog018(journal: Pick<Journal, 'get' | 'put'>, key: string, entries: readonly unknown[], batchKey?: string): Promise<void> {
  const current = await journal.get<LogValue>(key);
  const parts = [...(current?.parts ?? []), serialize(entries)];
  const appendedAt = [...(current?.appendedAt ?? []), Date.now()];
  const batches = current?.batches ?? [];
  const next: LogValue = { gnlLog: 1, parts, appendedAt };
  if (batchKey !== undefined || batches.some((b) => b !== null)) next.batches = [...(current?.parts ?? []).map((_, i) => batches[i] ?? null), batchKey ?? null];
  await journal.put(key, next);
}

/** 0.18 `readJournalLog`: the entries in append order. */
export async function readLog018<T = unknown>(journal: Pick<Journal, 'get'>, key: string): Promise<T[]> {
  const stored = await journal.get<LogValue | undefined>(key);
  if (!stored) return [];
  return stored.parts.flatMap((p) => deserialize<T[]>(p));
}

/** 0.18 `BasicMemory.append` / `setWorkingMemory` / `getMessages`, on the journal keys. */
export const basic018 = (journal: Pick<Journal, 'get' | 'put'>) => ({
  append: (threadId: string, messages: any[], batchKey?: string) => appendLog018(journal, memKey018(threadId, 'messages'), messages, batchKey),
  setWorkingMemory: (threadId: string, value: string) => journal.put(memKey018(threadId, 'working'), value),
  getMessages: (threadId: string) => readLog018<any>(journal, memKey018(threadId, 'messages')),
  getWorkingMemory: (threadId: string) => journal.get<string>(memKey018(threadId, 'working')),
});
