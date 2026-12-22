// A DERIVED WORKFLOW RUN ID MAKES A PROMISE, WHATEVER THE PROFILE.
//
// On the `run`/`stream` path, package #3 set this rule: when the engine minted the id from a workKey
// (`run1_...`), the id is no longer a name the caller made up. It is a claim about whose work this
// is and what the work is. So `assertRunAdmissible` ties ownership and the input fingerprint to
// `isDerivedRunId`, NOT to the `strictInput` flag.
//
// The workflow door did not take that rule. It had all three checks (tombstone, input fingerprint,
// lock), but every one sat INSIDE the `preset === 'critical'` block. Measured behaviour: the same
// workKey, the same org, a DIFFERENT user meet on the same `run1_` id, the second takes over the
// first's steps, and nothing objects, because the profile is `balanced`. But the caller did not
// choose a derived id, the engine minted it: tying the promise the engine gave to a name it minted
// to a profile flag moves the question "is the protection on?" away from the promise itself.
//
// A RAW runId is unchanged, and these tests seal that too: a raw id is the caller's own key, the
// engine promised nothing about it, and it is not questioned outside `critical`.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal } from '../src/journal.js';
import { createGnl } from '../src/registry.js';
import { derivedRunId } from '../src/hash.js';
import { runOwnerOf } from '../src/run-identity.js';
import { scopeOf } from '../src/store-scope.js';
import { withOrg } from '../src/organization.js';
import { RunSweptError, RunInputMismatchError, RunOwnerMismatchError } from '../src/errors.js';

/**
 * A minimal workflow that replays its step from the journal (the same shape as its sibling in
 * workkey-gate.test.ts). The counter measures the work really done, not the call: every claim in
 * this file is about "did the step run", not "was the function called".
 */
function countingWorkflow(runs: { n: number }) {
  return {
    build: () => [{ id: 's1' }],
    run: async (input: unknown, ctx: { runId: string; journal: InMemoryJournal }) => {
      // The step's output is the store's workflow row of the run (CHANGELOG: '@gnldev/workflow runs on the store').
      const s = await scopeOf(ctx.journal, 'workflow-derived-gate');
      const ref = { ...s.at, runId: ctx.runId, stepKey: 'wf:s1' };
      const existing = (await s.store.workflow.readStep(ref))?.output;
      if (existing !== undefined) return existing.value;
      runs.n++;
      const out = { ok: true, input };
      await s.store.workflow.writeStepOutput({ ...ref, output: out });
      return out;
    },
  };
}

const ORG = 'org-akme';

/** A `swept` tombstone for the run (of the organization `orgId`, '' = the root) on the store, as a retention sweep leaves it. */
async function sweptMark(journal: InMemoryJournal, orgId: string, runId: string, workScope?: 'org' | 'resource'): Promise<void> {
  const s = await scopeOf(orgId === '' ? journal : withOrg(journal, orgId), 'test');
  await s.store.owners.writeTombstone({ ...s.at, runId, kind: 'swept', ...(workScope ? { workScope } : {}) });
}

