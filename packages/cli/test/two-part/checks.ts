// The crossing checks of the two-part test, over the two databases' dumps and what each part reported.
//
// A part is a complete installation: nothing crosses two parts. So, after both workloads:
//  - a part's canary (CANARY-P1 / CANARY-P2) found in the OTHER part's database is a crossing, named by table and row;
//  - under Run B (ids differ per part) an id of the other part (`xp1-` / `xp2-`) found in a database is a crossing;
//  - each part's worker took only its own part's jobs, its poller fired only its own trigger, its tools ran exactly
//    once for the work identity both parts share, and its budget counted its own spend — the per-part counts equal
//    what that part did.
// The checks are not blind: each database must hold its OWN canary (and under Run B its own ids), or the search
// for the other's would prove nothing (a row stored where the dump cannot read it).
import { canaryOf, idPrefix, idsOf, type Mode, type Part, type PartResult } from './workload.js';
import type { Row } from './stores.js';

const other = (p: Part): Part => (p === 'P1' ? 'P2' : 'P1');
const cut = (t: string) => (t.length > 300 ? `${t.slice(0, 300)}…` : t);

/** Every crossing between the two databases, as `<part> database: <table#row> holds <what>: <row>`. Empty = none. */
export function crossings(dumps: Record<Part, Row[]>, mode: Mode): string[] {
  const out: string[] = [];
  for (const p of ['P1', 'P2'] as const) {
    const foreign = [canaryOf(other(p)), ...(mode === 'B' ? [idPrefix(other(p), 'B')] : [])];
    for (const [where, text] of dumps[p]) {
      for (const f of foreign) if (text.includes(f)) out.push(`${p} database: ${where} holds ${f}: ${cut(text)}`);
    }
  }
  return out;
}

/** The checks would be blind: a database that does not hold its own part's canary (and, under Run B, its own ids). */
export function blindness(dumps: Record<Part, Row[]>, mode: Mode): string[] {
  const out: string[] = [];
  for (const p of ['P1', 'P2'] as const) {
    const own = [canaryOf(p), ...(mode === 'B' ? [idPrefix(p, 'B')] : [])];
    for (const o of own) {
      const n = dumps[p].filter(([, t]) => t.includes(o)).length;
      if (n === 0) out.push(`${p} database: no row holds its own ${o} (${dumps[p].length} rows read)`);
    }
  }
  return out;
}

/** What each part did, against what it should have done alone. Empty = every count is the part's own. */
export function perPartProblems(results: Record<Part, PartResult>): string[] {
  const out: string[] = [];
  const want = (p: Part, what: string, got: unknown, expected: unknown) => {
    if (JSON.stringify(got) !== JSON.stringify(expected)) out.push(`${p}: ${what} is ${JSON.stringify(got)}, its own work makes ${JSON.stringify(expected)}`);
  };
  for (const p of ['P1', 'P2'] as const) {
    const r = results[p];
    const ids = idsOf(p, r.mode);
    want(p, 'the refund tool ran', r.effects.refund, 1);
    want(p, 'the charge with the shared work identity ran', r.effects.charge, 1);
    want(p, 'its worker took jobs of', r.jobsTaken, [p, p]);
    want(p, 'its poller fired', r.fired, [canaryOf(p)]);
    want(p, 'its budget counted', r.budget.counted, r.budget.ownSpend);
    want(p, 'the run statuses', {
      chat: r.statuses[ids.runChat], asked: r.statuses[`${ids.runAsk}#asked`], answered: r.statuses[ids.runAsk],
      cancelAsked: r.statuses[`${ids.runCancel}#asked`], cancel: r.statuses[`${ids.runCancel}#cancel`],
    }, { chat: 'completed', asked: 'suspended', answered: 'completed', cancelAsked: 'suspended', cancel: 'recorded' });
    for (const id of [ids.runChat, ids.runAsk, ids.runCancel]) if (!r.listed.includes(id)) out.push(`${p}: its listing misses its run ${id}`);
    // P2 made one run more than P1 (runExtra): P1's listing showing it would be P2's run.
    const extra = idsOf('P2', r.mode).runExtra;
    if (p === 'P1' && r.listed.includes(extra)) out.push(`P1: its listing shows ${extra}, a run only P2 made`);
    if (p === 'P2' && !r.listed.includes(extra)) out.push(`P2: its listing misses its run ${extra}`);
    if (r.mode === 'B') for (const id of r.listed) if (id.includes(idPrefix(other(p), 'B'))) out.push(`${p}: its listing shows ${id}, an id of ${other(p)}`);
  }
  // The parts did different amounts of work (P2 one run more), so equal spends would mean one counted the other's.
  if (results.P1.budget.ownSpend === results.P2.budget.ownSpend) out.push(`the two parts' own spends are equal (${results.P1.budget.ownSpend}): the budget check cannot tell them apart`);
  return out;
}

/** P2's rows before and after P1's erasure, compared: what changed in P2 while P1 erased. Empty = untouched. */
export function changedRows(before: Row[], after: Row[]): string[] {
  const key = (rows: Row[]) => rows.map(([w, t]) => `${w.replace(/#\d+$/, '')} ${t}`).sort();
  const a = key(before); const b = key(after);
  const gone = a.filter((x) => !b.includes(x)); const came = b.filter((x) => !a.includes(x));
  return [...gone.map((x) => `gone: ${cut(x)}`), ...came.map((x) => `new: ${cut(x)}`)];
}
