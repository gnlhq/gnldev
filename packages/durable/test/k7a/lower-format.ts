// A store whose recorded format is no longer this version's (what an earlier release left): a store object opened after this
// refuses. The one place that lowers it; the tests that need a SECOND, un-upgraded store beside a serving one use it.
import { expect } from 'vitest';
import type { DueStore } from './due-store.js';

const FACTS = '"gnl_store_facts"';

/** Sets the recorded (the caller releases the store objects it holds first, when it needs to) `schema_version` to 0 and returns what it was (give it to `restoreStoreFormat`). */
export async function lowerStoreFormat(store: DueStore): Promise<number> {
  const before = await store.rows(`SELECT value_number FROM ${FACTS} WHERE fact_key = 'schema_version'`);
  expect(before.length, 'setup: the store records its format').toBe(1);
  await store.sql(`UPDATE ${FACTS} SET value_number = 0 WHERE fact_key = 'schema_version'`);
  expect((await store.rows(`SELECT value_number FROM ${FACTS} WHERE fact_key = 'schema_version'`)).map((r) => Number(r.value_number)), 'setup: the format fact was there and now differs').toEqual([0]);
  return Number(before[0]!.value_number);
}

/** What `gnl upgrade` does to that fact: the store records this version's format again. */
export async function restoreStoreFormat(store: DueStore, was: number): Promise<void> {
  await store.release();
  await store.sql(`UPDATE ${FACTS} SET value_number = ${was} WHERE fact_key = 'schema_version'`);
}
