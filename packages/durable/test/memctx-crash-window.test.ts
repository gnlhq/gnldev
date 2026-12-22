// The crash window between the frozen input and the thread's question: the attempt that froze the input died before the
// question landed in the thread, and the run is entered again. Does the thread get the turn's question?
//
// CHANGELOG: "A store-kept memory's user message, the frozen input, the thread's title and its taint provenance are one
// transaction ... a crash leaves both or neither." The window the old test opened (the input frozen, the question not yet
// in the thread) is therefore closed for a store-kept memory. This test keeps the promise it protected, asserted at the
// store: the attempt dies at the freeze's transaction, before its commit (neither the input nor the question landed) or
// right after it (both landed), and either way the re-entered run leaves the thread the question exactly once.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { InMemoryJournal } from '../src/journal.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { BasicMemory } from '../src/memory.js';
import { runDurable, resumeRun } from '../src/run.js';
import { frozenRequestOf } from '../src/run-identity.js';
import { createMockModel, finalTextResult } from './mock.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
const reply = () => createMockModel(async () => finalTextResult('reply'));
const text = (m: any) => (typeof m?.content === 'string' ? m.content : (m?.content ?? []).map((p: any) => p.text ?? '').join(''));
const upper = { name: 'upper', processInput: async (i: any) => ({ ...i, messages: i.messages.map((m: any) => (typeof m.content === 'string' ? { ...m, content: m.content.toUpperCase() } : m)) }) };

/**
 * The attempt "dies" at the freeze's transaction (the one that writes the thread's messages): before its commit (`before`:
 * rolled back) or just after it (`after`: committed). Armed once; returns whether it fired.
 */
async function armDeathAtFreeze(journal: any, mode: 'before' | 'after'): Promise<{ fired(): boolean; disarm(): void }> {
  const e = engineOf((await scopeOf(journal, 'fault')).store) as SqlEngine;
  const transaction = e.transaction.bind(e);
  let armed = true; let fired = false;
  e.transaction = ((fn: (tx: any) => Promise<unknown>, opts?: unknown) => {
    let hit = false;
    return transaction(async (tx: any) => {
      const probe = Object.assign(Object.create(tx), {
        query: async (sql: string, p?: readonly unknown[]) => { if (armed && /^\s*INSERT\s+INTO\s+"?(?:gnl_)?messages\b/i.test(sql)) hit = true; return tx.query(sql, p); },
      });
      const out = await fn(probe);
      if (hit && mode === 'before') { armed = false; fired = true; throw new Error('SIGKILL'); }
      return out;
    }, opts as never).then((out) => { if (hit && mode === 'after') { armed = false; fired = true; throw new Error('SIGKILL'); } return out; });
  }) as never;
  return { fired: () => fired, disarm: () => { e.transaction = transaction as never; } };
}

describe('a crash at the freeze of the input and the question: both or neither, and the question lands once', () => {
  for (const mode of ['before', 'after'] as const) {
  for (const [label, processors] of [['no processors', undefined], ['an input processor', [upper]]] as const) {
    for (const reentry of ['runDurable (caller retries)', 'resumeRun'] as const) {
      it(`death ${mode} the freeze's commit, ${label}, ${reentry}: the thread keeps the question once`, async () => {
        const j = new InMemoryJournal();
        const memory = new BasicMemory(j);
        await runDurable({ runId: 'c0', journal: j, memory, threadId: 't', model: reply(), prompt: 'first' } as any);
        const args = { journal: j, memory, threadId: 't', model: reply(), prompt: 'second', ...(processors ? { processors } : {}) } as any;
        const death = await armDeathAtFreeze(j, mode);
        await expect(runDurable({ ...args, runId: 'c1' })).rejects.toThrow('SIGKILL');
        death.disarm();
        expect(death.fired(), 'the attempt died at the freeze transaction').toBe(true);
        // Both or neither: the input is frozen exactly when the question is in the thread.
        const frozen = (await frozenRequestOf(j, 'c1'))?.hasInput === true;
        const asked = (await memory.getMessages('t')).map(text).filter((t) => /second/i.test(t)).length;
        expect(frozen, 'the input froze only with the commit').toBe(mode === 'after');
        expect(asked, 'the question reached the thread only with the commit').toBe(mode === 'after' ? 1 : 0);
        if (reentry === 'resumeRun' && mode === 'after') await resumeRun('c1', { journal: j, memory, model: reply(), ...(processors ? { processors } : {}) } as any);
        else await runDurable({ ...args, runId: 'c1' });
        const thread = (await memory.getMessages('t')).map(text);
        expect(thread.filter((t) => /second/i.test(t))).toHaveLength(1);
        expect(thread.filter((t) => t === 'reply')).toHaveLength(2);
      });
    }
  }
  }
});
