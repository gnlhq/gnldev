// K-12 K12-44: ONE "SUCCESS OVER A SIDE RECORD" RULE, ENFORCED. How a success lands on the side records of its call — the
// conversation's duplicate marker, the cross-channel id (xid) and the semantic record — is decided by ONE function, used by all
// three. Four rounds (K12-40 → 41 → 42 → 43) applied "a success never loses its own completion" record by record, and each time
// one record or one branch was missed (the xid over a dead holder wrote nothing while the marker was replaced, K12-44). This test
// turns a missed writer into a red test, the way K12-38's test does for what a question has seen.
//
// THE IMPLEMENTER SETS `ALLOWED` to the one module that holds the success-over-side-record function. Until then this test is red
// twice: the placeholder names no file, and the success shapes are built today in four modules (durable-tool.ts, attempt.ts,
// xid.ts, semantic-dup.ts; the scan lists every one with file:line:column).
//
// What the scan counts (TypeScript AST over `packages/*/src/**/*.ts`; comments, strings and types never count). An object
// literal that BUILDS a success for a side record, by its own properties (not those it spreads in):
//   - a marker or semantic success: an own `firstToolCallId` together with an own `at` or `firstRunId` — the call that completed
//     the work and when — and NO own `inFlight`, `released` or `provisional` (those are claims and slots, not a success). With an
//     own `canonical` it is the semantic record's success, else the duplicate marker's;
//   - an xid success: an own `first` (an object literal or a name) beside an own `v`, `toolName` or `identity` (the whole id is
//     built here, not a claim renewed by spreading it), and NO own `inFlight` or `released`;
//   - a completion recorded beside a holder: an own `completedBy` whose value is not a COPY of a completion already standing
//     (a copy is `x.completedBy`, `x?.completedBy`, a conditional or `??` of copies and `undefined`, or a name bound to one by
//     the nearest enclosing `const`/`let` before it). A literal, a call, a parameter, or any other value builds a new
//     completion and counts.
// A writer that writes a value built in the allowed module (the function's answer) is not counted: that is going through it.
//
// READ_ONLY: a success shape built only to be READ, never written (reviewed one by one, with the reason). Each entry must still
// match exactly one built shape, so a stale entry is red too.
//
// Its limits (as K12-39 D1 accepted for K12-38's scan): it catches the direct forms this code base uses. A success whose fields
// all come through spreads or computed names, a value built in another package and written here, `any` and reflection escape it,
// and are left to review. It counts what is BUILT, not where a write lands: a shape built in the allowed module and written by a
// caller elsewhere is, by design, a success that went through the one function.
import { describe, it, expect } from 'vitest';
import ts from 'typescript';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** THE ONE MODULE that may build a success for a side record. The implementer sets it (repo-relative path). */
// The new store (packages/durable/src/store/, built beside today's code and wired in phase B) holds the same one rule in
// `store/tool-calls/side-rules.ts`; package B4 moves the engine onto it and removes `side-success.ts` from this list.
const ALLOWED = ['packages/durable/src/side-success.ts', 'packages/durable/src/store/tool-calls/side-rules.ts'];

