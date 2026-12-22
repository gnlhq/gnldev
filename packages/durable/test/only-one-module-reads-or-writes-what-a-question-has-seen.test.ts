// K-12 K12-38: ONE WRITER, ONE READER, ENFORCED. What a suspended question has seen (`twin`, `twinCall`, `twinCalls` of a
// `__gnl_suspend` object) is built by one constructor and read by one reader, both in ONE module (`ALLOWED`). Any other source
// file that touches those fields directly — a property read or an object-literal write — is a red test here, not a verifier
// finding: four rounds (K12-34 → 35 → 36 → 37) each missed a reader or a writer of this list.
//
// THE IMPLEMENTER SETS `ALLOWED` to the module that holds the constructor and the reader. Until then this test is red twice:
// the module does not exist, and durable-tool.ts touches the fields directly (22 places at 0b727505 by the ruling's count; the
// scan counts each field occurrence and lists 24, every one with file:line:column).
//
// What the scan counts (TypeScript AST and type checker over `packages/*/src/**/*.ts`; comments, strings and type declarations
// never count):
//   - `x.twinCall`, `x.twinCalls`, `x['twinCall']`, an object-literal property or shorthand `twinCall`/`twinCalls`, and a
//     destructured `{ twinCall }`/`{ twinCalls }` — anywhere: these names exist only on a question.
//   - `twin` (a common word: "Postgres's twin", the repeat context's own `twin`) only where the object is a question:
//       a read/destructuring whose object expression mentions `__gnl_suspend`, is a variable initialised from such an
//       expression, or whose TYPE has a `twinCall` or `twinCalls` property;
//       an object-literal `twin` whose literal is (through spreads, parentheses and conditionals, within one function) the value
//       of a `__gnl_suspend` property, has a `twinCall`/`twinCalls`/`__gnl_suspend` sibling, or whose contextual type has a
//       `twinCall`/`twinCalls` property.
// The negative controls below pin both directions on small fixtures: every form above is caught, and the look-alikes are not.
// Its limit (K12-39 D1): it catches the direct forms this code base uses; a field reached through `any`, aliasing, a computed
// name or reflection escapes it, and is left to review.
import { describe, it, expect } from 'vitest';
import ts from 'typescript';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** THE ONE MODULE that may construct and read what a question has seen. The implementer sets it (repo-relative path). */
const ALLOWED = ['packages/durable/src/question-twins.ts'];
// UPGRADE_CARRIERS: the 0.18 upgrade (`store/upgrade/`) is a legitimate second reader: it carries the stored record as it is.
// Each entry names its file and the EXACT number of direct uses there.
const UPGRADE_CARRIERS: Array<{ file: string; count: number; why: string }> = [
  { file: 'packages/durable/src/store/upgrade/questions.ts', count: 3, why: 'the 0.18 upgrade carries the stored record as it is' },
];

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ONLY_ON_A_QUESTION = new Set(['twinCall', 'twinCalls']);
const NAMES = new Set(['twin', 'twinCall', 'twinCalls']);
const SUSPEND = '__gnl_suspend';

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

interface Hit { file: string; line: number; col: number; what: string; text: string }

