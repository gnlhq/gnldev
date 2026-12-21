#!/usr/bin/env node
// Static scan of every package source for calls of the OLD storage port and of key-builder functions.
//
//   node scripts/scan-old-port.mjs            writes packages/durable/test/tripwire/static-scan.json
//
// Sources: packages/*/src/**/*.{ts,tsx} (tests, dist, .d.ts excluded). One TypeScript Program over all of them
// (the @gnldev/* packages are mapped onto their sources, so cross-package receivers have real types).
// The old-port method set is read from the interfaces in src/contract/{journal,storage}.ts, not typed by hand.
// The output is sorted and carries no timestamp: two runs give the same bytes. See test/tripwire/README.md.

import { readdirSync, readFileSync, statSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outFile = join(root, 'packages/durable/test/tripwire/static-scan.json');
const rel = (f) => relative(root, f).split(sep).join('/');
const t0 = Date.now();

// ---- source files -----------------------------------------------------------------------------------------
const files = [];
const pkgDirs = readdirSync(join(root, 'packages')).filter((d) => existsSync(join(root, 'packages', d, 'src')));
function walk(dir) {
  for (const e of readdirSync(dir).sort()) {
    const p = join(dir, e);
    const st = statSync(p);
    if (st.isDirectory()) { if (e !== 'node_modules' && e !== 'dist') walk(p); }
    else if (/\.(ts|tsx)$/.test(e) && !e.endsWith('.d.ts')) files.push(p);
  }
}
for (const d of pkgDirs) walk(join(root, 'packages', d, 'src'));

// ---- program ----------------------------------------------------------------------------------------------
const paths = {};
for (const d of pkgDirs) {
  const pj = JSON.parse(readFileSync(join(root, 'packages', d, 'package.json'), 'utf8'));
  const entry = ['index.ts', 'index.tsx'].map((n) => join(root, 'packages', d, 'src', n)).find(existsSync);
  if (entry) paths[pj.name] = [entry];
  // subpath exports: "./dist/X.d.ts" -> src/X.ts(x), so `@gnldev/durable/contract` resolves to source, not to a stale dist
  for (const [sub, target] of Object.entries(pj.exports ?? {})) {
    if (sub === '.' || typeof target !== 'object' || typeof target.types !== 'string') continue;
    const m = /^\.\/dist\/(.+)\.d\.ts$/.exec(target.types);
    const src = m && ['.ts', '.tsx'].map((x) => join(root, 'packages', d, 'src', m[1] + x)).find(existsSync);
    if (src) paths[`${pj.name}/${sub.slice(2)}`] = [src];
  }
}
const program = ts.createProgram(files, {
  target: ts.ScriptTarget.ES2022,
  lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  jsx: ts.JsxEmit.ReactJSX,
  strict: true,
  skipLibCheck: true,
  esModuleInterop: true,
  resolveJsonModule: true,
  noEmit: true,
  baseUrl: root,
  paths,
});
const checker = program.getTypeChecker();
const srcSet = new Set(files.map((f) => resolve(f)));
const sources = program.getSourceFiles().filter((sf) => srcSet.has(resolve(sf.fileName)));

// ---- old-port method set, from the contract interfaces ----------------------------------------------------
const CONTRACT_FILES = ['packages/durable/src/contract/journal.ts', 'packages/durable/src/contract/storage.ts'].map((f) => resolve(root, f));
const PORT_IFACES = ['Journal', 'RunJournal', 'WorkStore', 'MemoryStore']; // method names come from these
const PORT_TYPES = new Set([...PORT_IFACES, 'Storage']); // a receiver whose type is or extends one of these is `port`
const NOT_PORT_CONTRACT = new Set(['CacheStore', 'MetaStore', 'VectorStore']); // declared by the contract, left out by name (plan PL72l)
const methodSet = new Map(); // name -> Set(interfaces)
for (const cf of CONTRACT_FILES) {
  const sf = program.getSourceFile(cf);
  if (!sf) throw new Error(`contract file missing: ${rel(cf)}`);
  for (const st of sf.statements) {
    if (ts.isInterfaceDeclaration(st) && PORT_IFACES.includes(st.name.text)) {
      for (const m of st.members) {
        const nm = m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) ? m.name.text : undefined;
        if (!nm) continue;
        const isFn = ts.isMethodSignature(m) || (ts.isPropertySignature(m) && m.type && ts.isFunctionTypeNode(m.type));
        if (!isFn) continue;
        if (!methodSet.has(nm)) methodSet.set(nm, new Set());
        methodSet.get(nm).add(st.name.text);
      }
    }
  }
}
// helper names the task / plan lists next to the interface methods; kept only if some source file defines or calls them as methods
for (const extra of ['deleteExact', 'listRunsPaged']) if (!methodSet.has(extra)) methodSet.set(extra, new Set(['(named by the plan)']));

