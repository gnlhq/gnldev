// The lease — exactly one process does the unattended work.
//
// The failure it prevents is dull and expensive: a nightly job that costs real model calls runs on
// every instance that has it enabled. Two instances, two bills, and two sets of results that
// disagree about which was "the" nightly run.
//
// Everything here is about the moment the lease turns over, because that is the only moment two
// processes can both believe they hold it:
//
//   · a live lease is not stealable, however much somebody wants it
//   · an EXPIRED one is taken over by exactly one of two contenders — not both
//   · the holder can renew, so long work does not lose its own lease mid-flight
//   · releasing somebody else's is refused; that is how two processes end up running
import { describe, it, expect, afterEach } from 'vitest';
import { InMemoryStorage } from '../src/in-memory-storage.js';
import { toJournal } from '../src/storage.js';
import { acquireLease, releaseLease, readLease } from '../src/lease.js';
import { purgeRun } from '../src/retention.js';
import { seedRun } from './store-seed.js';

// The lease is the store's row, dated and judged on the STORE's clock: no `now` is passed, so these tests let
// real time pass (a short ttl and a short wait) instead of handing a clock to the lease.
const KEY = '__drift_lease__';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const TTL = 400;
const PAST_TTL = TTL + 250;

const open: InMemoryStorage[] = [];
afterEach(async () => { for (const s of open.splice(0)) await s.close?.(); });
/** A journal the store made. */
function journal() {
  const s = new InMemoryStorage();
  open.push(s);
  return toJournal(s.runs);
}

describe('acquiring', () => {
  it('gives it to the first asker and refuses the second', async () => {
    const j = journal();
    expect(await acquireLease(j, KEY, 'A', 60_000)).toBe(true);
    expect(await acquireLease(j, KEY, 'B', 60_000)).toBe(false);
  });

  it('lets the holder renew, so long work does not lose its own lease', async () => {
    // A job that takes longer than one TTL must be able to keep going. Losing your own lease
    // mid-run hands the work to a second process — the exact thing being prevented.
    const j = journal();
    await acquireLease(j, KEY, 'A', TTL);
    const first = (await readLease(j, KEY))!.expiresAt;
    await sleep(150);
    expect(await acquireLease(j, KEY, 'A', TTL)).toBe(true);
    const renewed = (await readLease(j, KEY))!;
    expect(renewed.owner).toBe('A');
    expect(renewed.expiresAt, 'the renewal moved the expiry later').toBeGreaterThan(first);
    // Past the first life, still the holder's, because it was renewed.
    await sleep(TTL - 100);
    expect(await acquireLease(j, KEY, 'B', TTL)).toBe(false);
  });

  it('refuses to hand a live lease to somebody else, however many times they ask', async () => {
    const j = journal();
    await acquireLease(j, KEY, 'A', 60_000);
    for (let i = 0; i < 5; i++) expect(await acquireLease(j, KEY, 'B', 60_000)).toBe(false);
    expect((await readLease(j, KEY))!.owner).toBe('A');
  });
});

describe('the turnover', () => {
  it('hands an expired lease to exactly ONE of two contenders', async () => {
    // The only moment that matters. Both see the same stale row; only the conditional update that lands wins,
    // which is why this is a compare-and-set and not "read, decide, write".
    const j = journal();
    await acquireLease(j, KEY, 'dead', TTL);
    await sleep(PAST_TTL);

    const results = await Promise.all([
      acquireLease(j, KEY, 'B', 60_000),
      acquireLease(j, KEY, 'C', 60_000),
    ]);

    expect(results.filter(Boolean).length).toBe(1);
    const winner = results[0] ? 'B' : 'C';
    expect((await readLease(j, KEY))!.owner).toBe(winner);
  });

  it('does not leave the work parked for ever when the holder dies', async () => {
    // The TTL is the whole reason a crashed leader is survivable. Without it the nightly check
    // simply stops, and the screen goes on showing the last good result.
    const j = journal();
    await acquireLease(j, KEY, 'crashed', TTL);
    expect(await acquireLease(j, KEY, 'B', 60_000)).toBe(false);
    await sleep(PAST_TTL);
    expect(await acquireLease(j, KEY, 'B', 60_000)).toBe(true);
  });
});

describe('releasing', () => {
  it('frees it immediately, so a clean shutdown does not park the work until the TTL', async () => {
    const j = journal();
    await acquireLease(j, KEY, 'A', 60_000);
    await releaseLease(j, KEY, 'A');

    expect(await readLease(j, KEY)).toBeUndefined();
    expect(await acquireLease(j, KEY, 'B', 60_000)).toBe(true);
  });

  it('refuses to release a lease it does not hold', async () => {
    // Releasing a lease you do not hold is a way to make two processes run at once, dressed up as
    // tidying up.
    const j = journal();
    await acquireLease(j, KEY, 'A', 60_000);
    await releaseLease(j, KEY, 'B');

    expect((await readLease(j, KEY))!.owner).toBe('A');
  });
});

describe('reading it', () => {
  it('reports an expired lease as nobody holding it', async () => {
    const j = journal();
    await acquireLease(j, KEY, 'A', TTL);
    expect(await readLease(j, KEY)).toMatchObject({ owner: 'A' });
    await sleep(PAST_TTL);
    expect(await readLease(j, KEY)).toBeUndefined();
  });

  it('is not a value, a run or a deletion of the same name: a run with the lease\'s id neither blocks, counts as, nor deletes it', async () => {
    // Whatever else is in the store under a colliding name, this must not throw and take the schedule down with it,
    // and a lease is its own row: a run of the same id is not one, does not stop one being taken, and its purge does not delete one.
    const j = journal();
    const NAME = 'nightly-check'; // a lease named like a run id (the reserved lease key above cannot be one)
    await seedRun(j, NAME);
    expect(await readLease(j, NAME), 'a run of the same id is not a lease').toBeUndefined();
    expect(await acquireLease(j, NAME, 'A', 60_000), 'a run of the same id does not block the lease').toBe(true);
    await purgeRun(j as never, NAME, undefined, { allowUnfinished: true });
    expect((await readLease(j, NAME))?.owner, 'purging the run of the same id deleted the lease').toBe('A');
    expect(await acquireLease(j, NAME, 'B', 60_000)).toBe(false);
  });
});
