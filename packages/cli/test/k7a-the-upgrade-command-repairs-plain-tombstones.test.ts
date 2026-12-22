// K-7a, ruling X2 at the CLI: `gnl upgrade` on the database 0.18 left holding plain-id tombstones (runs 0.18 swept, written by
// the real 0.18 package) converts them in its `legacy-tombstones` step; afterwards those ids are refused with `RunSweptError`
// and no side effect runs again. Before the upgrade `--list` says the step is pending.
//
// 0.18's own marker (`run_tombstones_current`) and the `run-tombstones` step name are gone (CHANGELOG: "no 0.18 step name
// remains"; the marker is not read), so the case "a CURRENT store holding plain-id tombstones, repaired by `--only
// run-tombstones`" no longer exists: a store holding 0.18's tables is not served at all until the upgrade, and the upgrade
// converts every tombstone with it. The promise this file keeps is the user-facing half: a swept id stays refused after `gnl upgrade`.
//
// PROPOSED SURFACE: none new (`upgradeCommand.run({ argv: [] })`, the output names the step).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
// The store, the 0.18 world and the command all run on ONE copy of the package (the source): two copies do not share a store's port.
import * as durable from '../../durable/src/index.js';
import { newDueStore, seedRuns, attempt, type DueStore } from '../../durable/test/k7a/due-store.js';

const loadConfig = vi.fn();
vi.mock('../src/config.js', () => ({ loadConfig: (...a: unknown[]) => loadConfig(...a) }));
vi.mock('../src/runtime.js', async (orig) => ({ ...(await orig<object>()), loadDurable: async () => durable }));
const { upgradeCommand } = await import('../src/commands/upgrade.js');

let logged: string[] = [];
let store: DueStore | undefined;
beforeEach(() => { logged = []; vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logged.push(a.join(' ')); }); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(async () => { vi.restoreAllMocks(); loadConfig.mockReset(); process.exitCode = undefined; await store?.drop(); store = undefined; });

describe('gnl upgrade on a 0.18 database holding plain-id tombstones', () => {
  it('runs legacy-tombstones with the rest, and the swept ids are refused with RunSweptError afterwards; --list says the step is pending first', async () => {
    store = await newDueStore('sqlite');
    const swept = ['cli-swept-1', 'cli-swept-2'];
    await seedRuns(store, { live: ['cli-live'], swept }, { upgrade: false });
    loadConfig.mockImplementation(async () => ({ storage: store!.open() })); // each command closes its store
    await upgradeCommand.run({ argv: ['--list'] });
    expect(logged.join('\n'), '--list: the step is pending').toMatch(/pending[\s\S]*legacy-tombstones/);
    logged = [];
    await upgradeCommand.run({ argv: [] });
    expect(logged.join('\n'), 'the step ran').toMatch(/ran[\s\S]*legacy-tombstones/);
    for (const id of swept) {
      const a = await attempt(store, id);
      expect([a.outcome, a.added], `${id} after gnl upgrade`).toEqual(['RunSweptError', 0]);
    }
  });
});
