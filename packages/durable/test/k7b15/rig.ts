// K-7b round 13 (sixth verification, `k7b-dogrulama-6.md`; rulings B94-B99) — shared rig for the k7b15 cells.
import { createRequire } from 'node:module';
import { workflow, step, suspendWorkflow } from '@gnldev/workflow';
import { InMemoryStorage, toJournal, type Storage } from '../../src/index.js';
import { withOrg } from '../../src/organization.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { PostgresStorage } from '../../src/postgres-storage.js';

export const unique = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** In-memory + SQLite always; Postgres when GNL_PG_URL is set (one database per store, dropped after it). */
export function journalStores(ends: Array<() => Promise<unknown> | unknown>): Array<[string, () => Promise<any>]> {
  const stores: Array<[string, () => Promise<any>]> = [
    ['in-memory', async () => toJournal(new InMemoryStorage().runs)],
    ['sqlite', async () => { const s = new SqliteStorage(':memory:'); ends.push(() => s.close()); return toJournal(s.runs); }],
  ];
  const PG_URL = process.env.GNL_PG_URL;
  if (PG_URL) {
    stores.push(['postgres (real)', async () => {
      const pg = createRequire(import.meta.url)('pg');
      const name = `k7b_r13_${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const admin = new pg.Client({ connectionString: PG_URL });
      await admin.connect();
      await admin.query(`CREATE DATABASE ${name}`);
      const u = new URL(PG_URL); u.pathname = `/${name}`;
      const s: Storage = new PostgresStorage({ connectionString: u.toString() }) as unknown as Storage;
      ends.push(async () => { await (s as { close(): Promise<void> }).close(); await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await admin.end(); });
      return toJournal(s.runs);
    }]);
  }
  return stores;
}

export const settle = (p: Promise<any>) => p.then(
  (r: any) => (r && typeof r === 'object' ? { status: r.status ?? (r.suspended ? 'suspended' : r.canceled ? 'canceled' : r.paused ? 'paused' : 'completed'), output: r.output, runId: r.runId as string | undefined } : { status: 'completed', output: r }),
  (e: any) => ({ status: 'error', error: e?.name as string | undefined }),
);

/** The three ways a workflow run gets its id: the engine's critical profile (raw id), a `workKey` (derived id), or a raw id off the critical profile. */
export type Kind = 'critical' | 'workKey' | 'raw';
export const optsOf = (kind: Kind, tag: string) => (kind === 'workKey' ? { workKey: `pay-${tag}`, workScope: 'org', context: { __gnl_orgId: `org-${tag}` } } : { runId: `k7b15-${kind}-${tag}` });
export const presetOf = (kind: Kind) => (kind === 'critical' ? { preset: 'critical' } : {});

/** A hold for the `slow` step: `started` resolves when the step is entered; the step stays open until `release()`. */
export function slowGate() {
  let release!: () => void; let announce!: () => void;
  const started = new Promise<void>((r) => { announce = r; });
  const open = new Promise<void>((r) => { release = r; });
  return { started, open, announce, release };
}

/**
 * A workflow that suspends at `ask` until it is resumed with `{ ok: true }`, then runs `slow` and `last`.
 * `slow` sleeps `ms`; given a `gate` it instead announces it has started and stays open until the gate is released.
 */
export function askWorkflow(seen: unknown[], ms = 0, gate?: ReturnType<typeof slowGate>) {
  return workflow<any>()
    .then(step('ask', async (i: any, ctx: any) => {
      const ok = ctx?.resumeData ? await ctx.resumeData('ok') : undefined;
      if (ok === undefined) suspendWorkflow('ok', {});
      seen.push({ ask: i?.amount });
      return { charged: i?.amount };
    }))
    .then(step('slow', async (i: any) => { seen.push({ slow: i?.charged }); if (gate) { gate.announce(); await gate.open; } else if (ms) await sleep(ms); return i; }))
    .then(step('last', async (i: any) => { seen.push({ last: i?.charged }); return i; }));
}

/**
 * The journal a run of `opts` is read and cancelled through. A caller carrying an organization is born in that
 * organization's scope (owner decision A), so the root journal does not see the run: read it through the org's view.
 */
export const viewFor = (j: any, opts: { context?: { __gnl_orgId?: string } }) => (opts.context?.__gnl_orgId ? withOrg(j, opts.context.__gnl_orgId) : j);
