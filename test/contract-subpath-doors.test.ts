// The door packages and the shared contract at `@gnldev/durable/contract`.
//
// The rule is a shared contract plus a table, not a mandatory central package: a door stays standalone,
// and the places where it keeps a deliberate local shape (the workflow package's `JournalLike`, its
// name-based recognition of `ExecutionRevokedError`) are rows of a table that is CHECKED against the
// contract, so a divergence turns red instead of rotting.
//
// PROPOSED SURFACE (see packages/durable/test/contract-subpath.test.ts for the subpath itself):
//   - queue, scheduler and events (the doors the decision names as binding to the contract) import every
//     contract name from `@gnldev/durable/contract`, not from the root entry; the engine names they run
//     (runDurable, createPollLoop, ...) still come from the root.
//   - no door re-declares a contract name locally.
//   - workflow stays free of `@gnldev/durable` (its JournalLike / identity shapes are table rows).
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { typeDiagnostics } from './support/type-diagnostics.js';
import { importHitsOf, type ImportHit } from './support/import-forms.js';
import { REQUIRED_VALUES, REQUIRED_TYPES, ALLOWED_EXTRA, OPEN } from './support/contract-names.js';

const repoRoot = join(import.meta.dirname, '..');
const pkgDir = (p: string): string => join(repoRoot, 'packages', p);
const COMPILE_TIMEOUT = 60_000;

/** Doors that must take the contract from the subpath. */
const FOLLOWING_DOORS = ['queue', 'scheduler', 'events'] as const;
/** Every door package that stays standalone. */
const ALL_DOORS = ['queue', 'scheduler', 'events', 'workflow', 'mcp', 'a2a', 'agui', 'chat-adapter', 'server'] as const;

/** Names that are the contract and nothing else. `executionGrant` is an open question and is not judged. */
const CONTRACT = new Set<string>([...REQUIRED_VALUES, ...REQUIRED_TYPES, ...ALLOWED_EXTRA]);
const OPEN_NAMES = new Set<string>(OPEN);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const f = join(dir, e.name);
    return e.isDirectory() ? sourceFiles(f) : f.endsWith('.ts') && !f.endsWith('.d.ts') ? [f] : [];
  });
}

interface Import { file: string; from: string; name: string; form: ImportHit['form'] }
/**
 * Every name every source file of a door takes from any module, in every import form (named, namespace,
 * type, re-export, `export *`, dynamic `import()`, `require()`), by TypeScript's own parser. The name `*`
 * means the whole module was taken in a way that cannot be narrowed to members.
 */
function importsOf(door: string): Import[] {
  return sourceFiles(join(pkgDir(door), 'src')).flatMap((file) =>
    importHitsOf(readFileSync(file, 'utf8'), file).map((h) => ({ file: file.slice(repoRoot.length + 1), ...h })));
}

const ROOT = '@gnldev/durable';
/** Contract names (or the whole module, `*`) a source takes from the root entry, in any import form. */
function contractTakenFromRoot(hits: readonly ImportHit[]): string[] {
  return hits.filter((h) => h.from === ROOT && (CONTRACT.has(h.name) || h.name === '*') && !OPEN_NAMES.has(h.name)).map((h) => `${h.name} [${h.form}]`);
}

/** Names a door declares at the top level of any source file (function, class, const, type, interface, enum). */
function declaredNamesOf(door: string): { file: string; name: string }[] {
  const out: { file: string; name: string }[] = [];
  for (const file of sourceFiles(join(pkgDir(door), 'src'))) {
    const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true);
    const rel = file.slice(repoRoot.length + 1);
    sf.forEachChild((n) => {
      if ((ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isEnumDeclaration(n)) && n.name) out.push({ file: rel, name: n.name.text });
      if (ts.isVariableStatement(n)) for (const d of n.declarationList.declarations) if (ts.isIdentifier(d.name)) out.push({ file: rel, name: d.name.text });
    });
  }
  return out;
}

