// K-7a, ruling X3: 0.18 data that includes swept runs is adopted into an organization (`adoptIntoOrg`), then the
// run-tombstones step runs. The organization's swept ids must be refused INSIDE the organization (a birth through the
// organization's view), and no tombstone for them may sit in the root partition: the step places each tombstone in the
// partition and under the digest that a birth in THAT scope reads — whether or not the organization is registered.
//
// The 0.18 world is real (written by the published 0.18 package, then upgraded: a 0.18 database is refused until
// `upgrade()`, so the adoption runs on the upgraded store); the adoption is a real `adoptIntoOrg` on a real store; `allowUnregistered` is the case that was wrong, the registered organization is the sibling.
//
// PROPOSED SURFACE: none new.
// Real stores: SQLite file always, Postgres when GNL_PG_URL is set.
import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { toJournal, withOrg } from '../src/index.js';
import { newDueStore, seedRuns, birthOn, kindsAvailable, closeAdmin, type DueStore, type Kind } from './k7a/due-store.js';
import { registerOrganizationOnStore } from '../src/index.js';
import { readRunTombstone } from '../src/run-tombstone.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';

vi.spyOn(console, 'warn').mockImplementation(() => {});
const stores: DueStore[] = [];
afterEach(async () => { for (const s of stores.splice(0)) await s.drop(); });
afterAll(async () => { await closeAdmin(); });


describe.each(kindsAvailable())('adopted swept runs stay swept inside the organization — %s', (kind: Kind) => {
  for (const registered of [false, true]) {
    it(`${registered ? 'a REGISTERED organization (sibling)' : 'an unregistered organization (allowUnregistered)'}: after the upgrade and the adoption, the swept ids are refused through the organization's view; no tombstone for them sits in the root partition`, { timeout: 120_000 }, async () => {
      const store = await newDueStore(kind); stores.push(store);
      const swept = ['adopt-swept-1', 'adopt-swept-2', 'adopt-swept-3'];
      await seedRuns(store, { live: ['adopt-live-1'], swept });
      // seedRuns upgrades the 0.18 world: its swept ids are now the store's tombstone rows in the root partition.
      const s = store.open();
      try {
        if (registered) await registerOrganizationOnStore(toJournal(s.runs), 'acme');
        await (s as any).adoptIntoOrg('acme', { allowInFlight: true, ...(registered ? {} : { allowUnregistered: true }) });
        const root: any = toJournal(s.runs);
        // The tombstone a birth in the organization's scope reads is the store's row of the id as the organization names it.
        for (const id of swept) expect(await readRunTombstone(withOrg(root, 'acme'), id), `${id}: its tombstone is in the organization's partition`).toBeDefined();
        const sc = (await scopeOf(root, 'rows')).store; const eng = engineOf(sc) as SqlEngine;
        const n = async (org: string) => eng.dialect.readInt((await eng.query(`SELECT COUNT(*) AS n FROM ${eng.dialect.table('run_tombstones')} WHERE org_id = $1`, [org])).rows[0]!.n)!;
        expect(await n('acme'), 'one per swept id in the organization\'s partition').toBe(swept.length);
        expect(await n(''), 'no swept-run tombstone of the organization sits in the root partition').toBe(0);
      } finally { await store.release(); }
      // A birth inside the organization.
      const org = store.open();
      try {
        for (const id of swept) {
          const before = await store.ledger.count(id);
          const outcome = await birthOn(store, org, id, { journal: withOrg(toJournal(org.runs), 'acme') }).then(() => 'ran', (e: { name?: string }) => e?.name ?? 'error');
          expect([outcome, (await store.ledger.count(id)) - before], `${id}: a birth through the organization's view`).toEqual(['RunSweptError', 0]);
        }
      } finally { await store.release(); }
    });
  }
});
