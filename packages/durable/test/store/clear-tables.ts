// Every row of a store's tables deleted, but what is the database's and not a test's: the format mark and the key ring
// (rows of `store_facts`), and the migration notes. The facts a test's own work leaves there go: the shortest horizon a
// trigger sweep used, the platform's default budget, the attached vector stores. No import: the tests of the built
// package use it too (../cell-stores.ts), and they must not load a second copy of the store from `src`.
const KEPT = new Set(['store_facts', 'schema_migrations']);
const WORK_FACTS = ['trigger_done_horizon_min', 'budget_default'];
const ATTACHED = 'attached_vector_store:';
const WIDTH = 4;

/** Deletes every row of `tables` (the engine's installed ones), at most four statements at once. */
export async function clearTables(engine: object, tables: ReadonlySet<string>): Promise<void> {
  const e = engine as { family: string; dialect: { table(t: string): string }; query(sql: string): Promise<unknown>; coll(t: string): { deleteMany(f: object): Promise<unknown> } };
  const clear = (t: string) => e.family === 'sql' ? e.query(`DELETE FROM ${e.dialect.table(t)}`) : e.coll(t).deleteMany({});
  if (e.family === 'sql') await e.query(`DELETE FROM ${e.dialect.table('store_facts')} WHERE fact_key IN (${WORK_FACTS.map((k) => `'${k}'`).join(', ')}) OR fact_key LIKE '${ATTACHED}%'`);
  else await e.coll('store_facts').deleteMany({ $or: [{ fact_key: { $in: WORK_FACTS } }, { fact_key: { $regex: `^${ATTACHED}` } }] });
  // `messages` first: its one foreign key names `threads`.
  if (tables.has('messages')) await clear('messages');
  const rest = [...tables].filter((t) => !KEPT.has(t) && t !== 'messages');
  await Promise.all(Array.from({ length: WIDTH }, async (_, w) => { for (let i = w; i < rest.length; i += WIDTH) await clear(rest[i]!); }));
}