describe('doors take the contract from the subpath', () => {
  for (const door of FOLLOWING_DOORS) {
    it(`${door} imports no contract name from the durable root entry`, () => {
      const imports = importsOf(door);
      expect(imports.some((i) => i.from === ROOT), `${door} no longer imports the engine from the root, so the check is vacuous`).toBe(true);
      const fromRoot = imports.filter((i) => contractTakenFromRoot([i]).length > 0).map((i) => `${i.name} [${i.form}] (${i.file})`);
      expect(fromRoot, `contract names ${door} still takes from the root entry`).toEqual([]);
    });

    it(`${door} imports contract names from @gnldev/durable/contract and takes engine names from the root`, () => {
      const imports = importsOf(door);
      const fromSubpath = imports.filter((i) => i.from === '@gnldev/durable/contract');
      const named = fromSubpath.filter((i) => i.name !== '*' && i.name !== 'default'); // a namespace of the subpath is the contract, whole
      expect(fromSubpath.length, `${door} imports nothing from the subpath`).toBeGreaterThan(0);
      const outsideContract = named.filter((i) => !CONTRACT.has(i.name) && !OPEN_NAMES.has(i.name)).map((i) => `${i.name} (${i.file})`);
      expect(outsideContract, `${door} imports names from the subpath that are not the contract`).toEqual([]);
    });

    it(`${door} does not reach into the package by a deep path`, () => {
      const deep = importsOf(door).filter((i) => /^@gnldev\/durable\/(dist|src)\b/.test(i.from)).map((i) => `${i.from} (${i.file})`);
      expect(deep, 'a deep import dodges the subpath').toEqual([]);
    });
  }

  it('the subpath resolves from each following door, as an installed copy would (real Node ESM resolution)', () => {
    for (const door of FOLLOWING_DOORS) {
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', "const m = await import('@gnldev/durable/contract'); if (typeof m.ownedName !== 'function') process.exit(3);"], { cwd: pkgDir(door), encoding: 'utf8' });
      expect(r.status, `${door} cannot resolve @gnldev/durable/contract: ${r.stderr.split('\n')[0]}`).toBe(0);
    }
  });
});

// The eyes of the door test. Each case is a small source that takes the contract name `orgPrefix` from the
// root entry in ONE import form; the scan must see it. A form the scan cannot see is a hole the next
// careless edit slips through.
describe('the door scan sees a contract name taken from the root in every import form', () => {
  const FORMS: Record<string, string> = {
    'named import': `import { orgPrefix, createPollLoop } from '@gnldev/durable';\nexport const x = orgPrefix('a');`,
    'aliased named import': `import { orgPrefix as op } from '@gnldev/durable';\nexport const x = op('a');`,
    'import type': `import type { Caller } from '@gnldev/durable';\nexport type X = Caller;`,
    'inline type specifier': `import { type Caller } from '@gnldev/durable';\nexport type X = Caller;`,
    'namespace import': `import * as d from '@gnldev/durable';\nexport const x = d.orgPrefix('a');`,
    'namespace import used by index': `import * as d from '@gnldev/durable';\nexport const x = d['orgPrefix']('a');`,
    'namespace type import': `import type * as d from '@gnldev/durable';\nexport type X = d.Caller;`,
    'named re-export': `export { orgPrefix } from '@gnldev/durable';`,
    'aliased re-export': `export { orgPrefix as op } from '@gnldev/durable';`,
    'type re-export': `export type { Caller } from '@gnldev/durable';`,
    'star re-export': `export * from '@gnldev/durable';`,
    'namespace re-export': `export * as d from '@gnldev/durable';`,
    'dynamic import, member read': `export const f = async () => (await import('@gnldev/durable')).orgPrefix('a');`,
    'dynamic import, destructured': `export const f = async () => { const { orgPrefix } = await import('@gnldev/durable'); return orgPrefix('a'); };`,
    'dynamic import, bound then read': `export const f = async () => { const m = await import('@gnldev/durable'); return m.orgPrefix('a'); };`,
    'dynamic import, then callback': `export const f = () => import('@gnldev/durable').then(({ orgPrefix }) => orgPrefix('a'));`,
    'dynamic import, passed along whole': `declare function use(m: unknown): void;\nexport const f = async () => use(await import('@gnldev/durable'));`,
    'require, member read': `declare const require: (m: string) => any;\nexport const x = require('@gnldev/durable').orgPrefix('a');`,
    'require, destructured': `declare const require: (m: string) => any;\nconst { orgPrefix } = require('@gnldev/durable');\nexport const x = orgPrefix('a');`,
    'import-equals require': `import d = require('@gnldev/durable');\nexport const x = d.orgPrefix('a');`,
    'import type in a type position': `export type X = import('@gnldev/durable').Caller;`,
  };

  for (const [form, src] of Object.entries(FORMS)) {
    it(`sees: ${form}`, () => {
      const taken = contractTakenFromRoot(importHitsOf(src));
      expect(taken, `the scan does not see a contract name taken from the root by a ${form}`).not.toEqual([]);
    });
  }

  it('sees the exact contract name where the form names one', () => {
    for (const form of ['named import', 'aliased named import', 'namespace import', 'namespace import used by index', 'named re-export', 'aliased re-export', 'dynamic import, member read', 'dynamic import, destructured', 'dynamic import, bound then read', 'dynamic import, then callback', 'require, member read', 'require, destructured', 'import-equals require']) {
      expect(importHitsOf(FORMS[form]!).filter((h) => h.name === 'orgPrefix').length, `${form}: the member name was not resolved`).toBeGreaterThan(0);
    }
  });

  it('does not accuse an engine name taken from the root in any form', () => {
    const engineOnly = [
      `import { createPollLoop } from '@gnldev/durable';`,
      `import * as d from '@gnldev/durable';\nexport const x = d.createPollLoop;`,
      `export { runDurable } from '@gnldev/durable';`,
      `export const f = async () => (await import('@gnldev/durable')).runDurable;`,
      `export const f = async () => { const { acquireRunLock } = await import('@gnldev/durable'); return acquireRunLock; };`,
      `declare const require: (m: string) => any;\nexport const x = require('@gnldev/durable').withOrg;`,
      `export type X = import('@gnldev/durable').RunDurableArgs;`,
    ];
    for (const src of engineOnly) expect(contractTakenFromRoot(importHitsOf(src)), src).toEqual([]);
  });

  it('does not accuse the same names taken from the subpath or from another module', () => {
    const fine = [
      `import { orgPrefix } from '@gnldev/durable/contract';`,
      `import * as c from '@gnldev/durable/contract';\nexport const x = c.orgPrefix;`,
      `export * from '@gnldev/durable/contract';`,
      `export const f = async () => (await import('@gnldev/durable/contract')).orgPrefix;`,
      `import { orgPrefix } from './local.js';`,
    ];
    for (const src of fine) expect(contractTakenFromRoot(importHitsOf(src)), src).toEqual([]);
  });
});

