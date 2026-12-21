// `gnl calls recover <runId> <toolCallId>` — a call that was executing when its run ended, settled from outside by the
// tool's recover() or the operator's own verdict, through @gnldev/durable's `recoverEndedRunCall`. The world: a run that
// completed with its call `c1` executing under a holder that stopped renewing (written through the store's own
// operations), read back from the store's call row. Refusals write nothing and exit 1; a bad flag form writes nothing.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
// The store, the seeding helpers and the command all run on ONE copy of the package (the source): two copies do not share a store's port.
import { execFileSync } from 'node:child_process';
import * as durable from '../../durable/src/index.js';
import { completeRunOnStore } from '../../durable/src/outcome.js';
import { scopeOf } from '../../durable/src/store-scope.js';
import { seedModelStep, seedRunningCall } from '../../durable/test/store-seed.js';
import { eraseSides, facts, hash, ageSide } from '../../durable/test/store/tool-calls/fixture.js';

const loadConfig = vi.fn();
vi.mock('../src/config.js', () => ({ loadConfig: (...a: unknown[]) => loadConfig(...a) }));
vi.mock('../src/runtime.js', async (orig) => ({ ...(await orig<object>()), loadDurable: async () => durable }));
const { callsCommand } = await import('../src/commands/calls.js');
const { pendingCommand } = await import('../src/commands/pending.js');

const toolStep = { content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'charge', input: JSON.stringify({ id: 'A' }) }] };
let logged: string[] = [];
beforeEach(() => {
  logged = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logged.push(a.join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { logged.push(a.join(' ')); });
});
afterEach(() => { vi.restoreAllMocks(); loadConfig.mockReset(); process.exitCode = undefined; });

/** A store with a completed run `r1` whose call `c1` is executing (`ageMs`: its holder stopped renewing that long ago). */
async function world(ageMs: number, tools: Record<string, unknown> = {}) {
  const storage = new durable.InMemoryStorage();
  const j = durable.toJournal(storage.runs);
  const epoch = await seedModelStep(j, 'r1', toolStep, { end: 'open', entityName: 'shop' });
  await seedRunningCall(j, 'r1', epoch, 'c1', { toolName: 'charge', idempotencyKey: 'k-r1', claimTtlMs: 1_000, ...(ageMs ? { ageMs } : {}) });
  await completeRunOnStore(j as never, 'r1', epoch);
  loadConfig.mockResolvedValue({ storage, agents: { shop: { tools } } });
  return j;
}
async function state(j: unknown): Promise<string | undefined> {
  const s = await scopeOf(j as never, 'test');
  return (await s.store.toolCalls.readCall({ ...s.at, callId: 'c-r1-c1' } as never))?.state;
}
const run = (...argv: string[]) => callsCommand.run({ argv: [...argv, '--config', 'gnl.config.ts'] });

