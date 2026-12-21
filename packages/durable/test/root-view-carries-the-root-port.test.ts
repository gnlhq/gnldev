// B2: a `withRootScope` view carries the store's port bound to the root (`org_id = ''`), the way a `withOrg` view
// carries the organization's. Through it the root's records are read and an organization's never are; a source the
// store did not make gives a view with no port, refused by name as everywhere.
import { describe, it, expect } from 'vitest';
import {
  InMemoryJournal, withOrg, withRootScope, getRunCost, readPricing, readPricingRecord, writePricing, readPolicy, writePolicy,
  type Journal, type JournalReader, type PricingDoc,
} from '../src/index.js';
import { StorePortMissingError } from '../src/store/errors.js';
import { seedModelStep } from './store-seed.js';

const ROOT: PricingDoc = { version: 1, models: { 'root/model': { inputPer1M: 1, outputPer1M: 2 } } };
const ACME: PricingDoc = { version: 1, models: { 'acme/model': { inputPer1M: 7, outputPer1M: 7 } } };

describe('withRootScope carries the root view\'s port', () => {
  it('reads the root\'s records and never an organization\'s', async () => {
    const j = new InMemoryJournal();
    await writePricing(withOrg(j, 'acme'), ACME);
    await writePolicy(withOrg(j, 'acme'), { version: 1, rules: [{ tool: '*', action: 'deny' }] });
    const root = withRootScope(j);

    // Only an organization holds a document: the root view sees none of it.
    expect(await readPricing(root)).toBeUndefined();
    expect(await readPricingRecord(root)).toBeUndefined();
    expect(await readPolicy(root)).toBeUndefined();

    await writePricing(j, ROOT);
    expect(await readPricing(root)).toEqual(ROOT);
    expect((await readPricingRecord(root))?.doc).toEqual(ROOT);
    // The organization's view of the root view is the organization's (the composition rule), still its own row.
    expect(await readPricing(withOrg(root, 'acme'))).toEqual(ACME);
  });

  it('prices a run by the root\'s document through getRunCost', async () => {
    const j = new InMemoryJournal();
    await writePricing(j, ROOT);
    await writePricing(withOrg(j, 'acme'), { version: 1, models: { 'root/model': { inputPer1M: 1000, outputPer1M: 1000 } } });
    await seedModelStep(j, 'r1', { usage: { inputTokens: 1_000_000, outputTokens: 1_000_000, totalTokens: 2_000_000 }, response: { modelId: 'root/model' } });
    expect((await getRunCost(withRootScope(j), 'r1')).costUsd).toBe(3);
  });

  it('a source the store did not make gives a view with no port: refused, naming the way out', async () => {
    const real = new InMemoryJournal();
    const handMade = { readRun: (r: string) => real.readRun(r), listRuns: () => real.listRuns() };
    const root = withRootScope(handMade as unknown as Journal & JournalReader);
    // The view itself still works as today (the run reads it was given go through; the key-value port is gone, CHANGELOG).
    await seedModelStep(real, 'r1', { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
    const listed: any = await root.listRuns!();
    expect((Array.isArray(listed) ? listed : listed.items).map((r: any) => r.runId)).toEqual(['r1']);
    await expect(readPricing(root)).rejects.toBeInstanceOf(StorePortMissingError);
    await expect(getRunCost(root, 'r1')).rejects.toThrow(/getRunCost .*pass `pricing`.*toJournal\(store\)/);
    expect((await getRunCost(root, 'r1', { pricing: {} })).costUsd).toBe(0);
  });
});