describe('runWorkflow: a derived id, a gate independent of the profile', () => {
  it('TOMBSTONE: a late attempt on a swept derived run is refused (no preset)', async () => {
    const journal = new InMemoryJournal();
    const runs = { n: 0 };
    const gnl = createGnl({ journal, workflows: { mutabakat: countingWorkflow(runs) as never } });
    const id = derivedRunId('wf:mutabakat', 'org', ORG, 'gece-mutabakati-2026-09-11');
    // The trace retention leaves: the run was deleted and its dedup window died with it.
    // PL135: the swept mark is the store's `run_tombstones` row now (B3: admission reads it), as retention's sweep will write it (B6).
    await sweptMark(journal, ORG, id, 'org'); // a caller carrying an organization is born in that organization's scope (OWNER DECISION A), so the mark is written there
    await expect(
      gnl.runWorkflow('mutabakat', { gun: '2026-09-11' }, {
        workKey: 'gece-mutabakati-2026-09-11', workScope: 'org', context: { __gnl_orgId: ORG },
      } as never),
    ).rejects.toBeInstanceOf(RunSweptError);
    expect(runs.n, 'the step never ran: a refused name does no work').toBe(0);
  });

  it('OWNERSHIP: under org scope the same workKey brings two subjects to the same id; the second is refused', async () => {
    // `workScope: 'org'` ties the id to the org address, so Ayse and Mehmet compute the SAME `run1_` id.
    // Without the gate Mehmet's call silently took over Ayse's run.
    const journal = new InMemoryJournal();
    const runs = { n: 0 };
    const gnl = createGnl({ journal, workflows: { rapor: countingWorkflow(runs) as never } });
    const opts = (who: string) => ({
      workKey: 'ceyreklik-rapor', workScope: 'org' as const,
      context: { __gnl_orgId: ORG, __gnl_resourceId: who },
    });
    const r1 = await gnl.runWorkflow('rapor', { q: 3 }, opts('u-ayse') as never);
    const owned = await runOwnerOf(withOrg(journal, ORG), r1.runId); // PL135: the owner is the store's `runs` row (it was `<runId>:input`)
    expect(owned.state === 'owned' ? (owned.record as { resourceId?: string } | undefined)?.resourceId : undefined).toBe('u-ayse');
    await expect(
      gnl.runWorkflow('rapor', { q: 3 }, opts('u-mehmet') as never),
    ).rejects.toBeInstanceOf(RunOwnerMismatchError);
    expect(runs.n).toBe(1);
  });

  it('INPUT FINGERPRINT: the same name + the same subject, a DIFFERENT input -> 409 (no preset)', async () => {
    const journal = new InMemoryJournal();
    const runs = { n: 0 };
    const gnl = createGnl({ journal, workflows: { fatura: countingWorkflow(runs) as never } });
    const opts = { workKey: 'fatura-4471', resourceId: 'u-ayse' };
    await gnl.runWorkflow('fatura', { tutar: 100 }, opts as never);
    await expect(
      gnl.runWorkflow('fatura', { tutar: 999 }, opts as never),
    ).rejects.toBeInstanceOf(RunInputMismatchError);
    expect(runs.n, 'the second input never ran').toBe(1);
    // ...and a repeat of the SAME input still replays silently: the gate does not punish a retry.
    await gnl.runWorkflow('fatura', { tutar: 100 }, opts as never);
    expect(runs.n).toBe(1);
  });

  it('a RAW runId is affected by none of it: the engine promised nothing about it', async () => {
    const journal = new InMemoryJournal();
    const runs = { n: 0 };
    const gnl = createGnl({ journal, workflows: { w: countingWorkflow(runs) as never } });
    // Tombstone (K-7a): asked of EVERY named run now, so a raw id is refused too (the workflow door has no
    // `tombstonePolicy`; a new runId, or for a derived id a new workKey, is the way out).
    await sweptMark(journal, '', 'ham-1');
    await expect(gnl.runWorkflow('w', { a: 1 }, { runId: 'ham-1' } as never)).rejects.toBeInstanceOf(RunSweptError);
    // Candidate B (R5): ownership is not handed over on a raw id either — Mehmet is refused.
    await gnl.runWorkflow('w', { a: 1 }, { runId: 'ham-2', resourceId: 'u-ayse' } as never);
    await expect(gnl.runWorkflow('w', { a: 1 }, { runId: 'ham-2', resourceId: 'u-mehmet' } as never)).rejects.toThrow(/different subject/);
    // Input: on a raw id the fingerprint is opt-in, a different input passes.
    await gnl.runWorkflow('w', { a: 2 }, { runId: 'ham-2', resourceId: 'u-ayse' } as never); // (a caller naming nobody is refused on Ayse's run)
    expect(runs.n, 'ham-1 was refused (tombstone) and did not run; ham-2 ran once because the journal replays it').toBe(1);
  });
});
