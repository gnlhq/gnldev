// `readRun` reads a run in first-write order. A 0.9.0 file read its records by `(created_at, key)`. Brought to this version
// through the documented chain (0.18's `gnl upgrade`, then this version's), every record 0.9.0 wrote reads in the order
// 0.9.0 read it, and a record this version writes after the upgrade follows them.
//
// No longer here: a 0.9.0 process writing into the upgraded file (CHANGELOG, "An earlier version writing after the
// upgrade is not supported": the upgrade requires every older process stopped; test/mixed-0.9.0/rolling.test.ts holds
// that such a process is refused or fails loudly and changes no row), and `runs.put` (CHANGELOG: "`storage.runs` keeps
// the reads ...; its key methods are gone (K34)") — the later write is a real continuation of 0.9.0's unfinished run.
import { readdirSync } from 'node:fs';
import { expect, it } from 'vitest';
import { runDurable, toJournal } from '@gnldev/durable';
import { piiRedactor } from '@gnldev/processors';
import * as S from '../../generate/shapes.mjs';
import { FIXTURES_090, describeChain, openFixture, rawQuery } from '../support.js';

/** The files 0.9.0 wrote run records into. */
const FILES = readdirSync(FIXTURES_090).filter((f) => f.endsWith('.db')).sort()
  .filter((f) => rawQuery(`${FIXTURES_090}${f}`, 'SELECT 1 FROM gnl_run_journal WHERE run_id IS NOT NULL LIMIT 1').length > 0);

/** 0.9.0's own read of every run (sqlite-storage.ts readRun at 0.9.0), from the committed file. */
const on090 = (file: string) => rawQuery<{ run_id: string; key: string }>(`${FIXTURES_090}${file}`,
  'SELECT run_id, key FROM gnl_run_journal WHERE run_id IS NOT NULL ORDER BY run_id, created_at, key');

describeChain('upgrade from 0.9.0 — a run reads in first-write order', () => {
  it('there are fixtures with run records', () => expect(FILES.length).toBeGreaterThan(0));

  it.each(FILES.map((f) => [f]))("%s: 0.9.0's records keep 0.9.0's order after the upgrade", async (file) => {
    const before = on090(file);
    const runs = [...new Set(before.map((r) => r.run_id))];
    expect(runs.length).toBeGreaterThan(0);
    const f = await openFixture(file);
    for (const runId of runs) {
      expect((await f.storage.runs.readRun(runId)).map((e) => e.key)).toEqual(before.filter((r) => r.run_id === runId).map((r) => r.key));
    }
  });

  it("pii.db: what this version writes after the upgrade (the unfinished 0.9.0 run, continued) follows 0.9.0's records, also for a new process", async () => {
    const before = on090('pii.db').filter((r) => r.run_id === S.PII.runId).map((r) => r.key);
    expect(before.length).toBeGreaterThan(0);
    const f = await openFixture('pii.db');
    await runDurable({
      runId: S.PII.runId,
      journal: toJournal(f.storage.runs),
      resourceId: S.PII.resourceId,
      model: S.toolThenTextModel({ toolName: S.PII.toolName, input: { who: S.PII.resourceId } }) as any,
      tools: { [S.PII.toolName]: { description: 'lookup', execute: async () => ({ ...S.PII.toolResult }) } } as any,
      processors: [piiRedactor({ redactToolResults: true })],
      prompt: 'look the customer up',
    });
    const keys = (await f.reopen().runs.readRun(S.PII.runId)).map((e) => e.key);
    expect(keys.length, 'the continuation wrote nothing').toBeGreaterThan(before.length);
    expect(keys.slice(0, before.length)).toEqual(before);
  });
});