/** The direct uses in `files` (absolute paths); `virtual` supplies in-memory contents (the negative controls). */
function scan(files: string[], virtual: Map<string, string> = new Map()): Hit[] {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true, noEmit: true, skipLibCheck: true, types: [], allowImportingTsExtensions: false,
  };
  const host = ts.createCompilerHost(options, true);
  const getSF = host.getSourceFile.bind(host);
  host.getSourceFile = (name, lang, ...rest) => (virtual.has(name) ? ts.createSourceFile(name, virtual.get(name)!, lang, true) : getSF(name, lang, ...rest));
  const exists = host.fileExists.bind(host);
  host.fileExists = (name) => virtual.has(name) || exists(name);
  const read = host.readFile.bind(host);
  host.readFile = (name) => virtual.get(name) ?? read(name);
  // Only files that mention one of the names can touch them; the program still resolves their imports (types across modules).
  const roots = files.filter((f) => /\btwin(Call|Calls)?\b/.test(virtual.get(f) ?? readFileSync(f, 'utf8')));
  const program = ts.createProgram(roots, options, host);
  const checker = program.getTypeChecker();
  const hits: Hit[] = [];

  const strip = (e: ts.Expression): ts.Expression => {
    let x = e;
    for (;;) {
      if (ts.isParenthesizedExpression(x) || ts.isNonNullExpression(x) || ts.isAsExpression(x) || ts.isTypeAssertionExpression(x) || ts.isSatisfiesExpression(x)) x = x.expression;
      else return x;
    }
  };
  const typeIsQuestion = (t: ts.Type | undefined): boolean => {
    if (!t) return false;
    const parts = t.isUnion() ? t.types : [t];
    return parts.some((p) => !!(checker.getPropertyOfType(p, 'twinCalls') || checker.getPropertyOfType(p, 'twinCall')));
  };
  const isQuestionExpr = (e0: ts.Expression, depth = 0): boolean => {
    const e = strip(e0);
    if (e.getText().includes(SUSPEND)) return true;
    let t: ts.Type | undefined;
    try { t = checker.getNonNullableType(checker.getTypeAtLocation(e)); } catch { t = undefined; }
    if (typeIsQuestion(t)) return true;
    if (depth < 3 && ts.isIdentifier(e)) {
      const sym = checker.getSymbolAtLocation(e);
      for (const d of sym?.declarations ?? []) {
        if (ts.isVariableDeclaration(d) && d.initializer && isQuestionExpr(d.initializer, depth + 1)) return true;
        if (ts.isBindingElement(d)) {
          // `const { __gnl_suspend: sus } = x` / `const { __gnl_suspend } = x`
          const prop = d.propertyName ? d.propertyName.getText() : d.name.getText();
          if (prop === SUSPEND) return true;
        }
      }
    }
    return false;
  };
  const isFunctionBoundary = (n: ts.Node) => ts.isFunctionLike(n) || ts.isClassLike(n) || ts.isSourceFile(n);
  /** The literal is a question: the value of a `__gnl_suspend` property, through spreads/parens/conditionals, in one function. */
  const literalIsQuestion = (lit: ts.ObjectLiteralExpression): boolean => {
    for (const p of lit.properties) {
      const n = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : undefined;
      if (n && (ONLY_ON_A_QUESTION.has(n) || n === SUSPEND)) return true;
    }
    let t: ts.Type | undefined;
    try { t = checker.getContextualType(lit); } catch { t = undefined; }
    if (typeIsQuestion(t ? checker.getNonNullableType(t) : undefined)) return true;
    for (let n: ts.Node = lit.parent; n && !isFunctionBoundary(n); n = n.parent) {
      if (ts.isPropertyAssignment(n) && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name)) && n.name.text === SUSPEND) return true;
      if (!(ts.isParenthesizedExpression(n) || ts.isSpreadAssignment(n) || ts.isConditionalExpression(n) || ts.isBinaryExpression(n) || ts.isObjectLiteralExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isPropertyAssignment(n))) return false;
    }
    return false;
  };
  const add = (sf: ts.SourceFile, node: ts.Node, what: string) => {
    const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    hits.push({ file: sf.fileName, line: line + 1, col: character + 1, what, text: sf.text.split('\n')[line]!.trim().slice(0, 160) });
  };

  for (const sf of program.getSourceFiles()) {
    if (!roots.includes(sf.fileName)) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
      if (ts.isPropertyAccessExpression(node) && NAMES.has(node.name.text)) {
        const n = node.name.text;
        if (ONLY_ON_A_QUESTION.has(n) || isQuestionExpr(node.expression)) add(sf, node.name, `read .${n}`);
      } else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && NAMES.has(node.argumentExpression.text)) {
        const n = node.argumentExpression.text;
        if (ONLY_ON_A_QUESTION.has(n) || isQuestionExpr(node.expression)) add(sf, node.argumentExpression, `read ['${n}']`);
      } else if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && ts.isObjectLiteralExpression(node.parent)) {
        const n = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : undefined;
        if (n && NAMES.has(n) && (ONLY_ON_A_QUESTION.has(n) || literalIsQuestion(node.parent))) add(sf, node.name, `write ${n}:`);
      } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
        const n = (node.propertyName ?? node.name).getText();
        if (NAMES.has(n)) {
          const decl = node.parent.parent;
          const init = ts.isVariableDeclaration(decl) ? decl.initializer : undefined;
          let t: ts.Type | undefined;
          try { t = checker.getTypeAtLocation(node.parent); } catch { t = undefined; }
          if (ONLY_ON_A_QUESTION.has(n) || (init && isQuestionExpr(init)) || typeIsQuestion(t)) add(sf, node, `destructure { ${n} }`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return hits;
}

const show = (h: Hit[]) => h.map((x) => `${relative(ROOT, x.file)}:${x.line}:${x.col}  ${x.what}  — ${x.text}`).join('\n');

describe('K12-38: only one module reads or writes what a question has seen', () => {
  it('the allowed module is set, exists, and is not the engine module that holds the decisions', () => {
    expect(ALLOWED, 'one constructor/reader module').toHaveLength(1);
    const allowed = ALLOWED[0]!;
    expect(allowed.includes('<TBD>'), `ALLOWED is still the placeholder '${allowed}': the implementer sets it to the module holding the constructor and the reader`).toBe(false);
    expect(existsSync(join(ROOT, allowed)), `ALLOWED names no file: ${allowed}`).toBe(true);
    // Allowing the module where the 22 direct uses live would make the scan below prove nothing.
    expect(allowed, 'the allowed module is the single constructor/reader, not durable-tool.ts').not.toBe('packages/durable/src/durable-tool.ts');
  });

  it('no source file outside the allowed module touches `twin`, `twinCall` or `twinCalls` of a question directly', () => {
    const allowed = new Set(ALLOWED.map((p) => join(ROOT, p)));
    const all = scan(sourceFiles()).filter((h) => !allowed.has(h.file));
    const relOf = (f: string) => f.slice(ROOT.length + 1);
    const wrong = UPGRADE_CARRIERS.filter((c) => all.filter((h) => relOf(h.file) === c.file).length !== c.count);
    expect(wrong.map((c) => `${c.file}: ${all.filter((h) => relOf(h.file) === c.file).length} use(s), listed ${c.count}`), 'UPGRADE_CARRIERS counts must be exact').toEqual([]);
    const hits = all.filter((h) => !UPGRADE_CARRIERS.some((c) => c.file === relOf(h.file)));
    console.log(`[K12-38 hygiene] ${hits.length} direct use(s) outside ${ALLOWED.join(', ')}:\n${show(hits)}`);
    expect(hits, `direct uses of what a question has seen, outside ${ALLOWED.join(', ')} — go through the constructor / the reader:\n${show(hits)}`).toEqual([]);
  }, 180_000);

  // ── negative controls: the scan finds every form, and none of the look-alikes ──────────────────────────────────────────
  const FIX = join(ROOT, 'packages', 'durable', 'src', '__k1238_fixture__.ts');
  const one = (code: string) => scan([FIX], new Map([[FIX, code]]));

  it('the scan catches every direct form (positive controls)', () => {
    const MUST: Array<[string, string]> = [
      ['read through __gnl_suspend', `declare const rec: any; export const a = rec.output.__gnl_suspend.twin;`],
      ['optional read through __gnl_suspend', `declare const rec: any; export const a = rec?.output?.__gnl_suspend?.twin;`],
      ['twinCalls read on anything', `declare const x: any; export const a = x.twinCalls;`],
      ['twinCall element read', `declare const x: any; export const a = x['twinCall'];`],
      ['twin read on a typed question', `type Q = { twin?: string; twinCalls?: unknown[] }; export const f = (sus: Q) => sus.twin;`],
      ['twin read on an optional typed question', `type Q = { twin?: string; twinCall?: unknown }; export const f = (sus: Q | undefined) => sus?.twin;`],
      ['twin read on a variable initialised from __gnl_suspend', `declare const rec: any; const s = rec.output.__gnl_suspend; export const a = s.twin;`],
      ['twin read on a destructured __gnl_suspend', `declare const out: any; const { __gnl_suspend: s } = out; export const a = s.twin;`],
      ['twin destructured from a question', `declare const rec: any; const { twin } = rec.output.__gnl_suspend; export { twin };`],
      ['twinCalls destructured', `declare const s: any; const { twinCalls } = s; export { twinCalls };`],
      ['twin written in a __gnl_suspend literal', `declare const a: object; export const s = { __gnl_suspend: { ...a, twin: 'none' } };`],
      ['twin written in a spread inside __gnl_suspend', `declare const c: boolean; export const s = { __gnl_suspend: { reason: 'r', ...(c ? { twin: 'in-flight' } : {}) } };`],
      ['twin written beside twinCall', `export const f = () => ({ toolCallId: 'x', twin: 'completed' });\nexport const g = () => ({ twin: 'completed', twinCall: {} });`],
      ['twinCalls written alone (K12-37 shape)', `export const f = (n: unknown) => ({ twinCalls: [n] });`],
      ['twinCalls shorthand', `export const f = (twinCalls: unknown[]) => ({ twinCalls });`],
      ['twin written into a typed question', `type Q = { twin?: string; twinCalls?: unknown[] }; export const q: Q = { twin: 'none' };`],
    ];
    const missed = MUST.filter(([, code]) => one(code).length === 0).map(([name]) => name);
    expect(missed, 'forms the scan does not catch').toEqual([]);
    // 'twin written beside twinCall': only the literal with a twinCall sibling counts (2 hits: twin + twinCall), not the first.
    expect(one(MUST[12]![1]).map((h) => h.line)).toEqual([2, 2]);
  }, 60_000);

  it('the scan does not count the look-alikes (negative controls)', () => {
    const MUST_NOT: Array<[string, string]> = [
      ['a comment', `// see the Postgres twin: one transaction\nexport const a = 1;`],
      ['a string', `export const a = 'twin twinCall twinCalls';`],
      ['a type declaration', `export type Q = { twin?: string; twinCall?: unknown; twinCalls?: unknown[] };\nexport interface G { twin?: 'none' | 'in-flight' }`],
      ['the repeat context read', `type R = { twin: 'none' | 'in-flight'; note: string }; export const f = (now: R) => now.twin;`],
      ['the repeat context written', `export const f = (inFlight: boolean) => ({ twin: inFlight ? 'in-flight' : 'completed', note: '' });`],
      ['an asked-again value (calls, not twinCalls)', `type A = { twin: string; calls: unknown[] }; export const f = (again: A) => ({ x: again.twin, y: { twin: again.twin, calls: again.calls } });`],
      ['an unrelated object with a twin field', `declare const pair: { twin: number }; export const a = pair.twin;`],
    ];
    const false_ = MUST_NOT.map(([name, code]) => [name, one(code)] as const).filter(([, h]) => h.length > 0).map(([name, h]) => `${name}: ${show(h)}`);
    expect(false_, 'look-alikes the scan counts').toEqual([]);
  }, 60_000);
});
