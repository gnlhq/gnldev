// Every 0.9.0 file keeps its run status in four flag columns on `gnl_runs` (`suspended`, `failed`,
// `running`, `canceled`). The current code keeps it in the store's `runs` rows and refuses a file an earlier version
// wrote until it is upgraded — the documented refusal (CHANGELOG: "a database holding 0.18's tables is refused
// (`StoreUpgradeRequiredError`) until `gnl upgrade` carries it in place"; "A store written by an earlier release is
// refused with 'upgrade to 0.18 first': run 0.18's `gnl upgrade`, then this release's"), and the documented way through
// (that chain). Proven here on what 0.9.0 itself wrote: every fixture is refused, this version's upgrade alone is refused
// and writes nothing, and after the chain every run reads the status its flags decoded to in 0.9.0.
import { readdirSync } from 'node:fs';
import { expect, it } from 'vitest';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { FIXTURES_090, askUpgrade, copyFixture, describeChain, rawQuery, upgradeWith018 } from '../support.js';

type Flags = { run_id: string; suspended: number; failed: number; running: number; canceled: number };

/** 0.9.0's decoding of the flags, as its `listRuns` read them (`outcomeOfRow`, then `deriveRunStatus`). */
function decoded090(r: Flags): string {
  const outcome = r.canceled ? 'canceled' : r.failed ? 'failed' : r.running ? 'running' : null;
  return outcome === 'canceled' ? 'canceled' : r.suspended ? 'suspended' : outcome ?? 'completed';
}

const FILES = readdirSync(FIXTURES_090).filter((f) => f.endsWith('.db')).sort();

describeChain('upgrade from 0.9.0 — run status', () => {
  it.each(FILES.map((f) => [f]))('%s: refused until upgraded (0.18 first); after the chain, every run reads the status 0.9.0 read', async (file) => {
    const refused = await askUpgrade(file);
    expect(refused.refusal).toMatch(/Upgrade to 0\.18 first/);
    expect(refused.unchanged, 'the refused upgrade wrote to the file').toBe(true);
    const path = copyFixture(file);
    const flags = rawQuery<Flags>(path, 'SELECT run_id, suspended, failed, running, canceled FROM gnl_runs ORDER BY run_id');
    const want = Object.fromEntries(flags.map((r) => [r.run_id, decoded090(r)]));
    const s = new SqliteStorage(path);
    try {
      await expect(s.runs.listRuns()).rejects.toMatchObject({ name: 'StoreUpgradeRequiredError', message: expect.stringMatching(/gnl upgrade/) });
      expect(upgradeWith018(path).filter((x) => x.error)).toEqual([]);
      const ran = await s.upgrade();
      expect(ran.steps.find((x) => x.name === 'legacy-runs')).toMatchObject({ ran: true });
      const got: Record<string, string> = {};
      let cursor: string | undefined;
      do {
        const p = await s.runs.listRuns({ limit: 25, ...(cursor ? { cursor } : {}) });
        for (const r of p.items) got[r.runId] = r.status;
        cursor = p.nextCursor;
      } while (cursor);
      expect(Object.fromEntries(Object.entries(got).filter(([id]) => id in want))).toEqual(want);
      // A run 0.9.0 kept no `gnl_runs` row for (a workflow run: its records only) is given one by the upgrade, owned by staff
      // and listed under `recordless` (CHANGELOG, "Orphan data with no owner row stays staff-only"). Its status is the one
      // 0.9.0 left it in: the workflow fixture's two runs are suspended at their waits (notes090.workflow.results).
      const extra = Object.keys(got).filter((id) => !(id in want));
      const recordless = ((ran.steps.find((x) => x.name === 'legacy-runs')?.detail as { recordless?: string[] } | undefined)?.recordless ?? []);
      expect(extra.filter((id) => !recordless.includes(id)), 'a run 0.9.0 did not list appeared, and the upgrade did not name it').toEqual([]);
      if (file === 'workflow.db') expect(Object.fromEntries(extra.map((id) => [id, got[id]]))).toEqual({ 'wf-void': 'suspended', 'wf-nested': 'suspended' });
      else expect(extra).toEqual([]);
      const cols = rawQuery<{ name: string }>(path, 'PRAGMA table_info(gnl_runs)').map((c) => c.name);
      for (const f of ['suspended', 'failed', 'running', 'canceled']) expect(cols).not.toContain(f);
      expect((await s.upgrade()).steps.filter((x) => x.ran).map((x) => x.name), 'a second upgrade ran a step').toEqual([]);
    } finally {
      await s.close();
    }
  });
});
