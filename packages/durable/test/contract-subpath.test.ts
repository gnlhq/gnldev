// The shared contract has one address: `@gnldev/durable/contract`, a SUBPATH of the core package.
// It is not a separate package (measured: a separate package saved the queue-only installer nothing
// and was rejected), and it is not the whole root entry under another name.
//
// PROPOSED SURFACE (what these tests assume; the decision text names the address, not the members):
//   - package.json `exports["./contract"]` = { types: "./dist/contract.d.ts", default: "./dist/contract.js" }
//     with the SAME condition keys as `exports["."]` (so it ships exactly the formats the root ships).
//   - the subpath exports the names in CONTRACT_NAMES below (the ports, the storage and journal shapes,
//     the caller / identity / owner-naming primitives, the capability and liveness vocabulary and their
//     errors). It exports no engine: nothing that runs an agent, takes a lock, polls, or opens a store.
//   - every name the subpath shares with the root is the SAME binding (no second copy in the package).
//   - `executionGrant` (it uses timers; the contract runs nothing) stays in the engine: it is NOT on the
//     subpath and is still exported from the root; `ENGINE_MINT` must not be exported (it is the key that mints engine
//     identities; doors reach it through `composerMark`).
//
// Resolution follows the repo's convention for published surfaces: through the package's own `exports`
// map to `dist` (the way an installed copy resolves), by real Node ESM resolution in a child process and
// by the TypeScript compiler in NodeNext mode — never through a workspace source path.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
import { typeDiagnostics, mutate } from '../../../test/support/type-diagnostics.js';
import { REQUIRED_VALUES, REQUIRED_TYPES, ENGINE_NAMES, ALLOWED, STORE_CONTRACT_TYPES, ROOT_NAMES_AFTER_0_18_0, ROOT_NAMES_REMOVED_AFTER_0_18_0 } from '../../../test/support/contract-names.js';

const pkgDir = join(import.meta.dirname, '..');
const repoRoot = join(pkgDir, '..', '..');
const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as {
  exports: Record<string, Record<string, string> | string>;
  dependencies?: Record<string, string>;
};
const CONSUMER = join(repoRoot, 'packages', 'queue'); // a package that depends on @gnldev/durable and nothing else of ours resolves it
const SPEC = '@gnldev/durable/contract';
const COMPILE_TIMEOUT = 60_000;

// The name lists live in test/support/contract-names.ts: the door-package test shares them.

// ---- helpers --------------------------------------------------------------------------------------

function contractTypesFile(): string {
  const entry = pkg.exports['./contract'];
  expect(entry, 'package.json `exports` has no "./contract": the subpath does not exist').toBeTruthy();
  const types = (entry as Record<string, string>).types;
  expect(types, '"./contract" declares no `types` condition').toBeTruthy();
  return join(pkgDir, types!);
}

/** Exported names of a .d.ts module, as the compiler sees them, with whether each is a value. */
function declaredExports(file: string): Map<string, 'value' | 'type'> {
  const program = ts.createProgram([file], {
    strict: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
  });
  const checker = program.getTypeChecker();
  const sf = program.getSourceFile(file);
  expect(sf, `${file} is not a module the compiler can read`).toBeTruthy();
  const mod = checker.getSymbolAtLocation(sf!);
  const out = new Map<string, 'value' | 'type'>();
  for (const s of mod ? checker.getExportsOfModule(mod) : []) {
    const target = s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s;
    out.set(s.name, target.flags & ts.SymbolFlags.Value ? 'value' : 'type');
  }
  return out;
}

/** Module specifiers of import/export statements, comments removed. */
function specifiersOf(file: string): string[] {
  const src = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  return [...src.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1]!);
}

/** Every file reachable from `entry` by relative imports, and every external specifier met on the way. */
function walk(entry: string, ext: '.js' | '.d.ts'): { files: Set<string>; external: Set<string> } {
  const files = new Set<string>();
  const external = new Set<string>();
  const visit = (file: string): void => {
    if (files.has(file) || !existsSync(file)) return;
    files.add(file);
    for (const spec of specifiersOf(file)) {
      if (!spec.startsWith('.')) { external.add(spec); continue; }
      visit(resolve(dirname(file), ext === '.js' ? spec : spec.replace(/\.js$/, '.d.ts')));
    }
  };
  visit(entry);
  return { files, external };
}

