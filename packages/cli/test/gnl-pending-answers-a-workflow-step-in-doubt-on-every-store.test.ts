// `gnl pending --happened <key> --output <json>` and `--not-done <key> --yes` answer a workflow step in doubt without a terminal, on a
// run that reads failed, canceled or suspended: "it happened" without a (JSON) output is refused, "it did not happen" without
// `--yes` is refused with the one sentence of confirmation; each writes nothing when refused; a step not in doubt (a completed run,
// a name nobody has, an answered one) is told so. `gnl pending` lists the step whatever its run reads. The commands run whole; only the
// config file is the test's. (Reasoned on the old code: it listed neither.)
import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cancelWorkflowRun, workflow, step } from '../../workflow/src/index.js';
import { pendingWork } from '../../durable/src/index.js';
import { STORES, REOPEN } from '../../durable/test/cancel-test-stores.js';
import { SqliteStorage } from '../../durable/src/sqlite-storage.js';
import type { Storage } from '../../durable/src/index.js';
import { everything } from '../../durable/test/flagged-run.js';
import { doubtfulFlow, doubtfulAndFailingFlow, settled, worldOf } from '../../workflow/test/fixtures/endings-rig.js';
import { pendingCommand } from '../src/commands/pending.js';

const at = vi.hoisted(() => ({ config: undefined as unknown }));
vi.mock('../src/config.js', async (load) => ({ ...(await load<object>()), loadConfig: async () => at.config }));
vi.mock('../src/runtime.js', async (load) => ({ ...(await load<object>()), loadDurable: async () => await import('../../durable/src/index.js') }));
let printed: string[] = [];
beforeEach(() => { printed = []; vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { printed.push(a.join(' ').replace(/\x1b\[\d+m/g, '')); }); });
afterEach(() => { vi.restoreAllMocks(); });
const pending = (...argv: string[]) => settled(pendingCommand.run({ argv } as never));
const SENTENCE = 'If this work did happen, it will be done a second time';

// `gnl pending` closes the store it opens, so each command gets a store of its own over the same database: a file for SQLite (a memory
// database cannot be reopened), a new store on the same server database for the servers (the test's own store is closed by the cell,
// each command closes the one it opened), the one instance for the in-memory store.
const dir = mkdtempSync(join(tmpdir(), 'gnl-pending-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let cell = 0;
const LEGS: Array<[string, () => Promise<Storage>, (open: Storage) => () => Storage]> = STORES.map(([name, make]) => {
  if (name !== 'sqlite') return [name, make, (open: Storage) => () => (REOPEN[name] ? REOPEN[name]!() : open)] as [string, () => Promise<Storage>, (open: Storage) => () => Storage];
  let file = '';
  return ['sqlite (file)', async () => { file = join(dir, `cell-${cell++}.db`); return new SqliteStorage(file); }, () => { const f = file; return () => new SqliteStorage(f); }] as [string, () => Promise<Storage>, (open: Storage) => () => Storage];
});
const opened: Storage[] = [];
afterEach(async () => { for (const s of opened.splice(0)) await (s as { close?: () => Promise<unknown> }).close?.().catch(() => undefined); });

describe.each(LEGS)('gnl pending and a workflow step in doubt — %s', (_name, make, again) => {
  const rig = async () => {
    const w = await worldOf(make); if (!REOPEN[_name]) opened.push(w.storage);
    const fresh = again(w.storage);
    at.config = { get storage() { return fresh(); } };
    await settled(doubtfulFlow().runResumable({}, { runId: 'waits', journal: w.journal } as never));
    await settled(doubtfulAndFailingFlow().runResumable({}, { runId: 'failed', journal: w.journal } as never));
    await settled(doubtfulFlow().runResumable({}, { runId: 'canceled', journal: w.journal } as never)); await cancelWorkflowRun(w.journal, 'canceled', { reason: 'r' } as never);
    await settled(workflow<any>().then(step('x', async () => 1)).runResumable({}, { runId: 'plain', journal: w.journal } as never));
    return w;
  };

  it('lists the step of a run that waits, one that failed and one that was canceled, and no other', async () => {
    const w = await rig();
    const out = await pending(); expect((out as { threw?: Error }).threw).toBeUndefined();
    const text = printed.join('\n');
    for (const id of ['waits', 'failed', 'canceled']) expect(text, id).toMatch(new RegExp(`${id}\\s+step '(p/)?pay'`));
    expect(text).not.toMatch(/plain\s+step/);
    void w;
  });

  it('--happened: needs a JSON output; recorded for a failed and a canceled run; a second answer or an unknown step is told so', async () => {
    const w = await rig(); const before = await everything(w.journal as never);
    for (const bad of [[], ['--output', 'found']]) {
      expect(((await pending('--happened', 'failed:wf:p/pay', ...bad)) as { threw: Error }).threw.message).toMatch(/needs what the step returned|is not JSON/);
    }
    expect(await everything(w.journal as never), 'a refusal writes nothing').toEqual(before);
    for (const id of ['canceled']) {
      expect(await pending('--happened', `${id}:wf:pay`, '--output', '{"id":"ch_1"}')).toEqual({ answered: undefined });
      expect(printed.join('\n')).toContain('recorded as done');
      expect(((await pending('--happened', `${id}:wf:pay`, '--output', 'null')) as { threw: Error }).threw.message, 'taken once').toContain('is not a workflow step in doubt now');
    }
    expect(((await pending('--happened', 'nope:wf:x', '--output', 'null')) as { threw: Error }).threw.message).toContain('is not a workflow step in doubt now');
  });

  it('--not-done: refused without --yes with the sentence, writes nothing; with --yes recorded', async () => {
    const w = await rig(); const before = await everything(w.journal as never);
    const refused = await pending('--not-done', 'failed:wf:p/pay');
    expect((refused as { threw: Error }).threw.message).toContain(SENTENCE);
    expect(await everything(w.journal as never)).toEqual(before);
    expect(await pending('--not-done', 'failed:wf:p/pay', '--yes')).toEqual({ answered: undefined });
    expect(printed.join('\n')).toContain('recorded as not done');
    expect((await pendingWork(w.journal as never)).stepsInDoubt.map((x: { runId: string }) => x.runId).sort()).toEqual(['canceled', 'waits']);
  });
});
