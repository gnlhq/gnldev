// A SOURCE guard, not a behaviour test, and deliberately so.
//
// The store's SQL code holds two ways to run a statement. `engine.query` goes through the POOL — any free
// connection. `engine.transaction(async (tx) => …)` checks out ONE client, issues BEGIN on it, and hands that
// client's query function in as `tx.query`. (Before the store, the same guard read `PostgresStorage`'s `this.q` /
// `this.tx`; those helpers are gone, the mistake it pins is not.) The two are interchangeable to the type checker and to every
// test in this suite, and they are not interchangeable at all: a statement issued through `engine.query`
// inside a transaction body runs on a DIFFERENT connection, outside the transaction. It is not rolled back
// when the transaction aborts, and it does not see or respect the transaction's row locks.
//
// That is not hypothetical. A mechanical `q(` → `this.q(` rename (commit bd393b29) converted twelve
// call sites, and the result was measured against real Postgres:
//   • `applyBatch` stopped being atomic — a batch that failed mid-way left its CLAIM row committed,
//     which is the one row exactly-once depends on. The work it claimed can then never run again.
//   • `put`'s `lockRunRow` serialisation went dead — the lock was taken on a pool connection and
//     released immediately, so two writers to the same run both read "no previous row" and both
//     applied +1. `toolCalls` came back 2 for a single key.
//
// The behavioural proof lives in integration-real.test.ts (T1 and D4-real), and it is SKIPPED unless
// GNL_INTEGRATION=1, which is why the defect survived a full green suite. The default suite runs
// Postgres on pg-mem, which — as postgres-storage.ts:186 says in its own comment — accepts
// BEGIN/COMMIT/ROLLBACK but does not actually UNDO on rollback, and does not enforce row locking.
// pg-mem is STRUCTURALLY incapable of catching this class of bug. So this test does not try to
// reproduce the behaviour; it reads the source and asserts the mistake is not present.
//
// Two shapes are checked, because the rename hit both:
//   1. `this.q(` appearing inside a `this.tx(async (q) => { … })` body.
//   2. a helper that ACCEPTS `q: Q` — meaning its caller is handing it a transaction — and then
//      ignores the parameter to call `this.q` anyway. `lockRunRow`, `touchRunDelta` and `recountRun`
//      all did this, and the first of the three is what made the row lock a no-op.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const ROOT = fileURLToPath(new URL('../src/store/', import.meta.url));
const files: string[] = [];
(function walk(dir: string) {
  for (const n of readdirSync(dir)) {
    const f = join(dir, n);
    if (statSync(f).isDirectory()) walk(f);
    else if (f.endsWith('.ts') && !/mongo/i.test(n)) files.push(f);
  }
})(ROOT);

/** The text from `open` (an index just past a `(` or `{`) to its matching close, by depth. */
function balanced(text: string, open: number, o: string, c: string): string {
  let depth = 1;
  let i = open;
  for (; i < text.length && depth > 0; i++) {
    if (text[i] === o) depth++;
    else if (text[i] === c) depth--;
  }
  return text.slice(open, i);
}

const POOL = /\b(?:engine|e)\.query\(/g;
const where = (text: string, file: string, at: number) => `${file.slice(ROOT.length)}:${text.slice(0, at).split('\n').length}`;

describe('the store\'s SQL: a transaction body must not reach for the pool', () => {
  it('no `engine.query(` inside an `engine.transaction(…)` body — those statements would escape the transaction', () => {
    const offenders: string[] = [];
    let blocks = 0;
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      for (const m of text.matchAll(/\b(?:engine|e)\.(?:transaction|schemaSession)\(/g)) {
        blocks++;
        const start = m.index! + m[0].length;
        const body = balanced(text, start, '(', ')');
        for (const q of body.matchAll(POOL)) offenders.push(where(text, f, start + q.index!));
      }
    }
    // The guard is worthless if it scans nothing — a renamed helper would silently make this vacuous.
    expect(blocks, 'no `engine.transaction(` blocks found — this guard is scanning nothing, so fix the marker').toBeGreaterThan(20);
    expect(offenders,
      'a statement inside a transaction body is going through the POOL (`engine.query`) instead of the '
      + 'transaction client (`tx.query`). It runs on another connection: not rolled back on abort, and blind '
      + 'to the transaction\'s row locks. Use the `tx` the callback is handed.')
      .toEqual([]);
  });

  it('no helper that takes `tx: SqlTx` calls `engine.query(` instead — an ignored transaction client is the same bug', () => {
    const offenders: string[] = [];
    let sigs = 0;
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      for (const m of text.matchAll(/\bfunction\s+(\w+)\s*\(\s*(?:tx|q): (?:SqlTx|Pick<SqlTx)[^)]*\)[^{]*\{/g)) {
        sigs++;
        const open = m.index! + m[0].length;
        const body = balanced(text, open, '{', '}');
        for (const q of body.matchAll(POOL)) offenders.push(`${m[1]}() at ${where(text, f, open + q.index!)}`);
      }
    }
    expect(sigs, 'no `(tx: SqlTx` helpers found — this guard is scanning nothing').toBeGreaterThan(20);
    expect(offenders,
      'this helper is HANDED a transaction client and ignores it, going through the pool instead. '
      + 'That is what turns a row lock into a no-op.')
      .toEqual([]);
  });
});
