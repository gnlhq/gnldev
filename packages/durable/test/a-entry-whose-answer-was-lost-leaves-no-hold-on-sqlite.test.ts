// THE HOLD: an entry whose answer was lost (the write landed, the answer did not) leaves no hold on the row for a call that is not there,
// and the next call goes on and ends the run. (The owed leave and the drain are NOT covered here: the lock-the-file outage takes the store's
// 5 s busy timeout several times over; it needs a store that refuses on command.)
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { workflow, waitForResume } from '@gnldev/workflow';
import { createGnl, toJournal } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { scopeOf } from '../src/store-scope.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: new (path: string) => any };
beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => undefined); });

const rowOf = (file: string) => { const d = new DatabaseSync(file); const r = d.prepare("SELECT outcome, wf_status, holder_hold_id IS NOT NULL AS held FROM gnl_runs WHERE run_id = 'r'").get(); d.close(); return JSON.stringify(r); };
const say = (p: Promise<any>) => p.then((r) => `returned ${JSON.stringify(r.output ?? 'suspended')}`, (e: Error) => `threw ${e.name}`);

describe('an entry whose answer was lost', () => {
  it.each(['waited run', 'new run'] as const)('an entry whose answer was lost (%s): the row names no call that is not there, and the next call goes on', async (op) => {
    const file = join(mkdtempSync(join(tmpdir(), 'n3b-')), 's.db');
    const journal = toJournal(new SqliteStorage(file).runs as never) as never;
    const flow = workflow().then(waitForResume('ok'));
    const gnl = createGnl({ journal, workflows: { flow } } as never) as any;
    const call = () => say(gnl.runWorkflow('flow', {}, { runId: 'r', resume: { ok: 1 } }));
    if (op === 'waited run') await say(gnl.runWorkflow('flow', {}, { runId: 'r' }));
    const dom = (await scopeOf(journal, 'x')).store.admission as any; const real = dom.admit; let once = false; let landed = '';
    dom.admit = async (i: unknown) => { const a = await real.call(dom, i); if (!once) { once = true; landed = rowOf(file); throw new Error('connection lost'); } return a; };
    expect(JSON.parse(landed || '{}'), 'nothing yet').toEqual({});
    expect(await call()).toBe('threw Error');
    expect(JSON.parse(landed).held, 'the entry\'s write had landed with a hold').toBe(1);
    expect(JSON.parse(rowOf(file)).held, 'the call left no hold behind').toBe(0);
    expect(await call()).toBe('returned 1');
    expect(JSON.parse(rowOf(file))).toMatchObject({ outcome: 'completed', wf_status: 'completed', held: 0 });
  });
});
