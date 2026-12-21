// Moved verbatim from the engine modules (move/re-export; no behaviour change). Declarations only: nothing here runs, takes a lock, polls or opens a store.

export interface PollLoop {
  start(): void;
  stop(): void;
}