describe('gnl calls recover', () => {
  it('--ran writes the operator\'s verdict: the call is succeeded', async () => {
    const j = await world(60_000);
    await run('recover', 'r1', 'c1', '--ran', '--note', 'seen in the gateway');
    expect(await state(j)).toBe('succeeded');
    expect(process.exitCode).toBeUndefined();
    expect(logged.join('\n')).toMatch(/recorded as done/);
  });

  it('--not-run without --yes is refused with the confirmation sentence and writes nothing; with --yes it is recorded', async () => {
    const j = await world(60_000);
    await expect(run('recover', 'r1', 'c1', '--not-run')).rejects.toThrow(durable.DID_NOT_RUN_CONFIRMATION);
    expect(await state(j)).toBe('running');
    await run('recover', 'r1', 'c1', '--not-run', '--yes');
    expect(await state(j)).toBe('canceled');
    expect(logged.join('\n')).toMatch(/recorded as not done/);
  });

  it('--ran and --not-run together are two answers: refused, nothing read or written', async () => {
    const j = await world(60_000);
    await expect(run('recover', 'r1', 'c1', '--ran', '--not-run', '--yes')).rejects.toThrow(/two answers/);
    expect(await state(j)).toBe('running');
  });

  it('a call whose holder is still alive is refused (exit 1), nothing written', async () => {
    const j = await world(0);
    await run('recover', 'r1', 'c1', '--not-run', '--yes');
    expect(process.exitCode).toBe(1);
    expect(logged.join('\n')).toMatch(/holder.*alive/);
    expect(await state(j)).toBe('running');
  });

  it('no flag: the run\'s agent\'s tool recover() is asked; found settles the call', async () => {
    const j = await world(60_000, { charge: { recover: async () => ({ done: true, output: { charged: 'A' } }) } });
    await run('recover', 'r1', 'c1');
    expect(await state(j)).toBe('succeeded');
  });

  it('no flag and a tool without recover(): no verdict, nothing written, exit 1', async () => {
    const j = await world(60_000, { charge: {} });
    await run('recover', 'r1', 'c1');
    expect(process.exitCode).toBe(1);
    expect(logged.join('\n')).toMatch(/no verdict/);
    expect(await state(j)).toBe('running');
  });

  it('an unknown call writes nothing and says so (exit 1)', async () => {
    const j = await world(60_000);
    await run('recover', 'r1', 'nope', '--ran');
    expect(process.exitCode).toBe(1);
    expect(logged.join('\n')).toMatch(/no call with this id/);
    expect(await state(j)).toBe('running');
  });

  it('a run with no final ending sends the operator to `gnl pending`', async () => {
    const storage = new durable.InMemoryStorage();
    const j = durable.toJournal(storage.runs);
    const epoch = await seedModelStep(j, 'r1', toolStep, { end: 'open' });
    await seedRunningCall(j, 'r1', epoch, 'c1', { toolName: 'charge', idempotencyKey: 'k', claimTtlMs: 1_000, ageMs: 60_000 });
    loadConfig.mockResolvedValue({ storage, agents: {} });
    await run('recover', 'r1', 'c1', '--ran');
    expect(process.exitCode).toBe(1);
    expect(logged.join('\n')).toMatch(/gnl pending/);
    expect(await state(j)).toBe('running');
  });

  it('missing arguments are a usage error', async () => {
    await expect(callsCommand.run({ argv: ['recover', 'r1'] })).rejects.toThrow(/gnl calls: gnl calls recover/);
  });
});

