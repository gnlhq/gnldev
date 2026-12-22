import { InMemoryJournal } from '../src/journal.js';
import { scopeOf } from '../src/store-scope.js';
import type { Memory } from '../src/memory.js';

/**
 * A journal that dies once when the write-ahead tries to CLAIM its append marker — the only way to
 * reach the frozen-input adoption's memory half from a test. The window exists for a developer's OWN memory
 * (`PlainMemory`): its append runs under the run row's append marks, and the input's freeze is a write of its own,
 * before them. (A store-kept memory such as BasicMemory freezes the input in the SAME transaction as the user's
 * rows, so there is no window to die in.) Dying at the claim leaves the input and the memory context frozen and
 * the thread untouched — exactly the window this machinery exists for.
 */
export class DieOnWriteAhead extends InMemoryJournal {
  armed = true;
  constructor() {
    super();
    void scopeOf(this, 'DieOnWriteAhead').then((s) => {
      const real = s.store.messages.claimAppend.bind(s.store.messages);
      (s.store.messages as any).claimAppend = async (i: any) => {
        if (this.armed && i.half === 'user') { this.armed = false; throw new Error('disk gone'); }
        return real(i);
      };
    });
  }
}

/** A developer's own memory: rows per thread, no store-kept side. */
export class PlainMemory implements Memory {
  private rows = new Map<string, any[]>();
  async getMessages(threadId: string) { return [...(this.rows.get(threadId) ?? [])]; }
  async append(threadId: string, messages: any[]) { this.rows.set(threadId, [...(this.rows.get(threadId) ?? []), ...messages]); }
}

