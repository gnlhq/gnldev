// A person erased between a run's admission and its memory load must not come back.
//
// 0.18's AgentMemory wrote a second thread record from `loadContext`, after admission: a person erased in between got
// her thread back — her id as its owner, her prompt as its title — and nothing asked for a second erasure. The thread's
// record is now the store's `threads` row only, written by admission and the run's write-ahead under the run's fence,
// and `loadContext` writes nothing. This runs it for real: the erasure lands exactly between the two (the memory's
// `loadContext` is wrapped), and then EVERY table of the store (a SQLite storage is one database file) is scanned
// for the person and for what she typed. A positive control runs the same world without the erasure, so a green scan
// means the scan can see.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryStorage, createGnl, eraseSubject, user, type Storage } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { memoryPreset } from '../src/index.js';
import { dumpSqliteFile, dumpStoreTables, threadOnStore, messagesOnStore } from './store-rows.js';

(globalThis as { AI_SDK_LOG_WARNINGS?: boolean }).AI_SDK_LOG_WARNINGS = false;
const usage = { inputTokens: { total: 1, text: 1 }, outputTokens: { total: 1, text: 1, reasoning: undefined }, totalTokens: 2 };
const model: any = {
  specificationVersion: 'v4', provider: 'mock', modelId: 'm', supportedUrls: {},
  doGenerate: async () => ({ content: [{ type: 'text', text: 'ok' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }),
};

const PERSON = 'u-eve-7731';
const PROMPT = 'ERASED-PROMPT-9f2c my card is 4111';
const names = (v: string) => v.includes(PERSON) || v.includes('ERASED-PROMPT-9f2c');

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** Admits a run of `PERSON`, lets `between` run after admission and before the memory's load, then finishes the run. */
async function runWith(storage: Storage, between: (() => Promise<unknown>) | undefined) {
  const memory: any = memoryPreset(storage as never, 'chat');
  const load = memory.loadContext.bind(memory);
  let wrapped = 0;
  memory.loadContext = async (...a: unknown[]) => { wrapped++; if (between) await between(); return load(...a); };
  const gnl = createGnl({ storage, memory, agents: { main: { model } } } as never);
  const run = await (gnl as any).run('main', { runId: 'r-e', prompt: PROMPT, threadId: 't-e', caller: user(PERSON) }).then(
    (r: unknown) => ({ ok: true as const, r }), (error: unknown) => ({ ok: false as const, error }));
  expect(wrapped, 'the run reached the memory load, so the erasure landed between admission and the load').toBeGreaterThan(0);
  return { run };
}

const hits = (rows: Array<[string, string]>) => rows.filter(([, v]) => names(v)).map(([k]) => k);

const worlds: Array<[string, () => { storage: Storage; files: () => Promise<Array<[string, string]>> }]> = [
  ['in-memory', () => {
    const storage = new InMemoryStorage() as unknown as Storage;
    return { storage, files: () => dumpStoreTables(storage) };
  }],
  ['sqlite', () => {
    const dir = mkdtempSync(join(tmpdir(), 'b12a-erase-')); dirs.push(dir);
    const storage = new SqliteStorage(join(dir, 'w.db')) as unknown as Storage;
    return {
      storage,
      // The one database file holds every table of the store (0.18's `.gnl-store` side file is gone: no side database).
      files: async () => {
        const present = readdirSync(dir).filter((f) => f.startsWith('w.db'));
        expect(present.filter((f) => f !== 'w.db' && !/^w\.db-(wal|shm|journal)$/.test(f)), 'no second database file beside it').toEqual([]);
        expect(present, 'the database file exists').toContain('w.db');
        return (await dumpSqliteFile(join(dir, 'w.db'))).map(([k, v]) => [`w.db:${k}`, v] as [string, string]);
      },
    };
  }],
];

for (const [name, make] of worlds) {
  describe(`erasure between admission and loadContext (${name})`, () => {
    it('POSITIVE CONTROL: without the erasure the scan finds the person and her prompt', async () => {
      const { storage, files } = make();
      await runWith(storage, undefined);
      const found = hits(await files());
      expect(found.length, 'the scan sees the person or the prompt somewhere').toBeGreaterThan(0);
      expect((await threadOnStore(storage, 't-e'))?.resourceId).toBe(PERSON);
      expect((await messagesOnStore(storage, 't-e')).length).toBeGreaterThan(0);
    });

    it('erased after admission and before the load: no table of the store names her or holds her prompt', async () => {
      const { storage, files } = make();
      let erased: unknown;
      await runWith(storage, async () => { erased = await eraseSubject(storage, PERSON); });
      expect(erased, 'the erasure ran').toBeDefined();
      // Her thread did not come back: no row of it, no message of it.
      expect(await threadOnStore(storage, 't-e')).toBeUndefined();
      expect(await messagesOnStore(storage, 't-e')).toEqual([]);
      const found = hits(await files());
      expect(found, 'rows that still name the person or hold her prompt: ' + found.join(', ')).toEqual([]);
    });
  });
}
