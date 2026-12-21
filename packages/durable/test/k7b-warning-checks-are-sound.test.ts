// K-7b — the test helper itself: a warning of the kind the decision asks for passes the checks, a warning missing
// any one part fails on that part, and every channel the helper claims to listen on is really heard. Green on the
// base and must stay green: if this file fails, the red/green of the other K-7b files means nothing.
import { describe, it, expect } from 'vitest';
import { captureWarnings, expectExplanatoryWarning, isK7bWarning } from './k7b/warnings.js';

const ID = 'order-42';
const GOOD = [
  `@gnldev/durable: run '${ID}' was called again with a different input than the one it was started with.`,
  'The recorded answer of the first call was returned; the new input was not run.',
  'Why: a runId is the identity of one request (that is what makes a retry exactly-once), so the same runId means "the same work".',
  "Fix: use a new runId for new content, e.g. runDurable({ runId: 'order-42-v2', prompt }).",
  'To refuse such calls instead, pass strictInput: true.',
].join('\n');

describe('K-7b helper: the text checks', () => {
  it('a warning with what / why / fix / example passes', () => {
    expect(isK7bWarning(GOOD, ID)).toBe(true);
    expectExplanatoryWarning(GOOD, ID, ['book a table']);
  });

  it.each([
    ['WHAT (run id)', GOOD.replaceAll(ID, 'x'), /WHAT: the warning names the run/],
    ['WHAT (answer returned)', GOOD.replace('The recorded answer of the first call was returned; the new input was not run.', ''), /earlier answer was returned/],
    ['WHY', GOOD.replace(/Why:.*\n/, ''), /WHY/],
    ['FIX', GOOD.replace('use a new runId for new content', 'change it'), /FIX/],
    ['EXAMPLE (none)', GOOD.replace(", e.g. runDurable({ runId: 'order-42-v2', prompt })", ''), /EXAMPLE/],
    ['EXAMPLE (the same id)', GOOD.replace("runId: 'order-42-v2'", `runId: '${ID}'`), /EXAMPLE: the example's runId is a fresh one/],
  ])('a warning missing %s fails on it', (_part, text, why) => {
    expect(() => expectExplanatoryWarning(text, ID)).toThrow(why);
  });

  it('a warning that prints the input fails', () => {
    expect(() => expectExplanatoryWarning(`${GOOD}\nYou sent: book a table`, ID, ['book a table'])).toThrow(/NO CONTENT/);
  });
});

describe('K-7b helper: the channels', () => {
  it.each([
    ['console.warn', () => console.warn(GOOD)],
    ['console.error', () => console.error(GOOD)],
    ['console.info', () => console.info(GOOD)],
    ['console.log', () => console.log(GOOD)],
    ['process.emitWarning', () => process.emitWarning(GOOD, 'GnlWarning')],
    ['process.stderr.write', () => process.stderr.write(`${GOOD}\n`)],
  ])('%s is heard, once', (_name, emit) => {
    const w = captureWarnings();
    try { emit(); } finally { w.restore(); }
    expect(w.about(ID).length).toBe(1);
  });
});