describe('gnl calls recover --claim (an erased claim with no call row)', () => {
  /** A duplicate-marker claim whose run was deleted while its call was in flight: kept `erased` with its holder. */
  async function erased(o: { ageMs?: number; scopeId?: string; toolName?: string; ttlMs?: number } = {}) {
    const storage = new durable.InMemoryStorage();
    const j = durable.toJournal(storage.runs);
    const s = await scopeOf(j, 'test');
    const scopeId = o.scopeId ?? 'r1';
    const toolName = o.toolName ?? 'charge';
    const epoch = await seedModelStep(j, 'r1', toolStep, { end: 'open' });
    const taken = await s.store.toolCalls.takeClaim({ ...s.at, runId: 'r1', attemptEpoch: epoch, call: facts('r1', 'c1', { toolName }), claimTtlMs: o.ttlMs ?? 1_000, holdId: 'h-1' } as never);
    if (taken.outcome !== 'taken') throw new Error(JSON.stringify(taken));
    const side = { kind: 'dup', scopeKind: 'request', scopeId, toolName, digest: hash(7) };
    expect(await s.store.toolCalls.claimSide({ ...s.at, runId: 'r1', holder: taken.holder, claimTtlMs: o.ttlMs ?? 1_000, side: side as never, toolCallId: 'c1' } as never)).toEqual({ outcome: 'claimed' });
    await eraseSides(s.store, '');
    await completeRunOnStore(j as never, 'r1', epoch);
    if (o.ageMs) await ageSide(s.store, '', o.ageMs);
    loadConfig.mockResolvedValue({ storage, agents: {} });
    return { j, read: async () => s.store.toolCalls.readSide({ ...s.at, ...side } as never) };
  }
  const listing = async (j: unknown) => (await durable.pendingWork(j as never)).erasedClaims;
  /** The printed `recover` line read word by word the way a shell reads it, without its trailing verdict choice. */
  const wordsOf = (line: string): string[] => {
    const cmd = line.replace(/ \(--ran \| --not-run --yes\)$/, '');
    const out = execFileSync('bash', ['-c', `for a in ${cmd}; do printf '%s\\0' "$a"; done`], { encoding: 'utf8' });
    return out.split('\0').slice(0, -1);
  };
  /** What `gnl pending --json` printed for the erased claims. */
  async function pendingJson(): Promise<{ blocking: boolean; erasedClaims: Array<{ recover: string; keyHash: string; scope?: string; holderAlive: boolean }> }> {
    logged = [];
    await pendingCommand.run({ argv: ['--json', '--config', 'gnl.config.ts'] });
    return JSON.parse(logged.join('\n'));
  }

  it('gnl pending lists the claim under its own heading with the exact line, does not block, and the exit code is not 2', async () => {
    await erased({ ageMs: 3_600_000 });
    logged = [];
    await pendingCommand.run({ argv: ['--config', 'gnl.config.ts'] });
    const text = logged.join('\n');
    expect(text).toMatch(/erased claims in doubt — do not block/);
    expect(text).toMatch(/gnl calls recover --claim dup request r1 charge [0-9a-f]{64} \(--ran \| --not-run --yes\)/);
    expect(process.exitCode).not.toBe(2);
    const j = await pendingJson();
    expect(j.blocking).toBe(false);
    expect(j.erasedClaims).toHaveLength(1);
    expect(j.erasedClaims[0]!.recover).toMatch(/--claim dup request r1 charge /);
  });

  it('the printed line, read as a shell reads it and run with --ran, finds the row and answers ran; it leaves the list', async () => {
    const { j, read } = await erased({ ageMs: 3_600_000 });
    const [claim] = await listing(j);
    const words = wordsOf((await pendingJson()).erasedClaims[0]!.recover);
    expect(words.slice(0, 4)).toEqual(['gnl', 'calls', 'recover', '--claim']);
    expect(words[8]).toBe(claim!.keyHash);
    await run(...words.slice(2), '--ran');
    expect(logged.join('\n')).toMatch(/recorded as done/);
    expect((await read())!.settledAt).not.toBeNull();
    expect(await listing(j)).toEqual([]);
  });

  it('the same line with --not-run --yes deletes the row once its holder is gone; it leaves the list', async () => {
    const { j, read } = await erased({ ageMs: 3_600_000 });
    const words = wordsOf((await pendingJson()).erasedClaims[0]!.recover);
    await run(...words.slice(2), '--not-run', '--yes');
    expect(logged.join('\n')).toMatch(/recorded as not done/);
    expect(await read()).toBeUndefined();
    expect(await listing(j)).toEqual([]);
  });

  it('a holder that still renews: listed alive, the line carries the refusal note, "did not run" is refused (exit 1) and nothing is written', async () => {
    const { j, read } = await erased({ ttlMs: 600_000 });
    expect((await listing(j))[0]).toMatchObject({ holderAlive: true });
    logged = [];
    await pendingCommand.run({ argv: ['--config', 'gnl.config.ts'] });
    expect(logged.join('\n')).toMatch(/its holder is alive: "it did not run" is refused until it ends/);
    const words = wordsOf((await pendingJson()).erasedClaims[0]!.recover);
    await run(...words.slice(2), '--not-run', '--yes');
    expect(process.exitCode).toBe(1);
    expect(logged.join('\n')).toMatch(/holder.*alive/);
    expect((await read())!.state).toBe('erased');
  });

  it('a scope id and a tool name with spaces and quotes are quoted in the line and read back intact', async () => {
    const scopeId = `my run's "x" y`;
    const toolName = `charge it's "now"`;
    const { j, read } = await erased({ ageMs: 3_600_000, scopeId, toolName });
    const [claim] = await listing(j);
    expect(claim).toMatchObject({ scopeId, toolName });
    const words = wordsOf((await pendingJson()).erasedClaims[0]!.recover);
    expect(words.slice(6, 9)).toEqual([scopeId, toolName, claim!.keyHash]);
    await run(...words.slice(2), '--ran');
    expect((await read())!.settledAt).not.toBeNull();
  });

  it('it takes only the operator\'s verdict: none, a bare --not-run, or a note is refused before anything is read', async () => {
    const { j, read } = await erased({ ageMs: 3_600_000 });
    const [c] = await listing(j);
    const key = ['dup', 'request', 'r1', 'charge', c!.keyHash];
    await expect(run('recover', '--claim', ...key)).rejects.toThrow(/give your verdict/);
    await expect(run('recover', '--claim', ...key, '--not-run')).rejects.toThrow(durable.DID_NOT_RUN_CONFIRMATION);
    await expect(run('recover', '--claim', ...key, '--ran', '--note', 'x')).rejects.toThrow(/--note has nowhere to be kept/);
    expect((await read())!.settledAt).toBeNull();
  });

  it('an unknown key writes nothing and says so; an incomplete key is a usage error', async () => {
    await erased();
    await run('recover', '--claim', 'dup', 'request', 'r1', 'charge', 'ab'.repeat(32), '--ran');
    expect(process.exitCode).toBe(1);
    expect(logged.join('\n')).toMatch(/no claim under this key/);
    await expect(run('recover', '--claim', 'dup', 'request', 'r1', '--ran')).rejects.toThrow(/gnl calls recover --claim/);
  });
});