describe('no door keeps its own divergent copy of a contract name', () => {
  for (const door of ALL_DOORS) {
    it(`${door} declares none of the contract names locally`, () => {
      expect(declaredNamesOf(door).length, `${door} declares nothing: the scan found no sources`).toBeGreaterThan(0);
      const copies = declaredNamesOf(door).filter((d) => CONTRACT.has(d.name) || OPEN_NAMES.has(d.name)).map((d) => `${d.name} (${d.file})`);
      expect(copies, `${door} re-declares contract names instead of importing them`).toEqual([]);
    });
  }
});

// The table: deliberate local shapes in a standalone door, each pinned to the contract shape it mirrors.
describe('the table of deliberate local shapes is checked against the contract', () => {
  it('workflow stays standalone: no @gnldev/durable dependency, no import of it', () => {
    const p = JSON.parse(readFileSync(join(pkgDir('workflow'), 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>;
    for (const k of ['dependencies', 'peerDependencies', 'devDependencies', 'optionalDependencies']) {
      expect(Object.keys(p[k] ?? {}).filter((d) => d === '@gnldev/durable' || d === '@gnldev/contract'), `workflow declares a durable dependency in ${k}`).toEqual([]);
    }
    expect(importsOf('workflow').filter((i) => i.from.startsWith('@gnldev/durable')), 'workflow imports the core package').toEqual([]);
  });

  // The scheduler depends on both packages, so a snippet compiled there can name the two types side by side.
  it('every contract Journal and RunIdentity is accepted where workflow asks for its local JournalLike / WorkflowRunIdentity', () => {
    const BASE = `
import type { Journal, RunIdentity } from '@gnldev/durable/contract';
import type { JournalLike, WorkflowRunIdentity } from '@gnldev/workflow';
declare const j: Journal;
declare const id: RunIdentity;
export const asLike: JournalLike = j;
export const asIdentity: WorkflowRunIdentity = id;
`;
    const d = typeDiagnostics(join(pkgDir('scheduler'), 'test'), { base: BASE }).base!;
    expect(d.map((x) => `${x.code} ${x.message}`), 'workflow\'s local shape no longer accepts the contract shape').toEqual([]);
  }, COMPILE_TIMEOUT);

  it('workflow recognizes a revoked attempt by the exact name the contract error carries', () => {
    // Resolved from a door that depends on durable (its own node_modules + the exports map), in a child
    // process: the repository root has no durable link, and a real dependent resolves it this way.
    const code = "const m = await import('@gnldev/durable/contract'); const e = new m.ExecutionRevokedError('lease-lost', 'u'); process.stdout.write(e.name);";
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: pkgDir('scheduler'), encoding: 'utf8' });
    expect(r.status, `scheduler cannot resolve @gnldev/durable/contract: ${r.stderr.split('\n')[0]}`).toBe(0);
    const errorName = r.stdout;
    const literal = /r\.name === '([A-Za-z]+)'/.exec(readFileSync(join(pkgDir('workflow'), 'src', 'workflow.ts'), 'utf8'))?.[1];
    expect(literal, 'workflow no longer matches the error by name; the table row is stale').toBeDefined();
    expect(errorName, 'the contract error was renamed; workflow would treat a revoked attempt as an ordinary failure').toBe(literal);
  });
});

describe('siblings: the doors still load on their own', () => {
  for (const door of ALL_DOORS) {
    it(`${door} imports from its own package entry`, () => {
      expect(existsSync(join(pkgDir(door), 'dist', 'index.js')), `${door} is not built`).toBe(true);
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const m = await import('@gnldev/${door}'); if (Object.keys(m).length === 0) process.exit(3);`], { cwd: pkgDir(door), encoding: 'utf8' });
      expect(r.status, `@gnldev/${door} does not load: ${r.stderr.split('\n')[0]}`).toBe(0);
    });
  }
});