/** Success shapes built only to be read (never written), reviewed: file (repo-relative), the line's text, and why. */
const READ_ONLY: Array<{ file: string; text: string; why: string }> = [
  {
    file: 'packages/durable/src/durable-tool.ts',
    text: 'marker = { firstToolCallId: x.first.toolCallId, at: x.first.at } as DupMarker;',
    why: 'the duplicate gate reads a completed cross-channel id AS a marker, in memory, to word its answer; the nudge write below it is skipped for such a marker (`!crossOrigin`)',
  },
  {
    file: 'packages/durable/src/durable-tool.ts',
    text: 'const done = xidCompletionOf({ ...x, completedBy: c })!;',
    why: 'a question\'s note about a completion already standing beside an id\'s holder (`c` is that completion, read): the value words the question and is never written',
  },
  {
    file: 'packages/durable/src/store/tool-calls/side-sql.ts',
    text: 'completedBy: cb === null ? null : { callId: cb, at: d.readTime(r.completed_by_at)',
    why: 'the new store reads a side row\'s stored completion columns back into its in-memory shape; nothing is written from it',
  },
  {
    file: 'packages/durable/src/store/reads/records-ops.ts',
    text: 'const rebuilt: XidRecord = {',
    why: 'the read side rebuilds today\'s `XidRecord` from a stored `xid` row for `readXid` (§9g.4 (8)); nothing is written from it',
  },
  {
    file: 'packages/durable/src/store/reads/records-ops.ts',
    text: '...(cb ? { completedBy: cb as XidRecord[\'completedBy\'] } : {}), ...(ph ? { priorHolder: ph as XidRecord[\'priorHolder\'] } : {}),',
    why: 'the same rebuild: the stored completion beside the holder, read back into the record; nothing is written from it',
  },
  {
    file: 'packages/durable/src/store/tool-calls/side-mongo.ts',
    text: 'completedBy: x.completed_by_call_id ? { callId: x.completed_by_call_id, at: readMongoTime(x.completed_by_at)',
    why: 'the MongoDB form of the same read of a side row\'s stored completion; nothing is written from it',
  },
  {
    file: 'packages/durable/src/side-rows.ts',
    text: "completedBy: { ...(r.completedBy?.runId !== undefined ? { runId: r.completedBy.runId } : {}), toolCallId: r.completedBy?.toolCallId ?? '',",
    why: "the call-mode side row read back into today's record shape (side-rows.ts, B4 S2.2 (c)) for the engine's readers; every write of a call-mode side row is the store's (side-rules.ts), nothing is written from this view",
  },
  {
    file: 'packages/durable/src/side-rows.ts',
    text: 'const base = { v: 1 as const, toolName: row.toolName, identity: (row.identity ?? {}) as Record<string, string>, amounts: (row.amounts ?? {}) as Record<string, number>, first };',
    why: "the call-mode side row read back into today's record shape (side-rows.ts, B4 S2.2 (c)) for the engine's readers; every write of a call-mode side row is the store's (side-rules.ts), nothing is written from this view",
  },
  {
    file: 'packages/durable/src/side-rows.ts',
    text: "...(c ? { completedBy: { runId: r.completedBy?.runId ?? '',",
    why: "the call-mode side row read back into today's record shape (side-rows.ts, B4 S2.2 (c)) for the engine's readers; every write of a call-mode side row is the store's (side-rules.ts), nothing is written from this view",
  },
  {
    file: 'packages/durable/src/side-rows.ts',
    text: 'return viewOf<SemDupRecord>(row, {',
    why: "the call-mode side row read back into today's record shape (side-rows.ts, B4 S2.2 (c)) for the engine's readers; every write of a call-mode side row is the store's (side-rules.ts), nothing is written from this view",
  },
];

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (name !== 'node_modules' && name !== 'dist') yield* walk(p); }
    else if (p.endsWith('.ts') && !p.endsWith('.d.ts')) yield p;
  }
}
function sourceFiles(): string[] {
  const pk = join(ROOT, 'packages');
  const out: string[] = [];
  for (const name of readdirSync(pk)) { const src = join(pk, name, 'src'); if (existsSync(src)) out.push(...walk(src)); }
  return out;
}

type What = 'marker success' | 'semantic success' | 'xid success' | 'completion beside a holder';
interface Hit { file: string; line: number; col: number; what: What; text: string }

const nameOf = (p: ts.ObjectLiteralElementLike): string | undefined => {
  if (!(ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p))) return undefined;
  return ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : undefined;
};
const initOf = (p: ts.ObjectLiteralElementLike): ts.Expression | undefined =>
  ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
const strip = (e: ts.Expression): ts.Expression => {
  let x = e;
  for (;;) {
    if (ts.isParenthesizedExpression(x) || ts.isNonNullExpression(x) || ts.isAsExpression(x) || ts.isTypeAssertionExpression(x) || ts.isSatisfiesExpression(x) || ts.isAwaitExpression(x)) x = x.expression;
    else return x;
  }
};
/** `false` / `undefined` / absent: the flag does not make the literal a claim or a slot. */
const isOff = (e: ts.Expression | undefined): boolean => {
  if (!e) return true;
  const x = strip(e);
  return x.kind === ts.SyntaxKind.FalseKeyword || (ts.isIdentifier(x) && x.text === 'undefined');
};