/**
 * Real Node ESM resolution from a consumer package, with a resolve hook that reports every module the
 * import pulls in. The hook reports on fd 2 synchronously, so a failure to resolve still shows its cause.
 */
const HOOKS = `
import { writeSync } from 'node:fs';
export async function resolve(spec, ctx, next) {
  const r = await next(spec, ctx);
  writeSync(2, 'LOAD ' + r.url + '\\n');
  return r;
}`;
let hookDir = '';
beforeAll(() => {
  hookDir = mkdtempSync(join(tmpdir(), 'gnl-k5-hook-'));
  writeFileSync(join(hookDir, 'hooks.mjs'), HOOKS);
  writeFileSync(join(hookDir, 'register.mjs'), `import { register } from 'node:module'; register(${JSON.stringify('file://' + join(hookDir, 'hooks.mjs'))});`);
});
afterAll(() => { if (hookDir) rmSync(hookDir, { recursive: true, force: true }); });

function importFrom(spec: string): { status: number | null; out: string; err: string; loaded: string[] } {
  const code = `const m = await import(${JSON.stringify(spec)}); console.log(JSON.stringify(Object.keys(m).map((k) => [k, typeof m[k]])));`;
  const r = spawnSync(process.execPath, ['--import', join(hookDir, 'register.mjs'), '--input-type=module', '-e', code], { cwd: CONSUMER, encoding: 'utf8' });
  const loaded = r.stderr.split('\n').filter((l) => l.startsWith('LOAD ')).map((l) => l.slice(5));
  return { status: r.status, out: r.stdout, err: r.stderr.split('\n').filter((l) => !l.startsWith('LOAD ')).join('\n'), loaded };
}

function runtimeExports(spec: string): Map<string, string> {
  const r = importFrom(spec);
  expect(r.status, `importing ${spec} from a consumer failed:\n${r.err.slice(0, 600)}`).toBe(0);
  return new Map(JSON.parse(r.out) as [string, string][]);
}

// ---- 1. it resolves the way a published install resolves it ---------------------------------------

describe('@gnldev/durable/contract resolves like a published install', () => {
  it('is declared in package.json `exports` with the same conditions as the root entry', () => {
    const entry = pkg.exports['./contract'] as Record<string, string> | undefined;
    expect(entry, 'package.json `exports` has no "./contract"').toBeTruthy();
    expect(Object.keys(entry!).sort(), 'the subpath ships different module formats than the root entry').toEqual(Object.keys(pkg.exports['.'] as object).sort());
    expect(entry!.types).toBe('./dist/contract.d.ts');
    expect(entry!.default).toBe('./dist/contract.js');
    for (const target of Object.values(entry!)) expect(existsSync(join(pkgDir, target)), `${target} is declared but was not built`).toBe(true);
  });

  it('imports under real Node ESM resolution from a package that depends on durable', () => {
    const names = runtimeExports(SPEC);
    expect(names.size, 'the subpath resolved but exports nothing at runtime (a types-only module)').toBeGreaterThan(REQUIRED_VALUES.length - 1);
  });

  it('exports every required value at runtime, with the right kind', () => {
    const names = runtimeExports(SPEC);
    const missing = REQUIRED_VALUES.filter((n) => !names.has(n));
    expect(missing, 'required contract values missing from the subpath').toEqual([]);
    for (const n of ['ownedName', 'orgPrefix', 'user', 'requireCapability', 'attemptEndOf']) expect(names.get(n), n).toBe('function');
    for (const n of ['LivenessRequiredError', 'ExecutionRevokedError', 'OwnerIdError', 'CapabilityError']) expect(names.get(n), n).toBe('function'); // a class
  });

  it('publishes every file the subpath needs (what `npm pack` would put in the tarball)', () => {
    const r = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: pkgDir, encoding: 'utf8' });
    expect(r.status, `npm pack --dry-run failed: ${r.stderr.slice(0, 400)}`).toBe(0);
    const packed = new Set((JSON.parse(r.stdout) as { files: { path: string }[] }[])[0]!.files.map((f) => f.path));
    const entry = pkg.exports['./contract'] as Record<string, string> | undefined;
    expect(entry, 'package.json `exports` has no "./contract"').toBeTruthy();
    const needed = [
      ...walk(join(pkgDir, entry!.default!), '.js').files,
      ...walk(join(pkgDir, entry!.types!), '.d.ts').files,
    ].map((f) => f.slice(pkgDir.length + 1));
    expect(needed.length, 'the subpath reaches no files').toBeGreaterThan(0);
    expect(needed.filter((f) => !packed.has(f)), 'files the subpath needs that the tarball would not contain').toEqual([]);
  });

  it('types resolve through the exports map and compile as a consumer would use them', () => {
    const BASE = `
import { orgPrefix, ownedName, user, staff, STAFF, requireCapability, LivenessRequiredError, ExecutionRevokedError } from '@gnldev/durable/contract';
import type { Storage, WorkStore, RunJournal, Journal, Caller, RunIdentity, LogRecord, ReadyEntry, UpgradeStep, ProcessLiveness } from '@gnldev/durable/contract';
type IsAny<T> = 0 extends 1 & T ? true : false;
const noAny: [IsAny<Storage>, IsAny<WorkStore>, IsAny<RunJournal>, IsAny<Journal>, IsAny<Caller>, IsAny<RunIdentity>, IsAny<LogRecord>, IsAny<ReadyEntry>, IsAny<UpgradeStep>, IsAny<ProcessLiveness>] = [false, false, false, false, false, false, false, false, false, false];
const prefix: string = orgPrefix('acme');
const name: string = ownedName('job-1', { orgId: 'acme' });
const c: Caller = user('ayse');
const s: Caller = staff('ops');
export { noAny, prefix, name, c, s, STAFF, requireCapability, LivenessRequiredError, ExecutionRevokedError };
`;
    const d = typeDiagnostics(join(CONSUMER, 'test'), { base: BASE }).base!;
    expect(d.map((x) => `${x.code} ${x.message}`), 'a consumer cannot compile against the subpath').toEqual([]);
  }, COMPILE_TIMEOUT);
});

