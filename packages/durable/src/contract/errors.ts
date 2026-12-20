// Moved verbatim from the engine modules (move/re-export; no behaviour change). Declarations only: nothing here runs, takes a lock, polls or opens a store.

/** A shared store and no process liveness: refused at construction (see the constructor). */
export class LivenessRequiredError extends Error {
  readonly code = 'liveness_required';
  constructor() {
    super(
      '@gnldev/durable: this journal cannot say whether other processes reach it, and runs need to know whether ' +
      'the process executing one is alive — guessed wrong, a live run is taken over and executed twice. Pass ' +
      '`liveness` to createGnl (or DetachedRuns): `sqliteLiveness(dbPath)` or `await postgresLiveness({ connectionString })` ' +
      'for a shared store, `inMemoryLiveness()` for a store only this process reaches. A SqliteStorage or ' +
      'PostgresStorage passed as `storage` answers for itself.',
    );
    this.name = 'LivenessRequiredError';
  }
}
