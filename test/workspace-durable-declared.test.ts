// A workspace checkout can resolve an undeclared `@gnldev/durable` import (a hoisted or root link) and
// a published install cannot. This guard closes the hole: every workspace package whose non-test sources import `@gnldev/durable`
// (the root entry or any subpath, in any import form) declares it in its own package.json, in
// `dependencies` or `peerDependencies`. `devDependencies` alone does not count: a source file ships.
// ONE NARROW CASE: a package nobody can import (no main, module, exports, types or bin: it publishes a bundle, such as the
// Studio's web app) ships no source file to resolve anything, the code being inside the bundle, so `devDependencies` is enough there.
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { importHitsOf } from './support/import-forms.js';

const packagesDir = join(import.meta.dirname, '..', 'packages');
const DURABLE = '@gnldev/durable';
const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'coverage', 'test', 'tests', '__tests__', '.turbo']);
const CODE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

interface PackageUnderCheck {
  name: string;
  manifest: Record<string, Record<string, string> | string | undefined>;
  /** Non-test source texts, by path (for the failure message). */
  sources: Record<string, string>;
}

function isDurable(spec: string): boolean { return spec === DURABLE || spec.startsWith(`${DURABLE}/`); }

/** A package another package can import or run: it names an entry (`main`, `module`, `exports`, `types`) or a command (`bin`). */
function isImportable(manifest: PackageUnderCheck['manifest']): boolean {
  return ['main', 'module', 'exports', 'types', 'bin'].some((k) => manifest[k] !== undefined);
}

/**
 * Packages that import durable in some source but declare it in neither `dependencies` nor `peerDependencies`; one nobody can
 * import (`isImportable`) may declare it in `devDependencies` instead.
 */
export function undeclaredDurableUsers(pkgs: readonly PackageUnderCheck[]): string[] {
  const out: string[] = [];
  for (const p of pkgs) {
    if (p.name === DURABLE) continue;
    const users = Object.entries(p.sources).filter(([file, src]) => importHitsOf(src, file).some((h) => isDurable(h.from))).map(([file]) => file);
    if (users.length === 0) continue;
    const declared = (['dependencies', 'peerDependencies'] as const).some((k) => typeof p.manifest[k] === 'object' && DURABLE in (p.manifest[k] as Record<string, string>));
    const built = !isImportable(p.manifest) && typeof p.manifest.devDependencies === 'object' && DURABLE in (p.manifest.devDependencies as Record<string, string>);
    if (!declared && !built) out.push(`${p.name} (imports ${DURABLE} in ${users[0]}${users.length > 1 ? ` and ${users.length - 1} more` : ''})`);
  }
  return out;
}

function sourcesOf(dir: string, root = dir): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const f = join(dir, e.name);
    if (e.isDirectory()) { if (!SKIPPED_DIRS.has(e.name)) Object.assign(out, sourcesOf(f, root)); continue; }
    if (CODE.test(e.name) && !/\.(?:test|spec)\.[a-z]+$/.test(e.name) && !e.name.endsWith('.d.ts')) out[f.slice(root.length + 1)] = readFileSync(f, 'utf8');
  }
  return out;
}

function workspacePackages(): PackageUnderCheck[] {
  return readdirSync(packagesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(packagesDir, d.name, 'package.json')))
    .map((d) => {
      const manifest = JSON.parse(readFileSync(join(packagesDir, d.name, 'package.json'), 'utf8')) as PackageUnderCheck['manifest'];
      return { name: String(manifest.name ?? d.name), manifest, sources: sourcesOf(join(packagesDir, d.name)) };
    });
}