// ---- 2. exactly the contract, nothing of the engine ------------------------------------------------

describe('what the subpath exports is the contract and nothing else', () => {
  it('exports no name outside the contract set, at runtime or in its declarations', () => {
    const runtime = [...runtimeExports(SPEC).keys()];
    const declared = [...declaredExports(contractTypesFile()).keys()];
    const leakedRuntime = runtime.filter((n) => !ALLOWED.has(n));
    const leakedTypes = declared.filter((n) => !ALLOWED.has(n));
    expect(leakedRuntime, 'runtime exports outside the contract — engine internals reachable from the subpath').toEqual([]);
    expect(leakedTypes, 'declared exports outside the contract — engine types reachable from the subpath').toEqual([]);
  });

  it('exports every required type in its declarations', () => {
    const declared = declaredExports(contractTypesFile());
    expect(REQUIRED_TYPES.filter((n) => !declared.has(n)), 'required contract types missing').toEqual([]);
    expect(REQUIRED_VALUES.filter((n) => declared.get(n) !== 'value'), 'required values that are not values in the declarations').toEqual([]);
  });

  it('exposes none of the named engine entry points, by value or by type', () => {
    const runtime = runtimeExports(SPEC);
    const declared = declaredExports(contractTypesFile());
    const exposed = ENGINE_NAMES.filter((n) => runtime.has(n) || declared.has(n));
    expect(exposed, 'engine names reachable from the subpath').toEqual([]);
  });

  it('refuses an engine import at compile time (TS2305/TS2724), not only at runtime', () => {
    const BASE = `import { orgPrefix } from '@gnldev/durable/contract';\nexport const p = orgPrefix('a');\n`;
    const cases = {
      base: BASE,
      engineValue: mutate(BASE, "import { orgPrefix }", "import { orgPrefix, runDurable }"),
      engineClass: mutate(BASE, "import { orgPrefix }", "import { orgPrefix, InMemoryStorage }"),
      engineType: mutate(BASE, "import { orgPrefix }", "import { orgPrefix, type DurableResult }"),
    };
    const d = typeDiagnostics(join(CONSUMER, 'test'), cases);
    expect(d.base!.map((x) => x.code), 'the baseline does not compile, so the negatives below prove nothing').toEqual([]);
    for (const k of ['engineValue', 'engineClass', 'engineType'] as const) {
      // TS2305 "has no exported member", or TS2724 — the same refusal with a "did you mean" suggestion.
      expect(d[k]!.map((x) => x.code).filter((c) => c === 2305 || c === 2724), `${k}: the engine import was not refused as a missing export`).not.toEqual([]);
    }
  }, COMPILE_TIMEOUT);

  it('keeps executionGrant in the engine: absent from the subpath, still on the root entry', () => {
    expect(runtimeExports(SPEC).has('executionGrant'), 'executionGrant (timers) is reachable from the subpath').toBe(false);
    expect(runtimeExports('@gnldev/durable').get('executionGrant'), 'the root entry lost executionGrant').toBe('function');
  });

  it('keeps the engine-mint key unreachable (doors mint through composerMark only)', () => {
    expect(runtimeExports(SPEC).has('ENGINE_MINT'), 'ENGINE_MINT is exported: anyone could mint an engine identity').toBe(false);
  });

  // ---- the fake fixes ----
  it('is not the root entry under another name (a re-export of everything fails here)', () => {
    const root = runtimeExports('@gnldev/durable');
    const sub = runtimeExports(SPEC);
    expect(root.size, 'the root entry lost its exports').toBeGreaterThan(200);
    expect(sub.size * 4, `the subpath exports ${sub.size} of the root's ${root.size} runtime names`).toBeLessThan(root.size);
  });

  it('is not a types-only alias: the contract values exist at runtime and work', async () => {
    const mod = await import(/* @vite-ignore */ ['@gnldev', 'durable', 'contract'].join('/')) as Record<string, (...a: unknown[]) => unknown>;
    expect(mod.orgPrefix!('acme'), 'orgPrefix does not behave like the contract primitive').toMatch(/^org:acme/);
    expect(() => mod.orgPrefix!(''), 'an empty org id must be refused').toThrow();
    const err = mod.requireCapability;
    expect(typeof err).toBe('function');
  });
});