// ---- key builders -----------------------------------------------------------------------------------------
const BUILDER_NAME = /(Key|Prefix|Keys|KeyOf)$/;
const BUILDER_EXCLUDE = /^(is|parse|decode|compare|load|trusted|generate|sorted|escape|has|with|original|delete|threadIdOf|toolIdFrom|modelStepFrom|scopeOf|runOf|runIdOf|api|refuse|assert)|(FromKey|OfKey)$/;
const OBJECT_NAME = /Keys$/;
const isStringish = (t) => {
  const parts = t.isUnion() ? t.types : [t];
  let sawString = false;
  for (const p of parts) {
    if (p.flags & (ts.TypeFlags.String | ts.TypeFlags.StringLiteral | ts.TypeFlags.TemplateLiteral)) sawString = true;
    else if (!(p.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void))) return false;
  }
  return sawString;
};
const returnTypeOf = (node) => {
  const sig = checker.getSignatureFromDeclaration(node);
  return sig ? checker.getReturnTypeOfSignature(sig) : undefined;
};
const fnLike = (n) => n && (ts.isArrowFunction(n) || ts.isFunctionExpression(n));
const unwrap = (n) => { while (n && (ts.isAsExpression(n) || ts.isParenthesizedExpression(n) || ts.isSatisfiesExpression?.(n))) n = n.expression; return n; };
const plainBuilders = new Map(); // name -> declaring file
const objectBuilders = new Map(); // `obj.prop` -> declaring file
for (const sf of sources) {
  const visit = (n) => {
    if (ts.isFunctionDeclaration(n) && n.name && BUILDER_NAME.test(n.name.text) && !BUILDER_EXCLUDE.test(n.name.text)) {
      const rt = returnTypeOf(n);
      if (rt && isStringish(rt)) plainBuilders.set(n.name.text, rel(sf.fileName));
    } else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const nm = n.name.text;
      const init = unwrap(n.initializer);
      if (fnLike(init) && BUILDER_NAME.test(nm) && !BUILDER_EXCLUDE.test(nm)) {
        const rt = returnTypeOf(init);
        if (rt && isStringish(rt)) plainBuilders.set(nm, rel(sf.fileName));
      } else if (init && ts.isObjectLiteralExpression(init) && OBJECT_NAME.test(nm)) {
        for (const p of init.properties) {
          const pn = p.name && ts.isIdentifier(p.name) ? p.name.text : undefined;
          const fn = ts.isPropertyAssignment(p) ? unwrap(p.initializer) : ts.isMethodDeclaration(p) ? p : undefined;
          if (!pn || !fn || !(fnLike(fn) || ts.isMethodDeclaration(fn))) continue;
          const rt = returnTypeOf(fn);
          if (rt && isStringish(rt)) objectBuilders.set(`${nm}.${pn}`, rel(sf.fileName));
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}

// ---- receiver classification ------------------------------------------------------------------------------
const OTHER_LIB = /^(Map|Set|WeakMap|WeakSet|Headers|URLSearchParams|URL|Array|ReadonlyArray|ReadonlyMap|ReadonlySet|String|Object|Date|Promise|Response|Request|FormData|Storage_DOM|RegExp|Buffer|Uint8Array|Record|Console|Event|EventTarget|AbortSignal|AbortController|WeakRef|Intl)$/;
const inNodeModules = (d) => /[\\/]node_modules[\\/]/.test(d.getSourceFile().fileName) || /[\\/]typescript[\\/]lib[\\/]/.test(d.getSourceFile().fileName);
function typeNames(t, seen = new Set(), depth = 0) {
  // names of the type and everything it extends / implements, plus whether a declaration is a contract type
  const out = [];
  if (!t || seen.has(t) || depth > 8) return out;
  seen.add(t);
  if (t.isUnionOrIntersection()) { for (const p of t.types) out.push(...typeNames(p, seen, depth + 1)); return out; }
  if (t.aliasSymbol && /^(Partial|Required|Readonly|Pick|Omit|NonNullable)$/.test(t.aliasSymbol.getName()) && t.aliasTypeArguments?.[0]) {
    out.push(...typeNames(t.aliasTypeArguments[0], seen, depth + 1));
    return out;
  }
  const sym = t.getSymbol() ?? t.aliasSymbol;
  if (sym && !/^__/.test(sym.getName())) { // anonymous object types (`__type`, `__object`) carry no name to judge by
    const decls = sym.declarations ?? [];
    out.push({ name: sym.getName(), external: decls.length > 0 && decls.every(inNodeModules), contract: decls.some((d) => CONTRACT_FILES.includes(resolve(d.getSourceFile().fileName))) });
    for (const d of decls) {
      if ((ts.isClassDeclaration(d) || ts.isInterfaceDeclaration(d)) && d.heritageClauses) {
        for (const hc of d.heritageClauses) for (const ht of hc.types) out.push(...typeNames(checker.getTypeAtLocation(ht.expression), seen, depth + 1));
      }
    }
  }
  try { for (const b of checker.getBaseTypes?.(t) ?? []) out.push(...typeNames(b, seen, depth + 1)); } catch { /* not a class/interface */ }
  return out;
}
function classify(recvNode) {
  let t;
  try { t = checker.getTypeAtLocation(recvNode); } catch { return { kind: 'unknown', type: '' }; }
  if (!t) return { kind: 'unknown', type: '' };
  if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return { kind: 'unknown', type: t.flags & ts.TypeFlags.Any ? 'any' : 'unknown' };
  const nn = checker.getNonNullableType(t);
  let text = '';
  try { text = checker.typeToString(nn, undefined, ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope).slice(0, 80); } catch { /* ignore */ }
  const names = typeNames(nn);
  if (names.some((n) => PORT_TYPES.has(n.name) && n.contract)) return { kind: 'port', type: text };
  // a structural view of the port (JournalLike, JournalReader, an inline pick): not external, and it carries at least
  // three of the port's method names as members
  if (!names.some((n) => n.external) && [...methodSet.keys()].filter((k) => nn.getProperty(k)).length >= 3) return { kind: 'port', type: text };
  if (names.some((n) => NOT_PORT_CONTRACT.has(n.name) && n.contract)) return { kind: 'other', type: text };
  if (nn.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike)) return { kind: 'other', type: text };
  if (names.length && names.every((n) => OTHER_LIB.test(n.name) || n.external)) return { kind: 'other', type: text };
  if (checker.isArrayType?.(nn) || checker.isTupleType?.(nn)) return { kind: 'other', type: text };
  if (/^error$/.test(text)) return { kind: 'unknown', type: text };
  return { kind: 'unknown', type: text };
}

// ---- enclosing function -----------------------------------------------------------------------------------
const nameText = (n) => (n ? (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNumericLiteral(n) ? n.text : ts.isComputedPropertyName(n) ? `[${n.expression.getText().slice(0, 30)}]` : ts.isPrivateIdentifier(n) ? n.text : n.getText()) : undefined);
function ownName(fn) {
  // the name a function node answers to, or undefined if anonymous
  const p = fn.parent;
  if (ts.isFunctionDeclaration(fn)) return fn.name?.text ?? 'default';
  if (ts.isMethodDeclaration(fn) || ts.isGetAccessor(fn) || ts.isSetAccessor(fn) || ts.isConstructorDeclaration(fn)) {
    const own = ts.isConstructorDeclaration(fn) ? 'constructor' : nameText(fn.name);
    const host = p;
    if (ts.isClassLike(host)) return `${host.name?.text ?? '<class>'}.${own}`;
    if (ts.isObjectLiteralExpression(host)) {
      const o = objLabel(host);
      return o ? `${o}.${own}` : own;
    }
    return own;
  }
  if (ts.isFunctionExpression(fn) && fn.name) return fn.name.text;
  if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
    let q = fn.parent;
    while (q && (ts.isParenthesizedExpression(q) || ts.isAsExpression(q) || ts.isSatisfiesExpression?.(q) || ts.isNonNullExpression(q))) q = q.parent;
    if (q && ts.isVariableDeclaration(q) && ts.isIdentifier(q.name)) return q.name.text;
    if (q && ts.isPropertyDeclaration(q)) return `${ts.isClassLike(q.parent) ? q.parent.name?.text ?? '<class>' : '?'}.${nameText(q.name)}`;
    if (q && ts.isPropertyAssignment(q)) { const o = objLabel(q.parent); return o ? `${o}.${nameText(q.name)}` : nameText(q.name); }
    if (q && ts.isBinaryExpression(q) && q.operatorToken.kind === ts.SyntaxKind.EqualsToken) return q.left.getText().replace(/\s+/g, '').slice(0, 60);
  }
  return undefined;
}
function objLabel(obj) {
  let q = obj.parent;
  while (q && (ts.isParenthesizedExpression(q) || ts.isAsExpression(q) || ts.isSatisfiesExpression?.(q))) q = q.parent;
  if (q && ts.isVariableDeclaration(q) && ts.isIdentifier(q.name)) return q.name.text;
  if (q && ts.isPropertyAssignment(q) && ts.isObjectLiteralExpression(q.parent)) { const o = objLabel(q.parent); return o ? `${o}.${nameText(q.name)}` : nameText(q.name); }
  return undefined;
}
function enclosing(node) {
  let anon = false;
  for (let n = node.parent; n; n = n.parent) {
    if (ts.isFunctionLike(n) || ts.isClassStaticBlockDeclaration?.(n)) {
      if (ts.isClassStaticBlockDeclaration?.(n)) return `${n.parent.name?.text ?? '<class>'}.<static>${anon ? '#anon' : ''}`;
      const nm = ownName(n);
      if (nm) return nm + (anon ? '#anon' : '');
      anon = true;
    }
  }
  return '<module>' + (anon ? '#anon' : '');
}

// ---- scan -------------------------------------------------------------------------------------------------
const shorten = (s) => { s = s.replace(/\s+/g, ' ').trim(); return s.length > 60 ? s.slice(0, 57) + '...' : s; };
const pkgOf = (f) => rel(f).split('/')[1];
const entries = [];
const pos = (sf, node) => { const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf)); return { line: line + 1, column: character + 1 }; };
const calleeProp = (callee) => {
  if (ts.isPropertyAccessExpression(callee)) return { name: callee.name.text, recv: callee.expression };
  if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)) return { name: callee.argumentExpression.text, recv: callee.expression };
  return undefined;
};
for (const sf of sources) {
  const pkg = pkgOf(sf.fileName);
  const file = rel(sf.fileName);
  const push = (node, extra) => entries.push({ package: pkg, file, ...pos(sf, node), ...extra, enclosingFunction: enclosing(node) });
  const visit = (n) => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const cp = calleeProp(callee);
      if (cp) {
        // (a) old-port method call, any receiver
        if (methodSet.has(cp.name)) {
          const c = classify(cp.recv);
          push(n, { category: 'port-method', name: cp.name, form: 'call', receiver: shorten(cp.recv.getText(sf)), receiverKind: c.kind, receiverType: c.type });
        }
        // x.method.bind/call/apply(...) : the method is reached by reference
        if (['bind', 'call', 'apply'].includes(cp.name)) {
          const inner = calleeProp(unwrap(cp.recv));
          if (inner && methodSet.has(inner.name)) {
            const c = classify(inner.recv);
            push(n, { category: 'port-method', name: inner.name, form: cp.name, receiver: shorten(inner.recv.getText(sf)), receiverKind: c.kind, receiverType: c.type });
          }
        }
        // (b) key builders: obj.prop(...) of a *Keys object, RUN_KEYED_FAMILIES[..].prefix(...)
        const recvText = cp.recv.getText(sf);
        if (ts.isIdentifier(cp.recv) && objectBuilders.has(`${recvText}.${cp.name}`)) {
          push(n, { category: 'key-builder', name: `${recvText}.${cp.name}`, form: 'call', receiver: recvText, receiverKind: 'builder', receiverType: '' });
        } else if (/^RUN_KEYED_FAMILIES\b/.test(recvText)) {
          push(n, { category: 'key-builder', name: `RUN_KEYED_FAMILIES.${cp.name}`, form: 'call', receiver: shorten(recvText), receiverKind: 'builder', receiverType: '' });
        } else if (ts.isIdentifier(cp.recv) === false && plainBuilders.has(cp.name) && ts.isPropertyAccessExpression(callee) && /^(\w+\.)?\w+$/.test(recvText) && false) {
          /* namespace-import calls (ns.fooKey) are matched below */
        }
        if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(cp.recv) && plainBuilders.has(cp.name) && !objectBuilders.has(`${recvText}.${cp.name}`)) {
          // namespace import `import * as k from './keys.js'; k.fooKey(...)`
          const sym = checker.getSymbolAtLocation(cp.recv);
          if (sym && (sym.flags & ts.SymbolFlags.Alias)) push(n, { category: 'key-builder', name: cp.name, form: 'call', receiver: recvText, receiverKind: 'builder', receiverType: '' });
        }
      } else if (ts.isIdentifier(callee) && plainBuilders.has(callee.text)) {
        push(n, { category: 'key-builder', name: callee.text, form: 'call', receiver: '', receiverKind: 'builder', receiverType: '' });
      }
    } else if (ts.isPropertyAccessExpression(n) && methodSet.has(n.name.text)) {
      // a port method reached by reference (passed as a callback, stored): only where the receiver is typed as the port
      const par = n.parent;
      const isCallee = ts.isCallExpression(par) && par.expression === n;
      const viaBind = ts.isPropertyAccessExpression(par) && par.expression === n && ['bind', 'call', 'apply'].includes(par.name.text);
      const isAssignTarget = ts.isBinaryExpression(par) && par.left === n;
      if (!isCallee && !viaBind && !isAssignTarget) {
        const c = classify(n.expression);
        if (c.kind === 'port') push(n, { category: 'port-method', name: n.name.text, form: 'ref', receiver: shorten(n.expression.getText(sf)), receiverKind: 'port', receiverType: c.type });
      }
    } else if (ts.isObjectBindingPattern(n) && n.parent && ts.isVariableDeclaration(n.parent) && n.parent.initializer) {
      // const { get, put } = journal
      const hits = n.elements.filter((e) => { const pn = e.propertyName ?? e.name; return ts.isIdentifier(pn) && methodSet.has(pn.text); });
      if (hits.length) {
        const c = classify(n.parent.initializer);
        if (c.kind === 'port') for (const e of hits) push(e, { category: 'port-method', name: (e.propertyName ?? e.name).text, form: 'destructure', receiver: shorten(n.parent.initializer.getText(sf)), receiverKind: 'port', receiverType: c.type });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}

entries.sort((a, b) =>
  a.package.localeCompare(b.package) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || a.line - b.line || a.column - b.column ||
  (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.form < b.form ? -1 : a.form > b.form ? 1 : 0));

const sortObj = (m) => Object.fromEntries([...m.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
const doc = {
  note: 'Generated by scripts/scan-old-port.mjs; see packages/durable/test/tripwire/README.md. Paths under packages/auth-ee and the cloud/deploy commands of packages/cli belong to the paid package and are not part of this repository',
  portMethods: sortObj(new Map([...methodSet].map(([k, v]) => [k, [...v].sort()]))),
  keyBuilders: { functions: sortObj(plainBuilders), objectMembers: sortObj(objectBuilders) },
  filesScanned: sources.length,
  entries,
};
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, JSON.stringify(doc, null, 1) + '\n');

// ---- summary ----------------------------------------------------------------------------------------------
const count = (list, key) => { const m = new Map(); for (const e of list) { const k = key(e); m.set(k, (m.get(k) ?? 0) + 1); } return [...m.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)); };
const fmt = (rows, n = rows.length) => rows.slice(0, n).map(([k, v]) => `  ${String(v).padStart(5)}  ${k}`).join('\n');
const ports = entries.filter((e) => e.category === 'port-method');
const builders = entries.filter((e) => e.category === 'key-builder');
console.log(`scanned ${sources.length} files; ${entries.length} entries (${ports.length} port-method, ${builders.length} key-builder) -> ${rel(outFile)}`);
console.log(`port-method receiverKind:\n${fmt(count(ports, (e) => e.receiverKind))}`);
console.log(`entries per package (port-method / key-builder):`);
const pk = new Map();
for (const e of entries) { const r = pk.get(e.package) ?? [0, 0]; r[e.category === 'port-method' ? 0 : 1]++; pk.set(e.package, r); }
for (const [k, [a, b]] of [...pk].sort((x, y) => y[1][0] + y[1][1] - x[1][0] - x[1][1])) console.log(`  ${String(a).padStart(5)} ${String(b).padStart(5)}  ${k}`);
console.log(`per port method (all kinds):\n${fmt(count(ports, (e) => e.name))}`);
console.log(`per port method (kind port):\n${fmt(count(ports.filter((e) => e.receiverKind === 'port'), (e) => e.name))}`);
console.log(`top enclosing functions by kind-port calls:\n${fmt(count(ports.filter((e) => e.receiverKind === 'port'), (e) => `${e.file}#${e.enclosingFunction}`), 15)}`);
console.log(`top enclosing functions by key-builder calls:\n${fmt(count(builders, (e) => `${e.file}#${e.enclosingFunction}`), 10)}`);
console.log(`per key builder:\n${fmt(count(builders, (e) => e.name), 40)}`);
console.log(`done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