/** The direct success constructions in `files` (absolute paths); `virtual` supplies in-memory contents (the controls). */
function scan(files: string[], virtual: Map<string, string> = new Map()): Hit[] {
  const hits: Hit[] = [];
  for (const file of files) {
    const text = virtual.get(file) ?? readFileSync(file, 'utf8');
    if (!/firstToolCallId|\bfirst\b|completedBy/.test(text)) continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    /**
     * What a name used at `use` is bound to, for the copy rule (`const c = m.completedBy` … `completedBy: c`): the nearest
     * `const`/`let`/`var` of that name declared before it in an enclosing block, by lexical scope. A parameter, or a name not
     * found, is `undefined` (not known to be a copy).
     */
    const initializerOf = (use: ts.Identifier): ts.Expression | undefined => {
      for (let a: ts.Node | undefined = use.parent; a; a = a.parent) {
        if (ts.isFunctionLike(a) && a.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === use.text)) return undefined;
        const stmts = ts.isBlock(a) || ts.isSourceFile(a) || ts.isModuleBlock(a) || ts.isCaseClause(a) || ts.isDefaultClause(a) ? a.statements : undefined;
        if (!stmts) continue;
        let found: ts.Expression | undefined;
        for (const s of stmts) {
          if (s.getStart(sf) >= use.getStart(sf)) break;
          if (!ts.isVariableStatement(s)) continue;
          for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === use.text) found = d.initializer;
        }
        if (found) return found;
      }
      return undefined;
    };
    const isCopy = (e0: ts.Expression, depth = 0): boolean => {
      const e = strip(e0);
      if (ts.isIdentifier(e)) {
        if (e.text === 'undefined') return true;
        const init = depth < 3 ? initializerOf(e) : undefined;
        return init !== undefined && isCopy(init, depth + 1);
      }
      if ((ts.isPropertyAccessExpression(e) && e.name.text === 'completedBy')
        || (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression) && e.argumentExpression.text === 'completedBy')) return true;
      if (ts.isConditionalExpression(e)) return isCopy(e.whenTrue, depth) && isCopy(e.whenFalse, depth);
      if (ts.isBinaryExpression(e) && (e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || e.operatorToken.kind === ts.SyntaxKind.BarBarToken)) return isCopy(e.left, depth) && isCopy(e.right, depth);
      return false;
    };
    const add = (node: ts.Node, what: What) => {
      const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      hits.push({ file, line: line + 1, col: character + 1, what, text: sf.text.split('\n')[line]!.trim().slice(0, 200) });
    };
    const visit = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node)) {
        const own = new Map<string, ts.ObjectLiteralElementLike>();
        for (const p of node.properties) { const n = nameOf(p); if (n) own.set(n, p); }
        const on = (n: string) => own.has(n) && !isOff(initOf(own.get(n)!));
        const claimOrSlot = on('inFlight') || on('released');
        if (own.has('firstToolCallId') && (own.has('at') || own.has('firstRunId')) && !claimOrSlot && !on('provisional')) {
          add(node, own.has('canonical') ? 'semantic success' : 'marker success');
        }
        const first = own.get('first');
        if (first && !claimOrSlot && (own.has('v') || own.has('toolName') || own.has('identity'))) {
          const v = initOf(first);
          const s = v ? strip(v) : undefined;
          if (s && (ts.isObjectLiteralExpression(s) || ts.isIdentifier(s))) add(node, 'xid success');
        }
        const by = own.get('completedBy');
        if (by) { const v = initOf(by); if (v && !isCopy(v)) add(by, 'completion beside a holder'); }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return hits;
}

const rel = (f: string) => relative(ROOT, f);
const show = (h: Hit[]) => h.map((x) => `${rel(x.file)}:${x.line}:${x.col}  ${x.what}  — ${x.text}`).join('\n');
// UPGRADE_CARRIERS: the 0.18 upgrade (`store/upgrade/`) is a legitimate second writer: it carries the stored record as it is
// (a success a 0.18 engine already wrote), it builds no new one. Each entry names its file and the EXACT number of shapes there.
const UPGRADE_CARRIERS: Array<{ file: string; count: number; why: string }> = [
  { file: 'packages/durable/src/store/upgrade/sides.ts', count: 2, why: 'the 0.18 upgrade carries the stored record as it is' },
  { file: 'packages/durable/src/store/upgrade/threads.ts', count: 2, why: 'the 0.18 upgrade carries the stored record as it is' },
];
const isCarried = (h: Hit) => UPGRADE_CARRIERS.some((c) => c.file === rel(h.file));
const isReadOnly = (h: Hit) => READ_ONLY.some((r) => r.file === rel(h.file) && h.text.includes(r.text));