describe('a workspace package that imports @gnldev/durable declares it', () => {
  it('every package whose non-test sources import durable (any subpath, any form) lists it in dependencies or peerDependencies', () => {
    const pkgs = workspacePackages();
    expect(pkgs.length, 'no workspace package was found').toBeGreaterThan(10);
    expect(pkgs.filter((p) => Object.keys(p.sources).length > 0).length, 'the scan read no sources').toBeGreaterThan(10);
    expect(undeclaredDurableUsers(pkgs), 'packages that use @gnldev/durable without declaring it (they resolve only through the root link)').toEqual([]);
  });

  it('actually finds the durable users (the doors), so a green result is not an empty scan', () => {
    const users = workspacePackages().filter((p) => p.name !== DURABLE && Object.values(p.sources).some((s) => importHitsOf(s).some((h) => isDurable(h.from)))).map((p) => p.name);
    for (const door of ['@gnldev/queue', '@gnldev/scheduler', '@gnldev/events']) expect(users, `${door} was not recognised as a durable user`).toContain(door);
  });

  // The guard's own eyes, on fake packages: it must go red for each way of getting this wrong.
  describe('the guard goes red on a fake package', () => {
    const fake = (manifest: PackageUnderCheck['manifest'], src: string): PackageUnderCheck => ({ name: '@gnldev/fake', manifest, sources: { 'src/a.ts': src } });
    const IMPORT = `import { orgPrefix } from '@gnldev/durable/contract';\nexport const x = orgPrefix('a');`;

    it('flags a user with no declaration at all', () => {
      expect(undeclaredDurableUsers([fake({ name: '@gnldev/fake' }, IMPORT)])).toHaveLength(1);
    });
    it('flags a user that lists durable in devDependencies only', () => {
      expect(undeclaredDurableUsers([fake({ main: 'dist/index.js', devDependencies: { [DURABLE]: 'workspace:*' } }, IMPORT)])).toHaveLength(1);
    });
    it('flags a package that can be imported and lists durable in devDependencies only, whichever entry it names', () => {
      for (const entry of [{ main: 'dist/index.js' }, { module: 'dist/index.mjs' }, { exports: { '.': './dist/index.js' } }, { types: 'dist/index.d.ts' }, { bin: { fake: 'bin/fake.js' } }]) {
        expect(undeclaredDurableUsers([fake({ ...entry, devDependencies: { [DURABLE]: 'workspace:*' } }, IMPORT)]), JSON.stringify(entry)).toHaveLength(1);
      }
    });
    it('flags a package nobody can import that lists durable nowhere', () => {
      expect(undeclaredDurableUsers([fake({ files: ['dist'] }, IMPORT)])).toHaveLength(1);
      expect(undeclaredDurableUsers([fake({ files: ['dist'], devDependencies: { react: '^18.0.0' } }, IMPORT)])).toHaveLength(1);
    });
    it('flags a user through every import form', () => {
      const forms = [
        `import * as d from '@gnldev/durable';\nexport const x = d;`,
        `import type { Caller } from '@gnldev/durable';\nexport type X = Caller;`,
        `export { orgPrefix } from '@gnldev/durable/contract';`,
        `export * from '@gnldev/durable';`,
        `export const f = () => import('@gnldev/durable/testing');`,
        `declare const require: (m: string) => any;\nexport const x = require('@gnldev/durable');`,
      ];
      for (const src of forms) expect(undeclaredDurableUsers([fake({}, src)]), src).toHaveLength(1);
    });
    it('accepts durable in devDependencies for a package nobody can import (a bundle only)', () => {
      expect(undeclaredDurableUsers([fake({ files: ['dist'], devDependencies: { [DURABLE]: 'workspace:*' } }, IMPORT)])).toEqual([]);
    });
    it('accepts dependencies and peerDependencies, and ignores a package that never imports durable', () => {
      expect(undeclaredDurableUsers([fake({ dependencies: { [DURABLE]: '^0.18.0' } }, IMPORT)])).toEqual([]);
      expect(undeclaredDurableUsers([fake({ peerDependencies: { [DURABLE]: '^0.18.0' } }, IMPORT)])).toEqual([]);
      expect(undeclaredDurableUsers([fake({}, `// mentions @gnldev/durable in a comment\nconst s = "@gnldev/durable";\nexport { s };`)])).toEqual([]);
    });
  });
});
