// A network run's records as the store holds them ("a network's route, veto and step records"): a read by key and a seed,
// both through the store's own records operations. A seed births the run first (the store keeps a record only under a run
// it holds), as the engine does.
import type { Journal } from '../../src/journal.js';
import { scopeOf } from '../../src/store-scope.js';
import { claimRunOwner, STAFF } from '../../src/run-identity.js';
import type { NetworkKey } from '../../src/store/records/types.js';

export type { NetworkKey };

/** The record's value (`v`), or undefined when the run holds none under the key. */
export async function readNetworkRecord(journal: Journal, runId: string, key: NetworkKey): Promise<unknown> {
  const s = await scopeOf(journal, 'readNetworkRecord');
  return (await s.store.records.readNetworkRecord({ ...s.at, runId, key }))?.v;
}

/** Seeds a route or step record (first wins, as the engine's own) under a run born for it. */
export async function seedNetworkRecord(journal: Journal, runId: string, key: NetworkKey, value: unknown, opts: { born?: boolean } = {}): Promise<void> {
  const s = await scopeOf(journal, 'seedNetworkRecord');
  if (opts.born !== false) await claimRunOwner(journal as never, runId, STAFF, { network: '' }).catch(() => undefined);
  await s.store.records.networkRecord({ ...s.at, runId, key, compute: async () => value });
}

/** Seeds a delegation veto record. */
export async function seedNetworkVeto(journal: Journal, runId: string, iteration: number, replaceResult: unknown): Promise<void> {
  const s = await scopeOf(journal, 'seedNetworkVeto');
  await s.store.records.recordNetworkVeto({ ...s.at, runId, iteration, replaceResult });
}

/** A run's score memos as the store keeps them: the scorer's name and its recorded score. */
export async function readScoreMemos(journal: Journal, runId: string): Promise<Array<{ scorer: string; v: unknown }>> {
  const s = await scopeOf(journal, 'readScoreMemos');
  return (s.store.records as unknown as { readScoreMemos(i: unknown): Promise<Array<{ scorer: string; v: unknown }>> }).readScoreMemos({ ...s.at, runId });
}

/** Seeds a run's score memo for a basis (a memo of another basis is recomputed by the engine). */
export async function seedScoreMemo(journal: Journal, runId: string, scorer: string, basis: string, v: unknown, opts: { born?: boolean } = {}): Promise<void> {
  const s = await scopeOf(journal, 'seedScoreMemo');
  if (opts.born === true) await claimRunOwner(journal as never, runId, STAFF).catch(() => undefined);
  await s.store.records.scoreMemo({ ...s.at, runId, scorer, basis, compute: async () => v });
}