describe('K12-44: only one module writes a success onto a side record (dup marker, xid, semantic record)', () => {
  it('the allowed module is set and exists', () => {
    // One module per store: today's engine and the new store (phase A); B4 moves the engine and this becomes one again.
    expect(ALLOWED, 'one module per store').toHaveLength(2);
    expect(ALLOWED.filter((f) => !f.includes('/src/store/')), 'one module of today\'s engine').toHaveLength(1);
    const allowed = ALLOWED[0]!;
    expect(allowed.includes('<TBD>'), `ALLOWED is still the placeholder '${allowed}': the implementer sets it to the module holding the success-over-side-record function`).toBe(false);
    expect(existsSync(join(ROOT, allowed)), `ALLOWED names no file: ${allowed}`).toBe(true);
  });

  it('the allowed module builds the success for all three side records and the completion beside a holder', () => {
    const allowed = join(ROOT, ALLOWED[0]!);
    if (!existsSync(allowed)) expect.fail(`ALLOWED names no file: ${ALLOWED[0]}`);
    const kinds = new Set(scan([allowed]).map((h) => (h.what === 'semantic success' ? 'marker success' : h.what)));
    // A semantic success built by spreading the draft's fields reads as a marker-shaped success: the two are counted as one kind.
    expect([...kinds].sort(), `the one function's module builds each kind of success (else another module still does):\n${show(scan([allowed]))}`)
      .toEqual(['completion beside a holder', 'marker success', 'xid success']);
  });

  it('no source file outside the allowed module builds a success for a dup marker, an xid or a semantic record', () => {
    const allowed = new Set(ALLOWED.map((p) => join(ROOT, p)));
    const all = scan(sourceFiles()).filter((h) => !allowed.has(h.file));
    const stale = READ_ONLY.filter((r) => all.filter((h) => r.file === rel(h.file) && h.text.includes(r.text)).length !== 1);
    expect(stale.map((r) => `${r.file}: ${r.text}`), 'READ_ONLY entries that match no built shape any more (or more than one): remove or update them').toEqual([]);
    const carried = UPGRADE_CARRIERS.filter((c) => all.filter((h) => c.file === rel(h.file)).length !== c.count);
    expect(carried.map((c) => `${c.file}: ${all.filter((h) => c.file === rel(h.file)).length} shape(s), listed ${c.count}`), 'UPGRADE_CARRIERS counts must be exact').toEqual([]);
    const hits = all.filter((h) => !isReadOnly(h) && !isCarried(h));
    console.log(`[K12-44 hygiene] ${hits.length} success construction(s) outside ${ALLOWED.join(', ')}:\n${show(hits)}`);
    expect(hits, `successes built for a side record outside ${ALLOWED.join(', ')} — go through the one success-over-side-record function:\n${show(hits)}`).toEqual([]);
  }, 120_000);

  // ── controls: the scan finds every form, and none of the look-alikes ────────────────────────────────────────────────────
  const FIX = join(ROOT, 'packages', 'durable', 'src', '__k1244_fixture__.ts');
  const one = (code: string) => scan([FIX], new Map([[FIX, code]]));

  it('the scan catches every direct form (positive controls)', () => {
    const MUST: Array<[string, string, What]> = [
      ['a marker success (K-1 shape)', `declare const o: any; declare const now: number; export const s = { firstToolCallId: o.toolCallId, firstRunId: o.runId, ...(o.key ? { callKey: o.key } : {}), at: now };`, 'marker success'],
      ['a marker success from a completion (completionOf shape)', `declare const c: any; export const s = { firstToolCallId: c.toolCallId, ...(c.runId ? { firstRunId: c.runId } : {}), at: c.at };`, 'marker success'],
      ['a marker success with inFlight: false', `declare const o: any; export const s = { firstToolCallId: o.t, firstRunId: o.r, at: 1, inFlight: false };`, 'marker success'],
      ['a semantic success', `declare const d: any; export const s = { v: 1, canonical: d.canonical, firstToolCallId: d.t, at: 1 };`, 'semantic success'],
      ['an xid success', `declare const p: any; export const s = { v: 1, toolName: p.toolName, identity: p.identity, amounts: {}, first: { runId: 'r', toolCallId: 't', at: 1 } };`, 'xid success'],
      ['an xid success with a named first', `declare const f: any; export const s = { v: 1, first: f };`, 'xid success'],
      ['a completion beside, literal', `declare const cur: any; export const s = { ...cur, completedBy: { runId: 'A', toolCallId: 't', at: 1 } };`, 'completion beside a holder'],
      ['a completion beside, from a call', `declare const cur: any; declare function mk(): any; export const s = { ...cur, completedBy: mk() };`, 'completion beside a holder'],
      ['a completion beside, through a name bound to a literal', `declare const cur: any; const c = { runId: 'A', toolCallId: 't', at: 1 }; export const s = { ...cur, completedBy: c };`, 'completion beside a holder'],
      ['a completion beside, from a parameter', `export const f = (cur: any, c: any) => ({ ...cur, completedBy: c });`, 'completion beside a holder'],
      ['a completion beside, a name shadowing a copy', `declare const m: any; const c = m.completedBy; export const f = () => { const c = { runId: 'A', toolCallId: 't', at: 1 }; return { ...m, completedBy: c }; };`, 'completion beside a holder'],
      ['a completion beside, conditional literal', `declare const cur: any; declare const k: boolean; export const s = { ...cur, ...(k ? { completedBy: { toolCallId: 't', at: 1 } } : {}) };`, 'completion beside a holder'],
    ];
    const missed = MUST.filter(([, code, what]) => !one(code).some((h) => h.what === what)).map(([name]) => name);
    expect(missed, 'forms the scan does not catch').toEqual([]);
  });

  it('the scan does not count the look-alikes (negative controls)', () => {
    const MUST_NOT: Array<[string, string]> = [
      ['a comment', `// { firstToolCallId: x, at: 1 } and completedBy: { runId }\nexport const a = 1;`],
      ['a string', `export const a = '{ firstToolCallId: x, at: 1, first: {} }';`],
      ['a type', `export interface M { firstToolCallId: string; at: number; first?: { runId: string }; completedBy?: { runId: string } }`],
      ['an in-flight claim', `export const m = { firstToolCallId: 't', firstRunId: 'r', at: 1, inFlight: true, ttlMs: 1 };`],
      ['a released slot', `export const m = { firstToolCallId: 't', firstRunId: 'r', at: 1, released: true };`],
      ['a provisional semantic record', `export const m = { canonical: 'c', firstToolCallId: 't', firstRunId: 'r', at: 1, provisional: true };`],
      ['an in-flight xid', `export const x = { v: 1, first: { runId: 'r', toolCallId: 't', at: 1 }, inFlight: true };`],
      ['a released xid', `export const x = { v: 1, first: { runId: 'r', toolCallId: 't', at: 1 }, released: true };`],
      ['a detail naming the first call (no time)', `declare const m: any; export const d = { toolName: 'pay', argsHash: 'h', firstToolCallId: m.firstToolCallId, toolCallId: 'c' };`],
      ['a signal naming the first call', `export const s = { source: 'duplicate-guard', origin: 'marker', firstToolCallId: 't' };`],
      ['a takeover carrying the completion standing', `declare const from: any; declare const claim: any; export const c = { ...claim, ...(from.completedBy ? { completedBy: from.completedBy } : {}) };`],
      ['a renewal keeping it (optional chain)', `declare const stored: any; declare const r: any; export const c = { ...r, completedBy: stored?.completedBy };`],
      ['a copy through a name', `declare const m: any; const c = m?.inFlight === true ? m.completedBy : undefined; export const x = { ...m, completedBy: c };`],
      ['a claim renewed by spreading it', `declare const held: any; export const r = { ...held.claimed, first: { ...held.claimed.first, at: 2 } };`],
      ['an unrelated object with a first field', `declare const was: any; export const run = was ? { first: was.first, last: 1 } : { first: 1, last: 1 };`],
      ['taking a completion off', `declare const m: any; const { completedBy: _c, ...rest } = m; export { rest };`],
    ];
    const false_ = MUST_NOT.map(([name, code]) => [name, one(code)] as const).filter(([, h]) => h.length > 0).map(([name, h]) => `${name}: ${show(h)}`);
    expect(false_, 'look-alikes the scan counts').toEqual([]);
  });
});
