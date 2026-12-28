// @vitest-environment jsdom
// The badge every page draws a status with: each state the store's schema allows is written in words, only a completed
// one is green, and one a newer server sends is shown under its own word in the neutral colour.
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import '../src/i18n';
import { StatusBadge } from '../src/components';
import { STORED_STATES } from '../../durable/test/stored-states';

afterEach(cleanup);
const ALL = [...new Set(Object.values(STORED_STATES).flat())];
const badge = (status: string) => { const { container } = render(<StatusBadge status={status} />); return container.firstElementChild!; };
/** The states of the schema whose work was done. */
const DONE = ['completed', 'done'];

describe('StatusBadge', () => {
  it.each(ALL)('%s: green only if it is completed, and named by a word of its own', (state) => {
    const el = badge(state);
    expect(/success/.test(el.className)).toBe(DONE.includes(state));
    // Its translated name, not the stored value: a name starts with a capital and holds no hyphen.
    expect(el.textContent).toMatch(/^[A-Z][a-z]+( [a-z]+)*$/);
  });

  it('a job whose outcome is not known does not look like one that failed, was canceled, or waits', () => {
    const looks = ['in-doubt', 'failed', 'cancelled', 'pending', 'moved'].map((s) => badge(s).className);
    expect(new Set(looks).size).toBe(looks.length);
  });

  it('a state it does not know: its own word, neutral', () => {
    const el = badge('hibernating');
    expect(el.textContent).toBe('hibernating');
    expect(el.className).toMatch(/muted/);
    expect(el.className).not.toMatch(/success|destructive|warning|info/);
  });
});
