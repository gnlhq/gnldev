// A run id cannot name another run's records (audit A1, A2, A7). Every record family the engine writes
// under a run id — `:model`, `:tool`, and the event log's `:ev` — is refused inside a caller's run id,
// so `x:ev:…` can neither be read back as run x's events nor be deleted with them. Sibling scenarios:
// each family, at the end and in the middle of an id, on every entry point that accepts an id.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal, runDurable, streamDurable, assertRunIdSafe } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import { createMockModel, finalTextResult } from './mock.js';

type SqlEngine = { query(sql: string, p?: readonly unknown[]): Promise<{ rows: any[] }> };
/** Every row of every table of the journal's store, as one text. */
async function dump(j: object): Promise<string> {
  const eng = engineOf((await scopeOf(j, 'a-run-id-cannot-name-another-runs-records')).store) as unknown as SqlEngine;
  const names = (await eng.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)).rows.map((r: any) => String(r.name));
  const out: Record<string, unknown[]> = {};
  for (const name of names) out[name] = (await eng.query(`SELECT * FROM "${name}"`)).rows;
  return JSON.stringify(out, (_k, v) => (typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v));
}

const forbidden = ['x:ev', 'x:ev:1', 'x:ev:0000000500.3', 'a:b:ev:zzz', 'x:model:0', 'x:tool:t1'];
const allowed = ['x', 'x:evening', 'x:events', 'ev:x', 'model:x:input', 'x:y:z'];

describe('a run id cannot name another run\'s records', () => {
  it.each(forbidden)('%s is refused by the gate every entry point calls', (id) => {
    expect(() => assertRunIdSafe(id)).toThrow(/record separator/);
  });
  it.each(allowed)('%s is accepted', (id) => {
    expect(() => assertRunIdSafe(id)).not.toThrow();
  });
  it('runDurable and streamDurable refuse x:ev:… before writing anything', async () => {
    const journal = new InMemoryJournal();
    const before = await dump(journal);
    const model = createMockModel(async () => finalTextResult('hi'));
    await expect(runDurable({ runId: 'x:ev:1', journal, model, prompt: 'p' } as any)).rejects.toThrow(/':ev'/);
    await expect((async () => streamDurable({ runId: 'x:ev:1', journal, model, prompt: 'p' } as any))()).rejects.toThrow(/':ev'/);
    expect(await dump(journal), 'nothing was written').toBe(before);
  });
});
