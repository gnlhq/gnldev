import { describe, it, expect } from 'vitest';
import { InMemoryJournal } from '@gnldev/durable';
import { nextCronTime, parseField, scheduleWorkflow, listTriggers } from '../src/index.js';

const utc = (y: number, mo: number, d: number, h: number, mi: number) => Date.UTC(y, mo, d, h, mi, 0);

describe('cron parseField', () => {
  it('*, list, range, step', () => {
    expect([...parseField('*', 0, 5)]).toEqual([0, 1, 2, 3, 4, 5]);
    expect([...parseField('1,3', 0, 5)]).toEqual([1, 3]);
    expect([...parseField('2-4', 0, 5)]).toEqual([2, 3, 4]);
    expect([...parseField('*/2', 0, 5)]).toEqual([0, 2, 4]);
    expect([...parseField('1-5/2', 0, 9)]).toEqual([1, 3, 5]);
  });
  it('a single value with a step runs from it to the field maximum (issue #62)', () => {
    expect([...parseField('5/15', 0, 59)]).toEqual([5, 20, 35, 50]);
    expect([...parseField('10/7', 0, 23)]).toEqual([10, 17]);
    expect([...parseField('1/3', 1, 12)]).toEqual([1, 4, 7, 10]);
  });
  it('the day fields read it with their own bounds: weekday 0-6, day of month 1-31', () => {
    expect([...parseField('1/2', 0, 6)]).toEqual([1, 3, 5]);
    expect([...parseField('1/10', 1, 31)]).toEqual([1, 11, 21, 31]);
    expect(() => parseField('7', 0, 6)).toThrow(/invalid range/);
    expect(() => parseField('7/2', 0, 6)).toThrow(/invalid range/);
  });
  it('a single value without a step is that value alone', () => {
    expect([...parseField('5', 0, 59)]).toEqual([5]);
  });
  it('a list mixing a plain value and a single value with a step', () => {
    expect([...parseField('0,5/20', 0, 59)]).toEqual([0, 5, 25, 45]);
  });
  it('a bad step or a start outside the field still throws', () => {
    expect(() => parseField('5/0', 0, 59)).toThrow(/invalid step/);
    expect(() => parseField('60/5', 0, 59)).toThrow(/invalid range/);
  });
  it('throws on out-of-range/invalid', () => {
    expect(() => parseField('99', 0, 59)).toThrow();
    expect(() => parseField('5-2', 0, 59)).toThrow();
  });
});

describe('nextCronTime', () => {
  const base = utc(2026, 5, 21, 12, 0); // 2026-06-21 12:00 UTC

  it('every minute → next minute', () => {
    expect(nextCronTime('* * * * *', base)).toBe(utc(2026, 5, 21, 12, 1));
  });
  it('every 5 minutes', () => {
    expect(nextCronTime('*/5 * * * *', utc(2026, 5, 21, 12, 2))).toBe(utc(2026, 5, 21, 12, 5));
  });
  it('a single value with a step fires through the field, not once (issue #62)', () => {
    const t = utc(2026, 5, 15, 12, 34);
    expect(nextCronTime('5/15 * * * *', t)).toBe(utc(2026, 5, 15, 12, 35));
    expect(nextCronTime('0 10/7 * * *', t)).toBe(utc(2026, 5, 15, 17, 0));
    expect(nextCronTime('0 0 1 1/3 *', t)).toBe(utc(2026, 6, 1, 0, 0));
  });
  it('a weekday written as a single value with a step decides alone: Mon, Wed, Fri', () => {
    // 2026-06-15 is a Monday; 09:00 has passed, so the next match is Wednesday 2026-06-17 09:00.
    expect(nextCronTime('0 9 * * 1/2', utc(2026, 5, 15, 12, 0))).toBe(utc(2026, 5, 17, 9, 0));
  });
  it('a list mixing a plain value and a single value with a step', () => {
    expect(nextCronTime('0,5/20 * * * *', utc(2026, 5, 15, 12, 6))).toBe(utc(2026, 5, 15, 12, 25));
  });
  it('a trigger scheduled with a single value and a step has its next run at the first step', async () => {
    const t = utc(2026, 5, 15, 12, 34);
    const j = new InMemoryJournal();
    await scheduleWorkflow(j, { id: 'step', name: 'wf', cron: '5/15 * * * *' }, t);
    const [trigger] = await listTriggers(j);
    expect(trigger!.nextRunAt).toBe(utc(2026, 5, 15, 12, 35));
  });
  it('daily 00:00 → next day', () => {
    expect(nextCronTime('0 0 * * *', base)).toBe(utc(2026, 5, 22, 0, 0));
  });
  it('specific time 9:30', () => {
    expect(nextCronTime('30 9 * * *', base)).toBe(utc(2026, 5, 22, 9, 30));
  });
  it('throws on invalid expression (not 5 fields / out of range)', () => {
    expect(() => nextCronTime('* * *', base)).toThrow();
    expect(() => nextCronTime('99 * * * *', base)).toThrow();
  });
});
