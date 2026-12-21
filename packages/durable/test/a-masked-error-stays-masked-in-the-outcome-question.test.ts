// K-1 round 4, R29 (3): masking inside the outcome question on the SIDE-EFFECTING throw path.
//
// tool-error-mask*.test.ts declare `sideEffect: false` on their tools, so a side-effecting body that THROWS (whose
// outcome is unknown and which now ends the run on OutcomeUnknownError) had no masking test of its own. Here a
// `sideEffect: true` tool throws an error whose text holds a secret (an email), with a `processToolError` mask
// configured. The secret must be in NONE of: the OutcomeUnknownError the caller receives (message, String(), detail,
// serialised form), the pendingWork().inDoubt entry (record and everything `gnl pending` reads from it), the store
// (every table), the model's input on every step. The masked form must be there (the journal's tool record), so the
// test cannot pass by dropping the text. Both runDurable and streamDurable; the REST/chat door adds nothing here
// (it passes the same `processors`).
// In-memory journal: the claim is about what is written and thrown, not about a process boundary.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { stepCountIs } from 'ai';
import { z } from 'zod';
import { InMemoryJournal, runDurable, streamDurable, OutcomeUnknownError, pendingWork } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { engineOf } from '../src/store/port.js';
import type { SqlEngine } from '../src/store/sql-dialect/dialect.js';
import { readToolEntry } from './store-seed.js';
import { createMockModel, toolCallResult, finalTextResult, countToolResults } from './mock.js';

beforeAll(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });

const SECRET = 'ayse@acme.com';
const MASKED = '[REDACTED_EMAIL]';
const mask = { name: 'mask', processToolError: ({ error }: { error: string }) => ({ error: error.replaceAll(SECRET, MASKED) }) };

function scenario(runId: string) {
  const journal = new InMemoryJournal();
  const seenByModel: string[] = [];
  const effects: number[] = [];
  const model = createMockModel(async ({ prompt }: any) => {
    seenByModel.push(JSON.stringify(prompt));
    return countToolResults(prompt) === 0 ? toolCallResult('refund', 'call-1', { amount: 5 }) : finalTextResult('done');
  });
  const tools = {
    refund: {
      description: 'refund', inputSchema: z.object({ amount: z.number() }), sideEffect: true,
      execute: async () => { effects.push(1); throw new Error(`gateway rejected the refund for ${SECRET}`); },
    },
  };
  const args = { runId, journal, model, tools, processors: [mask], prompt: 'refund 5', stopWhen: stepCountIs(4) } as any;
  return { journal, seenByModel, effects, args };
}

/** Every place the secret could be read from, as one text per place. */
async function surfaces(s: ReturnType<typeof scenario>, runId: string, caught: unknown) {
  const e = caught as any;
  const pending = await pendingWork(s.journal);
  const call = pending.inDoubt.find((c) => c.runId === runId);
  const dump: Record<string, string> = {};
  // Every row of every table of the store (what "every journal key" was): the store holds the run's records in tables.
  const sc = await scopeOf(s.journal, 'a-masked-error');
  const eng = engineOf(sc.store) as SqlEngine;
  const names = (await eng.query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)).rows.map((r: any) => String(r.name));
  for (const name of names) {
    const rows = (await eng.query(`SELECT * FROM "${name}"`)).rows;
    dump[name] = JSON.stringify(rows, (_k, v) => (typeof v === 'bigint' ? String(v) : v instanceof Uint8Array ? Buffer.from(v).toString('latin1') : v));
  }
  const flat = (v: unknown) => { try { return JSON.stringify(v, Object.getOwnPropertyNames(Object(v))); } catch { return String(v); } };
  return {
    call,
    texts: {
      'OutcomeUnknownError.message': String(e?.message), 'String(error)': String(e), 'error.stack': String(e?.stack),
      'error.detail': JSON.stringify(e?.detail ?? null), 'error (own properties)': flat(e),
      'pendingWork().inDoubt (whole entry)': JSON.stringify(pending.inDoubt),
      'store (every table)': JSON.stringify(dump),
      'model input (every step)': s.seenByModel.join('\n'),
    } as Record<string, string>,
    toolRecord: await readToolEntry(s.journal as never, runId, `${runId}:tool:${call?.key.split(':tool:')[1] ?? ''}`),
  };
}

function expectMasked(r: Awaited<ReturnType<typeof surfaces>>, caught: unknown) {
  expect(caught, 'the run ends on the outcome question').toBeInstanceOf(OutcomeUnknownError);
  expect(r.call, 'the call is listed in doubt').toBeDefined();
  for (const [where, text] of Object.entries(r.texts)) expect(text, `the secret reached: ${where}`).not.toContain(SECRET);
  // The masked form IS there: the journal's tool record carries the processed text (not a dropped one).
  expect(JSON.stringify(r.call!.record), 'the in-doubt entry names what happened, masked').toContain(MASKED);
  expect(r.texts['store (every table)']).toContain(MASKED);
}

describe('a masked tool error stays masked in the outcome question (sideEffect: true, the body threw)', () => {
  it('runDurable', async () => {
    const s = scenario('mk-gen');
    const caught = await runDurable(s.args).then(() => undefined, (e) => e);
    expect(s.effects, 'the body ran once').toHaveLength(1);
    expectMasked(await surfaces(s, 'mk-gen', caught), caught);
    // a second turn asks the same question: still masked, and the body does not run again
    const again = await runDurable(s.args).then(() => undefined, (e) => e);
    expect(s.effects).toHaveLength(1);
    expectMasked(await surfaces(s, 'mk-gen', again), again);
  });

  it('streamDurable', async () => {
    const s = scenario('mk-str');
    let caught: unknown;
    try { await (await streamDurable(s.args)).text; } catch (e) { caught = e; }
    expect(s.effects, 'the body ran once').toHaveLength(1);
    expectMasked(await surfaces(s, 'mk-str', caught), caught);
    let again: unknown;
    try { await (await streamDurable(s.args)).text; } catch (e) { again = e; }
    expect(s.effects).toHaveLength(1);
    expectMasked(await surfaces(s, 'mk-str', again), again);
  });

  it('control: with no processor the same scenario carries the raw text (the assertions above can fail)', async () => {
    const s = scenario('mk-ctl');
    const caught = await runDurable({ ...s.args, processors: [] }).then(() => undefined, (e) => e);
    const r = await surfaces(s, 'mk-ctl', caught);
    expect(r.texts['store (every table)']).toContain(SECRET);
  });
});
