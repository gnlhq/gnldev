// Ruling R7 (K-1, round 2): a run born on 0.18 whose RECORDED limits contain `approvalScope` resumes on this
// version — the removed name is dropped when it is read from a record, and refused by name only when a
// caller passes it. Measured on the branch (verifier, attack 6): `resumeRun` and `gnl resume` read the
// frozen limits of such a run and refuse it with a TypeError; the first-wins record cannot be rewritten, so
// the run could not be continued that way at all.
//
// The 0.18 runs are the rows a 0.18 process (`main` @ 7cfef901) left in Postgres — two runs born by
// runDurable with `limits: { approvalScope: 'attempt' | 'call', maxToolCalls: 5 }`, suspended on the confirm
// question of a side-effecting tool — captured unedited (outcome-unknown/journal-018-born-with-approval-scope.json)
// and restored into a store this version made.
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { resumeRun, runDurable, createGnl, gnlTool, STAFF } from '../src/index.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { PG_BASE, freshDb, type Db } from './outcome-unknown/harness.js';
import { restore018Upgraded, type Legacy018Tables } from './legacy-018-pg.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(here, 'outcome-unknown', 'journal-018-born-with-approval-scope.json'), 'utf8')) as {
  runs: Array<{ runId: string; scope: 'attempt' | 'call'; asked: string }>; tables: Record<string, unknown[]>;
};

const dbs: Db[] = [];
const stores: PostgresStorage[] = [];
afterEach(async () => {
  for (const s of stores.splice(0)) await s.close?.().catch(() => {});
  dbs.splice(0).forEach((d) => d.drop());
});

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
/** The model 0.18 ran: one `pay` call, then text. */
const model = (): any => ({
  specificationVersion: 'v3', provider: 'scripted', modelId: 'r7', supportedUrls: {},
  doGenerate: async ({ prompt }: any) => ((prompt ?? []).filter((m: any) => m.role === 'tool').length === 0
    ? { content: [{ type: 'tool-call', toolCallId: 'call-pay', toolName: 'pay', input: JSON.stringify({ order: 'A-1' }) }], finishReason: { unified: 'tool-calls', raw: 'tool-calls' }, usage, warnings: [] }
    : { content: [{ type: 'text', text: 'paid' }], finishReason: { unified: 'stop', raw: 'stop' }, usage, warnings: [] }),
});
function payTool() {
  const counter = { n: 0 };
  const pay = gnlTool({ description: 'Charges an order.', inputSchema: z.object({ order: z.string() }), execute: async () => { counter.n++; return { paid: true }; } } as any, { sideEffect: true, confirm: true } as any);
  return { pay, counter };
}

/** A store this version serves, holding the two runs exactly as 0.18 left them: 0.18's own storage makes its tables, the capture goes in, today's `upgrade()` runs. */
async function restored(): Promise<PostgresStorage> {
  const db = freshDb(); dbs.push(db);
  await restore018Upgraded(db.url, { tables: fixture.tables as Legacy018Tables });
  const storage = new PostgresStorage({ connectionString: db.url });
  (storage as any).pool?.on?.('error', () => {});
  stores.push(storage);
  return storage;
}

describe.skipIf(!PG_BASE)('a run born on 0.18 with approvalScope in its recorded limits resumes', () => {
  for (const { runId, scope, asked } of fixture.runs) {
    it(`approvalScope: '${scope}' recorded at birth — resumeRun with the person's answer finishes the run, the tool runs once`, async () => {
      const storage = await restored();
      const { pay, counter } = payTool();
      const outcome = await resumeRun(runId, { journal: storage.runs, model: model(), tools: { pay }, approvals: { [asked]: true }, caller: STAFF } as any)
        .then((r: any) => `text=${r.text} interrupts=${r.interrupts?.length ?? 0}`, (e: Error) => `${e.name}: ${e.message}`);
      expect(outcome, `a run born with approvalScope '${scope}' in its recorded limits cannot be resumed`).toMatch(/^text=paid interrupts=0$/);
      expect(counter.n).toBe(1);
    });

    it(`approvalScope: '${scope}' recorded at birth — the same run continued through createGnl().run finishes, the tool runs once`, async () => {
      const storage = await restored();
      const { pay, counter } = payTool();
      const gnl: any = createGnl({ storage, agents: { pay: { model: model(), tools: { pay } } } } as any);
      const outcome = await gnl.run('pay', { runId, prompt: 'pay order A-1', approvals: { [asked]: true }, caller: STAFF })
        .then((r: any) => `text=${r.text} interrupts=${r.interrupts?.length ?? 0}`, (e: Error) => `${e.name}: ${e.message}`);
      expect(outcome, `a run born with approvalScope '${scope}' in its recorded limits cannot be continued`).toMatch(/^text=paid interrupts=0$/);
      expect(counter.n).toBe(1);
    });
  }

  it('a caller that passes approvalScope is still refused by name', async () => {
    const storage = await restored();
    const { pay, counter } = payTool();
    await expect(runDurable({ runId: 'a-new-run', journal: storage.runs, model: model(), tools: { pay }, prompt: 'pay', limits: { approvalScope: 'attempt' } } as any)).rejects.toThrow(/approvalScope/);
    const { runId, asked } = fixture.runs[0]!;
    await expect(resumeRun(runId, { journal: storage.runs, model: model(), tools: { pay }, approvals: { [asked]: true }, caller: STAFF, limits: { approvalScope: 'call' } } as any)).rejects.toThrow(/approvalScope/);
    expect(counter.n).toBe(0);
  });
});
