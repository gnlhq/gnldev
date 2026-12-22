// K-7a, ruling X8, for 0.16.0: the stores 0.16.0 left (fixtures/0.16.0/runs.db and queue.db), opened by this version,
// are REFUSED a run's birth before the upgrade and SERVED after the REAL upgrade — the documented chain (CHANGELOG,
// "`gnl upgrade` upgrades from 0.18 only": "run 0.18's `gnl upgrade`, then this release's"): the published 0.18.0's
// upgrade, then this version's `storage.upgrade()`. The marker is never written by a helper. They hold no swept run, and are still due: "due" is a property of the store's age, not of
// whether it happens to contain a tombstone.
//
// PROPOSED SURFACE: none new. "Refused" = an error whose message names `gnl upgrade`; "served" = the birth succeeds.
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { claimRunOwner, toJournal, user } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { describeChain } from '../support.js';
import { upgradeWith018At } from './chain.js';

const FIXTURES = fileURLToPath(new URL('../../fixtures/0.16.0/', import.meta.url));
const open: SqliteStorage[] = [];
const dirs: string[] = [];
afterEach(async () => { for (const s of open.splice(0)) await s.close().catch(() => undefined); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const store = (path: string) => { const s = new SqliteStorage(path); open.push(s); return s; };
const copyOf = (file: string) => { const dir = mkdtempSync(join(tmpdir(), 'gnl-upgrade-016-')); dirs.push(dir); const path = join(dir, file); copyFileSync(join(FIXTURES, file), path); return path; };
const birth = (s: SqliteStorage, id: string) => claimRunOwner(toJournal(s.runs) as never, id, user('probe')).then(() => '', (e: Error) => String(e?.message ?? e));

describeChain.each(['runs.db', 'queue.db'])('a 0.16.0 file (%s) and the run-tombstones gate', (file) => {
  it('is refused a birth before the upgrade, and served after the real upgrade — by this process and by a new one', async () => {
    const path = copyOf(file);
    expect(await birth(store(path), 'gate-before'), 'before the upgrade: refused, and told what to run').toMatch(/gnl upgrade/);
    expect(upgradeWith018At('sqlite', path).filter((x) => x.error)).toEqual([]);   // 0.18's `gnl upgrade`
    const upgrading = store(path);
    await upgrading.upgrade();                                    // then this version's: every step, no helper
    expect(await birth(upgrading, 'gate-after-1'), 'after the upgrade, the same store object serves').toBe('');
    expect(await birth(store(path), 'gate-after-2'), 'a new process serves').toBe('');
  });
});
