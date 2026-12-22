// "change an organization's budget" (§8, §7) and THE BUDGET WRITE'S ROUNDING (§9g.4 (1); PL111b, PL115 minor 7), on
// every store: refused only when a limit is not a finite non-negative number, with today's status and message;
// every value today accepts is accepted; each limit ROUNDED DOWN to its column (whole tokens, nano-dollars); the
// budget trips at today's count; `readBudget` reads the own row, then the platform default kept whole.
import { describe, expect, it as plainIt } from 'vitest';
import { countRows, eachLeg } from './fixture.js';
import { BudgetValueError } from '../../../src/store/errors.js';
import { floorAtScale, TOKEN_LIMIT_MAX, USD_LIMIT_MAX_NANO } from '../../../src/store/owners/rules.js';
import { handleOf, orgView } from '../../../src/store/views.js';
import { isBudgetExceeded } from '../../../src/budget.js';
import { nanoToMoney } from '../../../src/store/values.js';

describe('THE BUDGET WRITE\'s rounding, as a function', () => {
  plainIt('reads the shortest decimal form exactly, exponents included, and rounds down', () => {
    expect(floorAtScale(0.3, 9, USD_LIMIT_MAX_NANO)).toBe(300_000_000n); // not the double's 0.2999…
    expect(floorAtScale(0.1234567891, 9, USD_LIMIT_MAX_NANO)).toBe(123_456_789n);
    expect(floorAtScale(1e-7, 9, USD_LIMIT_MAX_NANO)).toBe(100n);
    expect(floorAtScale(1.5e-10, 9, USD_LIMIT_MAX_NANO)).toBe(0n);
    expect(floorAtScale(5e-324, 9, USD_LIMIT_MAX_NANO)).toBe(0n);
    expect(floorAtScale(1e21, 9, USD_LIMIT_MAX_NANO)).toBe(USD_LIMIT_MAX_NANO);
    expect(floorAtScale(10.5, 0, TOKEN_LIMIT_MAX)).toBe(10n);
    expect(floorAtScale(0.999999, 0, TOKEN_LIMIT_MAX)).toBe(0n);
    expect(floorAtScale(Number.MAX_VALUE, 0, TOKEN_LIMIT_MAX)).toBe(TOKEN_LIMIT_MAX);
    expect(floorAtScale(9007199254740993, 0, TOKEN_LIMIT_MAX)).toBe(9007199254740992n); // the double's own value
  });
});

const ORG = 'acme';

