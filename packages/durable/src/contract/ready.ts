// Moved verbatim from the engine modules (move/re-export; no behaviour change). Declarations only: nothing here runs, takes a lock, polls or opens a store.
import { ReadyItem } from './storage.js';

/** A taken entry and the hold that holds it (`takeReadyHeld`). */
export interface ReadyTaken extends ReadyItem {
  hold: string;
}
