// K-7a, ruling X8, for 0.9.0: a file 0.9.0 left, opened by this version, is REFUSED a run's birth before the upgrade and
// SERVED after the REAL upgrade (`storage.upgrade()`, every step, as `gnl upgrade` runs them) — nothing here writes the
// "current" marker by hand. (support.ts's `openFixture` writes it for the tests that need a store they can use without
// upgrading; this file deliberately does not go through it: it uses `copyFixture`, the file as 0.9.0 left it.)
//
// PROPOSED SURFACE: none new. "Refused" = an error whose message names `gnl upgrade`; "served" = the birth succeeds.
import { describe, it, expect, afterEach } from 'vitest';
import { claimRunOwner, toJournal, user } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { copyFixture } from '../support.js';

const open: SqliteStorage[] = [];
afterEach(async () => { for (const s of open.splice(0)) await s.close().catch(() => undefined); });
const store = (path: string) => { const s = new SqliteStorage(path); open.push(s); return s; };
const birth = (s: SqliteStorage, id: string) => claimRunOwner(toJournal(s.runs) as never, id, user('probe')).then(() => '', (e: Error) => String(e?.message ?? e));

describe.each(['pii.db', 'memory.db', 'queue-dead.db'])('a 0.9.0 file (%s) and the run-tombstones gate', (file) => {
  it('is refused a birth before the upgrade, and served after the real upgrade — by this process and by a new one', async () => {
    const path = copyFixture(file);
    const before = await birth(store(path), 'gate-before');
    expect(before, 'before the upgrade: refused, and told what to run').toMatch(/gnl upgrade/);
    const upgrading = store(path);
    await upgrading.upgrade();                                    // the REAL upgrade: every step, no helper
    expect(await birth(upgrading, 'gate-after-1'), 'after the upgrade, the same store object serves').toBe('');
    expect(await birth(store(path), 'gate-after-2'), 'a new process serves').toBe('');
  });
});