eachLeg('the budget', (leg, it) => {
  it('refused only when not a finite non-negative number: today\'s 400 and message, nothing written', async () => {
    const s = await (await leg.fresh()).open();
    const bad: unknown[] = ['5', NaN, Infinity, -Infinity, -1, -0.000001, true, {}, [], 10n];
    for (const v of bad) {
      for (const field of ['usdLimit', 'tokenLimit'] as const) {
        const err = await s.owners.setBudget({ orgId: ORG, [field]: v }).catch((e) => e);
        expect(err).toBeInstanceOf(BudgetValueError);
        expect(err.message).toBe(`${field} must be a non-negative number`);
        expect(err.status).toBe(400);
      }
    }
    // Both bad: the first in today's order (usdLimit) is the one named.
    expect((await s.owners.setBudget({ orgId: ORG, usdLimit: -1, tokenLimit: -1 }).catch((e) => e)).message).toBe('usdLimit must be a non-negative number');
    expect(await countRows(s, 'org_settings', { org_id: ORG })).toBe(0);
    await s.close();
  });

  it('every value accepted today is accepted, and reads back rounded down at the column\'s scale', async () => {
    const s = await (await leg.fresh()).open();
    const cases: Array<[number, number, { usdLimit: number; tokenLimit: number }]> = [
      [0, 0, { usdLimit: 0, tokenLimit: 0 }],
      [0.1234567891, 10.5, { usdLimit: 0.123456789, tokenLimit: 10 }],
      [0.3, 1e6, { usdLimit: 0.3, tokenLimit: 1e6 }],
      [1e-7, 0.5, { usdLimit: 1e-7, tokenLimit: 0 }],
      [1.5e-10, 2.999, { usdLimit: 0, tokenLimit: 2 }],
      [1e21, 1e21, { usdLimit: 9223372036.854775807, tokenLimit: 9223372036854775807 }],
      [Number.MAX_VALUE, Number.MAX_VALUE, { usdLimit: 9223372036.854775807, tokenLimit: 9223372036854775807 }],
      [5e-324, Number.MIN_VALUE, { usdLimit: 0, tokenLimit: 0 }],
      [123456.789012345, 42, { usdLimit: 123456.789012345, tokenLimit: 42 }],
    ];
    for (const [usd, tok, back] of cases) {
      const echo = await s.owners.setBudget({ orgId: ORG, usdLimit: usd, tokenLimit: tok });
      expect(echo).toEqual(back); // the echo is the stored limit
      expect(await s.owners.readOwnBudget({ orgId: ORG })).toEqual(back);
      expect(await s.owners.readBudget({ orgId: ORG })).toEqual(back);
    }
    // A spread of values in between, each accepted and read back as its floor.
    for (let i = 0; i < 60; i++) {
      const usd = Math.abs(Math.sin(i + 1)) * 10 ** ((i % 12) - 6);
      const tok = Math.abs(Math.cos(i + 1)) * 10 ** (i % 10);
      const echo = await s.owners.setBudget({ orgId: ORG, usdLimit: usd, tokenLimit: tok });
      expect(echo).toEqual({ usdLimit: Number(nanoToMoney(floorAtScale(usd, 9, USD_LIMIT_MAX_NANO))), tokenLimit: Math.floor(tok) });
      expect(echo!.usdLimit!).toBeLessThanOrEqual(usd);
      expect(usd - echo!.usdLimit!).toBeLessThan(1e-9);
      expect(await s.owners.readOwnBudget({ orgId: ORG })).toEqual(echo);
    }
    await s.close();
  });

  it('one limit set, or neither: each absent when NULL; neither set reads as no own limit (the default applies)', async () => {
    const s = await (await leg.fresh()).open();
    expect(await s.owners.setBudget({ orgId: ORG, usdLimit: 5 })).toEqual({ usdLimit: 5 });
    expect(await s.owners.readOwnBudget({ orgId: ORG })).toEqual({ usdLimit: 5 });
    expect(await s.owners.setBudget({ orgId: ORG, tokenLimit: 7, usdLimit: null })).toEqual({ tokenLimit: 7 });
    expect(await s.owners.readOwnBudget({ orgId: ORG })).toEqual({ tokenLimit: 7 });
    expect(await s.owners.setBudget({ orgId: ORG, usdLimit: null, tokenLimit: undefined })).toBeNull();
    expect(await s.owners.readOwnBudget({ orgId: ORG })).toBeUndefined();
    expect(await countRows(s, 'org_settings', { org_id: ORG })).toBe(1);
    expect(await s.owners.readBudget({ orgId: ORG })).toBeUndefined();
    // The platform default, kept WHOLE as given (today's `__budget__:default`): an organization with no own limit reads it.
    expect(await s.owners.setBudget({ orgId: 'default', usdLimit: 0.1234567891 })).toEqual({ usdLimit: 0.1234567891 });
    expect(await s.owners.readBudget({ orgId: ORG })).toEqual({ usdLimit: 0.1234567891 });
    expect(await s.owners.readBudget({ orgId: 'never-set' })).toEqual({ usdLimit: 0.1234567891 });
    expect(await s.owners.readBudget({})).toEqual({ usdLimit: 0.1234567891 });
    expect(await s.owners.readBudget({ via: s })).toEqual({ usdLimit: 0.1234567891 });
    expect(await s.owners.readBudget({ orgId: '' })).toEqual({ usdLimit: 0.1234567891 });
    await s.owners.setBudget({ orgId: ORG, tokenLimit: 3 });
    expect(await s.owners.readBudget({ orgId: ORG })).toEqual({ tokenLimit: 3 });
    await s.owners.setBudget({ orgId: 'default' });
    expect(await s.owners.readBudget({ orgId: 'never-set' })).toBeUndefined();
    // The budget write touches no organizations row (no mark reader waits for it).
    expect(await countRows(s, 'organizations', { org_id: ORG })).toBe(0);
    await s.close();
  });

  it('the budget trips at today\'s count: the stored limit and the given one answer alike for every whole count', async () => {
    const s = await (await leg.fresh()).open();
    const given = { usdLimit: 0.1234567891, tokenLimit: 10.5 };
    const stored = (await s.owners.setBudget({ orgId: ORG, ...given }))!;
    for (let tokens = 0; tokens <= 13; tokens++) {
      const usage = { runs: 0, tokens, costUsd: 0 };
      expect(isBudgetExceeded(usage, stored)).toBe(isBudgetExceeded(usage, given));
    }
    for (const nano of [123_456_787, 123_456_788, 123_456_789, 123_456_790, 123_456_791, 200_000_000]) {
      const usage = { runs: 0, tokens: 0, costUsd: nano / 1e9 };
      expect(isBudgetExceeded(usage, stored)).toBe(isBudgetExceeded(usage, given));
    }
    await s.close();
  });

  it('the organization comes from the bound port: its own budget only', async () => {
    const s = await (await leg.fresh()).open();
    const a = orgView(handleOf(s, 'runs'), 'a');
    await s.owners.setBudget({ via: a, tokenLimit: 1 });
    expect(await s.owners.readOwnBudget({ orgId: 'a' })).toEqual({ tokenLimit: 1 });
    await expect(s.owners.setBudget({ via: a, orgId: 'default', tokenLimit: 9 })).rejects.toThrow(/bound to 'a'/);
    expect(await s.owners.readBudget({ orgId: 'x' })).toBeUndefined();
    await s.close();
  });
});