// ---- 3. importing it does not pull the engine in ---------------------------------------------------

/** Modules whose loading means the engine came along (they run, take locks, poll, or open stores). */
const ENGINE_MODULES = [
  'index.js', 'run.js', 'run-lock.js', 'polling.js', 'process-liveness.js', 'ready-hold.js', 'upgrade.js', 'run-identity.js',
  'org-storage.js', 'thread-owner.js', 'journal.js', 'testing.js', 'in-memory-storage.js', 'durable-model.js', 'durable-tool.js',
  'memory.js', 'registry.js', 'serialize.js', 'sqlite-storage.js', 'postgres-storage.js', 'mysql-storage.js', 'mongo-storage.js', 'libsql-storage.js',
];

describe('importing the subpath does not load the engine', () => {
  it('loads no third-party package at runtime (no ai, zod, superjson, driver)', () => {
    const r = importFrom(SPEC);
    expect(r.status, `import failed:\n${r.err.slice(0, 400)}`).toBe(0);
    const outside = r.loaded.filter((u) => u.includes('/node_modules/') && !u.includes('/node_modules/@gnldev/'));
    expect(outside, 'the subpath pulled in third-party packages').toEqual([]);
  });

  it('loads none of the engine modules of the package', () => {
    const r = importFrom(SPEC);
    expect(r.status, `import failed:\n${r.err.slice(0, 400)}`).toBe(0);
    const durableFiles = r.loaded.filter((u) => /\/durable\/dist\//.test(u)).map((u) => u.split('/dist/')[1]!);
    expect(durableFiles.length, 'the import resolved to no file of the package').toBeGreaterThan(0);
    expect(durableFiles.filter((f) => ENGINE_MODULES.includes(f)), 'engine modules loaded by the subpath').toEqual([]);
  });

  it('loads a small fraction of what the root entry loads', () => {
    const sub = importFrom(SPEC);
    const root = importFrom('@gnldev/durable');
    expect(sub.status, `import failed:\n${sub.err.slice(0, 400)}`).toBe(0);
    expect(root.status).toBe(0);
    expect(sub.loaded.length * 3, `subpath loaded ${sub.loaded.length} modules, root ${root.loaded.length}`).toBeLessThanOrEqual(root.loaded.length);
  });

  it('has declarations that reach no external package (no ai, zod, driver types)', () => {
    const { external } = walk(contractTypesFile(), '.d.ts');
    expect([...external].filter((s) => !s.startsWith('node:')), 'the subpath declarations import external packages').toEqual([]);
  });

  it('has no path to the root barrel or the engine in its declarations', () => {
    const { files } = walk(contractTypesFile(), '.d.ts');
    const names = [...files].map((f) => f.slice(join(pkgDir, 'dist').length + 1).replace(/\.d\.ts$/, '.js'));
    expect(names.filter((f) => ENGINE_MODULES.includes(f)), 'engine declaration files reachable from the subpath').toEqual([]);
  });
});

// ---- 4. one copy: the root and the subpath agree ----------------------------------------------------

describe('the root entry and the subpath are one contract, not two copies', () => {
  it('every runtime name they share is the same binding', async () => {
    const sub = await import(/* @vite-ignore */ ['@gnldev', 'durable', 'contract'].join('/')) as Record<string, unknown>;
    const root = await import(/* @vite-ignore */ '@gnldev/durable') as Record<string, unknown>;
    const shared = Object.keys(sub).filter((k) => k in root);
    expect(shared.length, 'nothing is shared: the root re-implements instead of re-exporting').toBeGreaterThan(REQUIRED_VALUES.length - 8);
    expect(shared.filter((k) => sub[k] !== root[k]), 'names whose subpath binding differs from the root binding (a divergent copy)').toEqual([]);
  });

  it('is a subset of the 0.18.0 root entry plus the listed later root names: every name it exports, value or type, is a root name with the same binding', async () => {
    const rootNames = { ...JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'root-exports-0.18.0.json'), 'utf8')) as Record<string, string>, ...ROOT_NAMES_AFTER_0_18_0 };
    const runtime = runtimeExports(SPEC);
    const declared = declaredExports(contractTypesFile());
    // The one exception is the store's contract (STORE_CONTRACT_TYPES): types published on the subpath alone, never on the root.
    const storeOnly = new Set<string>(STORE_CONTRACT_TYPES);
    const notOnRoot = [...new Set([...runtime.keys(), ...declared.keys()])].filter((n) => !(n in rootNames) && !storeOnly.has(n));
    expect(notOnRoot, 'names on the subpath (runtime or declarations) that neither the 0.18.0 root entry nor ROOT_NAMES_AFTER_0_18_0 nor the store\'s contract has').toEqual([]);
    expect([...storeOnly].filter((n) => !declared.has(n) || runtime.has(n)), 'the store\'s contract names are declared on the subpath, as types only').toEqual([]);
    const rootDeclared = declaredExports(join(pkgDir, 'dist', 'index.d.ts'));
    expect([...storeOnly].filter((n) => rootDeclared.has(n) || n in rootNames), 'the store\'s contract names are published on the subpath alone, not on the root').toEqual([]);
    // A value on the subpath is a value on the root, and a type on the subpath is not a value there.
    const kindClash = [...declared].filter(([n, k]) => n in rootNames && (k === 'value') !== (rootNames[n] !== 'type')).map(([n, k]) => `${n}: ${k} here, ${rootNames[n]} on the root`);
    expect(kindClash, 'names whose kind (value or type) differs between the subpath and the root').toEqual([]);
    const sub = await import(/* @vite-ignore */ ['@gnldev', 'durable', 'contract'].join('/')) as Record<string, unknown>;
    const root = await import(/* @vite-ignore */ '@gnldev/durable') as Record<string, unknown>;
    expect(Object.keys(sub).filter((k) => !(k in root) || sub[k] !== root[k]), 'values that are not the identical binding of the root export').toEqual([]);
  });

  it('every name the test lists allow for the subpath is itself a root name (an allow-list cannot add one)', () => {
    const rootNames = { ...JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'root-exports-0.18.0.json'), 'utf8')) as Record<string, string>, ...ROOT_NAMES_AFTER_0_18_0 };
    expect([...ALLOWED].filter((n) => !(n in rootNames) && !(STORE_CONTRACT_TYPES as readonly string[]).includes(n)), 'allowed names that neither the 0.18.0 root entry nor ROOT_NAMES_AFTER_0_18_0 has').toEqual([]);
  });

  it('the shared types are identical, not look-alikes', () => {
    const BASE = `
import type { Storage as RS, WorkStore as RW, RunJournal as RR, Journal as RJ, Caller as RC, ReadyEntry as RE, UpgradeStep as RU, LogRecord as RL } from '@gnldev/durable';
import type { Storage as CS, WorkStore as CW, RunJournal as CR, Journal as CJ, Caller as CC, ReadyEntry as CE, UpgradeStep as CU, LogRecord as CL } from '@gnldev/durable/contract';
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const a: Same<RS, CS> = true; const b: Same<RW, CW> = true; const c: Same<RR, CR> = true; const d: Same<RJ, CJ> = true;
const e: Same<RC, CC> = true; const f: Same<RE, CE> = true; const g: Same<RU, CU> = true; const h: Same<RL, CL> = true;
export { a, b, c, d, e, f, g, h };
`;
    const d = typeDiagnostics(join(CONSUMER, 'test'), { base: BASE, drift: mutate(BASE, 'const a: Same<RS, CS> = true;', 'const a: Same<RS, CS & { extra: 1 }> = true;') });
    expect(d.base!.map((x) => `${x.code} ${x.message}`), 'the root types and the subpath types are not the same types').toEqual([]);
    expect(d.drift!.map((x) => x.code), 'the Same<> probe cannot detect drift, so the baseline proves nothing').toContain(2322);
  }, COMPILE_TIMEOUT);
});

