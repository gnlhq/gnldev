// Finds what a TypeScript source takes from a module, in EVERY import form, by the compiler's own parser:
//   named import, `import * as`, `import type`, default import, `import x = require()`, `export {…} from`,
//   `export * from`, `export * as ns from`, dynamic `import()`, `require()` and `import('m').T` in a type.
//
// Each hit says which names are taken. When a namespace, a dynamic import or a `require()` result is used
// in a way that cannot be resolved to member names (passed along, spread, indexed by a variable), the hit
// carries the name `*`: the whole module is reachable, so a caller must treat it as every name.
import ts from 'typescript';

export type ImportForm =
  | 'named' | 'type' | 'default' | 'namespace' | 'import-equals'
  | 'reexport' | 'reexport-all' | 'dynamic' | 'require' | 'import-type';

export interface ImportHit { from: string; name: string; form: ImportForm }

const WHOLE = '*';

function skipWrappers(n: ts.Node): ts.Node {
  let cur = n;
  while (cur.parent && (ts.isParenthesizedExpression(cur.parent) || ts.isAwaitExpression(cur.parent) || ts.isNonNullExpression(cur.parent) || ts.isAsExpression(cur.parent) || ts.isSatisfiesExpression(cur.parent))) cur = cur.parent;
  return cur;
}

function bindingNames(p: ts.ObjectBindingPattern): string[] {
  return p.elements.map((e) => (e.dotDotDotToken ? WHOLE : e.propertyName && (ts.isIdentifier(e.propertyName) || ts.isStringLiteral(e.propertyName)) ? e.propertyName.text : ts.isIdentifier(e.name) && !e.propertyName ? e.name.text : WHOLE));
}

/** The member names read from the module value that `node` evaluates to (an expression whose value is the module). */
function membersUsed(sf: ts.SourceFile, node: ts.Node): string[] {
  const top = skipWrappers(node);
  const p = top.parent;
  if (!p) return [WHOLE];
  if (ts.isPropertyAccessExpression(p) && p.expression === top) {
    if (p.name.text === 'then' && ts.isCallExpression(p.parent) && p.parent.expression === p) {
      const cb = p.parent.arguments[0];
      const param = cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) ? cb.parameters[0] : undefined;
      if (param && ts.isObjectBindingPattern(param.name)) return bindingNames(param.name);
      if (param && ts.isIdentifier(param.name)) return identifierUses(sf, param.name.text, param.name);
      return [WHOLE];
    }
    return [p.name.text];
  }
  if (ts.isElementAccessExpression(p) && p.expression === top) return ts.isStringLiteralLike(p.argumentExpression) ? [p.argumentExpression.text] : [WHOLE];
  if (ts.isVariableDeclaration(p) && p.initializer === top) {
    if (ts.isObjectBindingPattern(p.name)) return bindingNames(p.name);
    if (ts.isIdentifier(p.name)) return identifierUses(sf, p.name.text, p.name);
  }
  return [WHOLE];
}

/** Member names read through an identifier that holds the module value (declaration node excluded). */
function identifierUses(sf: ts.SourceFile, id: string, declaration: ts.Node): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && n.text === id && n !== declaration) {
      const p = n.parent;
      if (ts.isPropertyAccessExpression(p) && p.expression === n) out.push(p.name.text);
      else if (ts.isElementAccessExpression(p) && p.expression === n) out.push(ts.isStringLiteralLike(p.argumentExpression) ? p.argumentExpression.text : WHOLE);
      else if (ts.isQualifiedName(p) && p.left === n) out.push(p.right.text);
      else if (ts.isVariableDeclaration(p) && p.initializer === n && ts.isObjectBindingPattern(p.name)) out.push(...bindingNames(p.name));
      else if (ts.isPropertyAssignment(p) && p.name === n) { /* a key that happens to share the name */ }
      else if (ts.isPropertyAccessExpression(p) && p.name === n) { /* `x.id`, a different binding */ }
      else if (ts.isTypeQueryNode(p)) { /* `typeof ns` alone says nothing about members */ }
      else out.push(WHOLE);
    }
    n.forEachChild(visit);
  };
  visit(sf);
  return out;
}

/** Every name the source takes from any module, in any import form. `from` is the module specifier as written. */
export function importHitsOf(source: string, fileName = 'file.ts'): ImportHit[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true, fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: ImportHit[] = [];
  const add = (from: string, names: string[], form: ImportForm): void => {
    // No resolvable member (e.g. a side-effect import, or a module value that is never read): the module is
    // still touched, so the hit stays, with an empty name that is no contract name.
    for (const name of names.length ? names : ['']) out.push({ from, name, form });
  };
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      const from = n.moduleSpecifier.text;
      const c = n.importClause;
      if (c?.name) add(from, ['default'], 'default');
      const b = c?.namedBindings;
      if (b && ts.isNamedImports(b)) add(from, b.elements.map((e) => (e.propertyName ?? e.name).text), c!.isTypeOnly ? 'type' : 'named');
      if (b && ts.isNamespaceImport(b)) add(from, [...new Set(identifierUses(sf, b.name.text, b.name))], 'namespace');
    } else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference) && ts.isStringLiteral(n.moduleReference.expression)) {
      add(n.moduleReference.expression.text, [...new Set(identifierUses(sf, n.name.text, n.name))], 'import-equals');
    } else if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      const from = n.moduleSpecifier.text;
      if (n.exportClause && ts.isNamedExports(n.exportClause)) add(from, n.exportClause.elements.map((e) => (e.propertyName ?? e.name).text), 'reexport');
      else add(from, [WHOLE], 'reexport-all');
    } else if (ts.isCallExpression(n) && n.arguments.length >= 1 && ts.isStringLiteralLike(n.arguments[0]!)) {
      const arg = n.arguments[0] as ts.StringLiteralLike;
      if (n.expression.kind === ts.SyntaxKind.ImportKeyword) add(arg.text, [...new Set(membersUsed(sf, n))], 'dynamic');
      else if (ts.isIdentifier(n.expression) && n.expression.text === 'require') add(arg.text, [...new Set(membersUsed(sf, n))], 'require');
    } else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument) && ts.isStringLiteral(n.argument.literal)) {
      const q = n.qualifier;
      const first = q ? (ts.isIdentifier(q) ? q : (function left(x: ts.EntityName): ts.Identifier { return ts.isIdentifier(x) ? x : left(x.left); })(q)) : undefined;
      add(n.argument.literal.text, [first ? first.text : WHOLE], 'import-type');
    }
    n.forEachChild(visit);
  };
  visit(sf);
  return out;
}
