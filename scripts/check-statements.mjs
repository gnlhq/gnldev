#!/usr/bin/env node
// A store statement nobody waits for: `tx.query(…)` written without `await` (or `later`) is sent, and its failure or its
// answer is seen by no one. TypeScript accepts it. This finds every statement of the store's code that is a promise and is
// dropped on the spot. It does not follow a promise put in a variable.
// It also refuses a VARIABLE given to `later(tx, sent, …)`: on MySQL a statement handed over leaves only with a later one, so
// a promise that is awaited somewhere else as well would never be answered. The statement is made in the call itself.
// packages/auth-ee is a paid package: where it is not part of this repository, its folder is skipped.
// Awaited, returned, `void`ed or given a handler (`.catch(…)`, `.then(a, b)`) is a decision and passes.
import { dirname, join, relative } from 'node:path';
import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dirs = ['packages/durable/src/store', 'packages/auth-ee/src/store'].map((d) => join(root, d)).filter((d) => existsSync(d));
const files = dirs.flatMap((d) => readdirSync(d, { recursive: true }).map(String).filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts')).map((f) => join(d, f)));
if (files.length === 0) { console.error('check-statements: no store source found.'); process.exit(1); }

const base = ts.readConfigFile(join(root, 'tsconfig.base.json'), ts.sys.readFile).config ?? {};
const { options } = ts.convertCompilerOptionsFromJson(base.compilerOptions ?? {}, root);
const program = ts.createProgram(files, { ...options, noEmit: true, skipLibCheck: true });
const types = program.getTypeChecker();

const isPromise = (node) => {
  const t = types.getTypeAtLocation(node);
  return (t.isUnion() ? t.types : [t]).some((x) => x.getProperty('then') !== undefined);
};
const handled = (e) => ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)
  && ((e.expression.name.text === 'catch' && e.arguments.length > 0) || (e.expression.name.text === 'then' && e.arguments.length > 1));

const found = [];
const kept = [];
const at = (source, file, node) => `${relative(root, file)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}  ${node.getText().split('\n')[0].slice(0, 120)}`;
for (const file of files) {
  const source = program.getSourceFile(file);
  const visit = (node) => {
    if (ts.isExpressionStatement(node)) {
      let e = node.expression;
      while (ts.isParenthesizedExpression(e)) e = e.expression;
      if (ts.isCallExpression(e) && !handled(e) && isPromise(e)) {
        found.push(at(source, file, e));
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'later' && node.arguments[1] && !ts.isCallExpression(node.arguments[1])) kept.push(at(source, file, node));
    ts.forEachChild(node, visit);
  };
  visit(source);
}
if (found.length > 0) {
  console.error(`check-statements: ${found.length} dropped promise(s) in the store's code:\n  ${found.join('\n  ')}`);
  console.error('Write `await`, send it with `later(tx, …, { rows: n })`, or say it is meant with `void`.');
  process.exit(1);
}
if (kept.length > 0) {
  console.error(`check-statements: ${kept.length} statement(s) given to \`later\` from a variable:\n  ${kept.join('\n  ')}`);
  console.error('Make the statement in the call: `later(tx, tx.query(…), { rows: n })`.');
  process.exit(1);
}
console.log(`check-statements: no dropped promise in ${files.length} store files.`);
