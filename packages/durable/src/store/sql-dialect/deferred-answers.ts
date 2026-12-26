// THE ANSWERS NOBODY WAITED FOR (`later`, dialect.ts), of a transaction on an engine that sends ahead. All are read before the
// COMMIT, and the FIRST failure is the transaction's, whichever is seen first: the retry reads its code. Answers come in the
// order sent, so the first one recorded is the cause. It is recorded where it arrives, never by waiting for the others (one
// of them is itself).
export class DeferredAnswers {
  private readonly waiting: Array<Promise<unknown>> = [];
  private readonly failures: unknown[] = [];

  add(answer: Promise<unknown>): void { this.waiting.push(answer.catch((e) => { this.failures.push(e); })); }

  /** The transaction's failure so far. */
  get first(): { readonly cause: unknown } | undefined { return this.failures.length ? { cause: this.failures[0] } : undefined; }

  /** Records a failure and gives the transaction's: the first one. */
  failed(e: unknown): unknown { this.failures.push(e); return this.failures[0]; }

  async allRead(): Promise<void> { while (this.waiting.length) await this.waiting.shift(); }

  async allSucceeded(): Promise<void> { await this.allRead(); if (this.failures.length) throw this.failures[0]; }
}
