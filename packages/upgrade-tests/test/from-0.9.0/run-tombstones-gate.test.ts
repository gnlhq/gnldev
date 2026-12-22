// K-7a, ruling X8, for 0.9.0: a file 0.9.0 left, opened by this version, is REFUSED a run's birth before the upgrade and
// SERVED after the REAL upgrade — the documented chain for a store older than 0.18 (0.18's `gnl upgrade`, then this
// version's `storage.upgrade()`, every step) — nothing here writes a marker by hand. It uses `copyFixture`, the file as
// 0.9.0 left it, and runs each half itself.
//
// PROPOSED SURFACE: none new. "Refused" = an error whose message names `gnl upgrade`; "served" = the birth succeeds.
import { it, expect, afterEach } from 'vitest';
import { claimRunOwner, toJournal, user } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { copyFixture, describeChain, upgradeWith018 } from '../support.js';

const open: SqliteStorage[] = [];
afterEach(async () => { for (const s of open.splice(0)) await s.close().catch(() => undefined); });
const store = (path: string) => { const s = new SqliteStorage(path); open.push(s); return s; };
const birth = (s: SqliteStorage, id: string) => claimRunOwner(toJournal(s.runs) as never, id, user('probe')).then(() => '', (e: Error) => String(e?.message ?? e));

describeChain.each(['pii.db', 'memory.db', 'queue-dead.db'])('a 0.9.0 file (%s) and the run-tombstones gate', (file) => {
  it('is refused a birth before the upgrade, and served after the real upgrade — by this process and by a new one', async () => {
    const path = copyFixture(file);
    const before = await birth(store(path), 'gate-before');
    expect(before, 'before the upgrade: refused, and told what to run').toMatch(/gnl upgrade/);
    const upgrading = store(path);
    await expect(upgrading.upgrade(), 'this version alone refuses a store older than 0.18').rejects.toThrow(/Upgrade to 0\.18 first/);
    expect(upgradeWith018(path).filter((x) => x.error)).toEqual([]);  // 0.18's own upgrade (the published 0.18.0)
    await upgrading.upgrade();                                    // then this version's REAL upgrade: every step, no helper
    expect(await birth(upgrading, 'gate-after-1'), 'after the upgrade, the same store object serves').toBe('');
    expect(await birth(store(path), 'gate-after-2'), 'a new process serves').toBe('');
  });
});