// ---- 5. siblings that must stay as they are -----------------------------------------------------------

describe('siblings: the root entry and the standalone packages are unchanged', () => {
  type Snapshot = Record<string, string>;
  // The 0.18.0 root names, and the later root names the subpath may export (they must be on the root as listed).
  const snapshot = { ...JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'root-exports-0.18.0.json'), 'utf8')) as Snapshot, ...ROOT_NAMES_AFTER_0_18_0 };

  it('the root entry still exports every name it exported before, with the same kind', () => {
    const declared = declaredExports(join(pkgDir, 'dist', 'index.d.ts'));
    const runtime = runtimeExports('@gnldev/durable');
    const now = (n: string): string => (declared.get(n) === 'value' ? (runtime.get(n) ?? 'value-missing-at-runtime') : declared.has(n) ? 'type' : 'absent');
    const removed = new Set(ROOT_NAMES_REMOVED_AFTER_0_18_0);
    const changed = Object.entries(snapshot).filter(([n, kind]) => !removed.has(n) && now(n) !== kind).map(([n, kind]) => `${n}: ${kind} -> ${now(n)}`);
    expect(Object.keys(snapshot).length, 'the snapshot is empty').toBeGreaterThan(400);
    expect(changed, 'root exports that disappeared or changed kind').toEqual([]);
    // A name removed on purpose: a 0.18.0 name, gone from the root, and named in the CHANGELOG.
    const changelog = readFileSync(join(repoRoot, 'CHANGELOG.md'), 'utf8');
    for (const n of removed) {
      expect(n in snapshot, `${n} is listed as removed but was not a 0.18.0 root name`).toBe(true);
      expect(now(n), `${n} is listed as removed but the root still exports it`).toBe('absent');
      expect(changelog.includes(`\`${n}\``), `${n} was removed from the root without a CHANGELOG entry naming it`).toBe(true);
    }
  });

  it('no package called @gnldev/contract exists and no package depends on one', () => {
    const dirs = readdirSync(join(repoRoot, 'packages'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    expect(dirs, 'a separate contract package was rejected by measurement').not.toContain('contract');
    const dependents = dirs.filter((d) => {
      const f = join(repoRoot, 'packages', d, 'package.json');
      if (!existsSync(f)) return false;
      const p = JSON.parse(readFileSync(f, 'utf8')) as Record<string, Record<string, string> | undefined>;
      return ['dependencies', 'peerDependencies', 'devDependencies', 'optionalDependencies'].some((k) => p[k] && '@gnldev/contract' in p[k]!);
    });
    expect(dependents, 'packages that depend on @gnldev/contract').toEqual([]);
  });

  it('the other subpaths are still declared', () => {
    for (const k of ['.', './sqlite', './postgres', './mysql', './mongo', './libsql', './mock', './testing', './package.json']) {
      expect(pkg.exports[k], `exports["${k}"] disappeared`).toBeTruthy();
    }
  });
});
