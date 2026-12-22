// Starter scaffold. Two modes:
//   • static template  — copies templates/minimal verbatim (create-gnl + `gnl init --template`).
//   • feature compose  — copies templates/minimal as the base, drops in the chosen feature recipes
//                         (src files + package.json deps) and GENERATES a decoupled gnl.config.ts that
//                         wires them together (`gnl init` interactive checkbox / `--features a,b,c`).
//
// THERE USED TO BE A SECOND TEMPLATE. `templates/full` was a whole parallel project — its own
// package.json, README, tsconfig, gitignore and gnl.config.ts — that existed to add ONE tool and ONE
// test on top of the first one. Every fix to the shared five files had to be made twice, and the
// second copy is the one that was forgotten: the mangled `// IdempotencyWindow:` line, the `.env`
// entry an assertion only covered for `minimal`, the v4 finish-reason shape. A template matrix costs
// its own maintenance forever and buys a starting point once.
//
// So `full` is now an ALIAS for the composition that produces the same project — see
// RETIRED_TEMPLATES. The two files that were genuinely its own (the tool-calling mock model and the
// idempotency e2e) moved to `templates/_idempotency`, which is not a template at all: it is the
// idempotency recipe's other half, copied in only when that feature is chosen.
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { RECIPES, FEATURE_IDS, E2E_FEATURE, recipeContents, defaultVariants, configWiring, type Recipe } from './recipes.js';
import { DEFAULT_ANSWERS, STORE_BACKENDS, type InitAnswers } from './init-answers.js';
import { IDENTITY_FILE } from './identity-file.js';
import { hostById, APP_FILE, hostReadme, pm2Config, type HostMode } from './hosts.js';
import { DRAIN_DEADLINE_MS } from '@gnldev/durable';
import { refuseUnknownNames } from '@gnldev/options';
import { SCAFFOLD_OPTS_NAMES } from './option-names.js';

const here = dirname(fileURLToPath(import.meta.url));

export type TemplateName = 'minimal';
export const TEMPLATES: readonly TemplateName[] = ['minimal'] as const;

/**
 * Template names that no longer name a directory, and the feature set each one now means.
 *
 * Kept as an alias rather than removed outright because the name is in READMEs, in tutorials nobody
 * controls, and in the muscle memory of anyone who used it — and the composition genuinely produces
 * the same project, so there is nothing to warn about beyond the new spelling. One line on screen,
 * the project people expected, and a name that stops being special.
 */
export const RETIRED_TEMPLATES: Record<string, readonly string[]> = {
  // The charge tool half of what `full` meant is the BASE now (every project ships it, with the
  // charge-demo agent and the proof test) — so the alias resolves to what is left: the replay e2e.
  full: ['e2e'],
};

/** templates/<name> — reachable via '..' from both dist and src (test) (at the package root). */
export function templatesDir(name: string): string {
  return resolve(here, '..', 'templates', name);
}

function listFiles(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full, base));
    else out.push(full.slice(base.length + 1));
  }
  return out;
}

export interface ScaffoldOptions {
  /** Project name in package.json (default: target dir name). */
  name?: string;
  /** Which starter to copy (default: 'minimal'). Ignored when `features` is given.
   *  A retired name (see RETIRED_TEMPLATES) is accepted and resolves to its feature set. */
  template?: TemplateName | keyof typeof RETIRED_TEMPLATES;
  /** Compose a project from these feature ids (from recipes.ts + 'e2e'). Overrides `template`. */
  features?: string[];
  /**
   * What `gnl init` was told (see init-answers.ts). Present → the GENERATED config path is taken even
   * with no features, because a copied template cannot carry an answer without being rewritten.
   */
  answers?: InitAnswers;
  /** Add an end-to-end durability test (opt-in for 'minimal' / feature compose). */
  e2e?: boolean;
  /**
   * Which HTTP server this project will run on — writes `src/app.ts` + `src/server.ts` and adds the
   * framework's dependency. Omitted means no server entry, which is the old behaviour: fine while
   * `gnl dev` is serving, and nothing to deploy the day you want to.
   */
  host?: string;
  /** 'own' writes src/server.ts; 'mount' writes only src/app.ts and leaves the server to the reader. */
  hostMode?: HostMode;
}

export interface ScaffoldResult {
  dir: string;
  files: string[];
  /** 'minimal' for the static path; 'custom' for feature composition (including a retired alias). */
  template: TemplateName | 'custom';
  /** The composed feature ids (only for the custom path). */
  features?: string[];
  /** Set when a retired template name was asked for — the caller says so in one line. */
  aliasedFrom?: string;
}

/**
 * Writes the two-file server half: `src/app.ts` (no server attached) and `src/server.ts` (the chosen
 * one), plus the framework dependency and a `start` script.
 *
 * Two files rather than one because the choice must not reach everywhere: the edge targets and the
 * managed runtime consume `app.ts` and never see `server.ts`. Keeping them apart is what lets the
 * question be answered honestly.
 */
export function addHost(dir: string, hostId: string, mode: HostMode = 'own'): void {
  const host = hostById(hostId);
  if (!host) throw new Error(`gnl: unknown host: ${hostId}`);
  mkdirSync(join(dir, 'src'), { recursive: true });
  // THE CHAT ROUTE COMES WITH THE SERVER, in both modes, because both recipes mount it — and an
  // import of a file that was never written is a project that does not compile. It used to be a
  // commented-out block inside app.ts instead, identity resolver and all: the one function where a
  // mistake means "runs are born owned by whoever asked", in the one form nothing can check.
  // Projects that answered `serving: dev` (a worker, a cron job, anything not serving HTTP) get it
  // from `gnl add chat` on the day they need it.
  const chatRecipe = RECIPES['chat']!;
  const chatDst = join(dir, chatRecipe.file);
  if (!existsSync(chatDst)) {
    mkdirSync(dirname(chatDst), { recursive: true });
    writeFileSync(chatDst, recipeContents(chatRecipe));
  }
  // `src/app.ts` in BOTH modes — it is the server-neutral surface, and mounting needs exactly it.
  // `src/server.ts` only when this project owns the server: in mount mode the server file is the
  // reader's, and writing one next to theirs is the fork the iron rule forbids. The lines they need
  // are printed and appended to the README instead.
  writeFileSync(join(dir, 'src', 'app.ts'), APP_FILE);
  if (mode === 'own') {
    writeFileSync(join(dir, 'src', 'server.ts'), host.server);
    // How the server is run comes with it: a process manager that kills before the drain ends undoes it.
    writeFileSync(join(dir, 'ecosystem.config.cjs'), pm2Config(DRAIN_DEADLINE_MS));
  }
  patchPkg(dir, (pkg) => {
    // The framework dependency belongs to whoever owns the server. Mounting into an existing app
    // means that app already declares it — and re-declaring it here is how two versions of Express
    // end up resolvable in one tree. The bridge packages a mount genuinely needs (middie, koa-connect)
    // are named in the printed recipe, where the reader can see why.
    // @gnldev/chat-adapter in BOTH modes: src/routes/chat.ts is this project's file either way, so
    // its dependency is this project's too. The HOST framework is the one that differs — mounting
    // means the app that already runs declares it, and a second declaration here is how two versions
    // of Express end up resolvable in one tree.
    pkg.dependencies = { ...pkg.dependencies, ...recipeDeps(chatRecipe) };
    if (mode === 'own') pkg.dependencies = { ...pkg.dependencies, ...(host.deps ?? {}) };
    // `@types/node` for every host: the server entry reads process.env and imports node: builtins,
    // neither of which the base template ever did.
    pkg.devDependencies = { ...pkg.devDependencies, '@types/node': '^22.0.0', ...(mode === 'own' ? host.devDeps ?? {} : {}) };
    if (mode === 'own') pkg.scripts = { ...pkg.scripts, start: 'tsx --env-file-if-exists=.env src/server.ts' };
  });
  const readme = join(dir, 'README.md');
  if (existsSync(readme)) writeFileSync(readme, readFileSync(readme, 'utf8').trimEnd() + '\n' + hostReadme(host, mode));
}

/** Reads, mutates, and writes back a project's package.json. */
function patchPkg(dir: string, fn: (pkg: any) => void): void {
  const p = join(dir, 'package.json');
  const pkg = JSON.parse(readFileSync(p, 'utf8'));
  fn(pkg);
  writeFileSync(p, JSON.stringify(pkg, null, 2) + '\n');
}

/** Adds vitest + a `test` script + an e2e test to a scaffolded project (test source chosen by caller). */
function addE2e(dir: string, testSrcDir: string): void {
  cpSync(join(testSrcDir, 'test'), join(dir, 'test'), { recursive: true, filter: notBuildDebris });
  cpSync(join(templatesDir('_e2e'), 'vitest.config.ts'), join(dir, 'vitest.config.ts')); // self-contained test config
  patchPkg(dir, (pkg) => {
    pkg.scripts = { ...pkg.scripts, test: 'vitest run' };
    pkg.devDependencies = { ...pkg.devDependencies, vitest: '^3.0.0' };
  });
}

/**
 * The version range a scaffolded project pins the framework to: the CLI's OWN version, read at
 * runtime. The templates and recipes used to hardcode '^0.1.0' — the packages move in lockstep
 * (VERSIONING.md), so on the first minor bump every scaffold would have installed 0.1.x while the
 * CLI that created it was 0.2.0: exactly the mixed install lockstep exists to prevent, invisible to
 * check-versions because these manifests live INSIDE the cli package. The comment two functions down
 * records the same bug in its '^0.0.0' incarnation; the mechanism, not another comment, is the fix.
 */
export function frameworkRange(): string {
  const require = createRequire(import.meta.url);
  const { version } = require('../package.json') as { version: string };
  return `^${version}`;
}

/**
 * Every package a recipe brings, each at the range that is true for IT — the one place that decides.
 *
 * The rule the callers used to each get wrong in their own way: lockstep applies to `@gnldev/*` and
 * to nothing else. `gnl add model nvidia` wrote the CLI's version onto `@ai-sdk/openai-compatible`,
 * and `gnl add otel` wrote a file importing a package it never declared. Both are the same missing
 * function, so both callers now ask this one.
 *
 * A non-@gnldev dependency with no `depRange` is a recipe bug, not a runtime condition: the range is
 * a property of the recipe, known when it is written. `recipe-deps.test.ts` fails the build
 * instead of letting a project find out at install time.
 */
export function recipeDeps(r: Pick<Recipe, 'dep' | 'depRange' | 'extraDeps'>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const dep of [r.dep, ...(r.extraDeps ?? [])]) {
    if (!dep) continue;
    if (dep.startsWith('@gnldev/')) out[dep] = frameworkRange();
    else if (r.depRange) out[dep] = r.depRange;
    else throw new Error(`gnl: recipe dependency '${dep}' is missing depRange (non-@gnldev deps must name their own range)`);
  }
  return out;
}

/**
 * Skips anything a template directory accumulates from being USED rather than from being authored.
 *
 * A template directory that the repo's own tests install and run grows a `node_modules/`, and inside
 * it `.vite/vitest/results.json`, a cache of which tests last passed. `cpSync(..., { recursive: true })`
 * copied all of it into every scaffold: a brand new project arrived with a stranger's dependency tree
 * and a test-results cache reporting runs the user never made. (The directory this was measured on was
 * `templates/full`, now retired; the filter guards every copy path, not that one.)
 *
 * The npm `files` list now excludes `templates/**\/node_modules` so the published tarball is clean, but
 * that only fixes the published path. Anyone scaffolding from a source checkout — a contributor, and
 * the repo's own e2e tests — copies straight off disk, which is where the debris actually lives.
 */
function notBuildDebris(src: string): boolean {
  const base = basename(src);
  return base !== 'node_modules' && base !== 'dist' && base !== '.vite' && base !== '.turbo';
}

/** cpSync a template into an EMPTY targetDir + gitignore→.gitignore + fill the project-name placeholder. */
function copyTemplate(dir: string, template: TemplateName, name: string): void {
  const src = templatesDir(template);
  if (!existsSync(src)) throw new Error(`gnl: template not found: ${src}`);
  cpSync(src, dir, { recursive: true, filter: notBuildDebris });

  // npm tarballs drop .gitignore → the template keeps it as 'gitignore', converted to .gitignore on copy.
  const gi = join(dir, 'gitignore');
  if (existsSync(gi)) renameSync(gi, join(dir, '.gitignore'));

  // Project name placeholder (in text files).
  for (const rel of ['package.json', 'README.md']) {
    const p = join(dir, rel);
    if (existsSync(p)) writeFileSync(p, readFileSync(p, 'utf8').replaceAll('__PROJECT_NAME__', name));
  }

  // Every @gnldev range in the template is re-stamped to the CLI's own version — the literal values
  // in the template files are placeholders, not truth (see frameworkRange).
  const pkgPath = join(dir, 'package.json');
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const range = frameworkRange();
    for (const field of ['dependencies', 'devDependencies'] as const) {
      for (const dep of Object.keys(pkg[field] ?? {})) {
        if (dep.startsWith('@gnldev/')) pkg[field][dep] = range;
      }
    }
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  }
}

/** The line a config's `gnl add` fields follow — written by `generateConfig`, found by `wireRecipe`. */
const FIELDS_ANCHOR = '  // Features `gnl add` wires go here, one per line.';

/**
 * Wires one recipe into a config `generateConfig` wrote, as `gnl init --features <id>` would have
 * written it: adding a feature later and picking it at init give the same file. `gnl add` printed
 * the lines instead, and an unwired recipe is a feature that silently does nothing — measured: after
 * `gnl add rag` the config never named `searchDocs`, and neither `gnl dev` nor `gnl doctor` said so.
 *
 * Returns `undefined` when the config no longer has the shape this writes (it was edited by hand);
 * the caller then prints the lines, as before. The config is the reader's file, so this only ever
 * inserts — it never rewrites a line it did not write.
 */
export function wireRecipe(config: string, r: Pick<Recipe, 'wiring'>): string | undefined {
  const w = configWiring(r);
  if (!w || BASE_IMPORTS.includes(w.import.trim())) return config;
  // A config saved with CRLF endings keeps them: the inserted lines take the file's own ending.
  const eol = config.includes('\r\n') ? '\r\n' : '\n';
  const lines = config.split(eol);
  const code = w.code.trim();
  const imp = w.import.trim();
  if (!lines.includes(imp)) {
    let last = -1;
    for (let i = 0; i < lines.length && (lines[i]!.startsWith('import ') || last === -1); i++) if (lines[i]!.startsWith('import ')) last = i;
    if (last === -1) return undefined;
    lines.splice(last + 1, 0, imp);
  }
  if (w.place === 'agentTool') {
    const at = lines.findIndex((l) => l.startsWith('  agents: { '));
    if (at === -1) return undefined;
    const line = lines[at]!;
    const withTools = /assistant: \{ \.\.\.assistant, tools: \{ ([^}]*) \} \}/.exec(line);
    if (withTools) {
      const have = withTools[1]!.split(', ');
      if (!have.includes(code)) lines[at] = line.replace(withTools[0], `assistant: { ...assistant, tools: { ${[...have, code].join(', ')} } }`);
    } else if (line.startsWith('  agents: { assistant, ')) {
      lines[at] = line.replace('  agents: { assistant, ', `  agents: { assistant: { ...assistant, tools: { ${code} } }, `);
    } else return undefined;
  } else {
    if (lines.includes(`  ${code},`)) return lines.join(eol);
    const commented = lines.indexOf(`  // ${code},`);
    if (commented !== -1) lines[commented] = `  ${code},`;
    else {
      const anchorAt = lines.indexOf(FIELDS_ANCHOR);
      if (anchorAt === -1) return undefined;
      let end = anchorAt + 1;
      while (end < lines.length && /^  \S.*,$/.test(lines[end]!) && !lines[end]!.startsWith('  //')) end++;
      lines.splice(end, 0, `  ${code},`);
    }
  }
  return lines.join(eol);
}

/**
 * Recipe files in a project that its config never imports: a feature `gnl add` wrote but could not
 * wire (the config was edited out of shape), or whose lines were later removed. Such a feature does
 * nothing, silently; `gnl doctor` names them. Read from the config's TEXT — the import specifier the
 * recipe's wiring uses — so it holds for a config this CLI did not write.
 */
export function unwiredRecipes(projectDir: string, configText: string): Recipe[] {
  // A commented-out import wires nothing: read the text with its comments removed.
  const code = configText.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  return Object.values(RECIPES).filter((r) => {
    const w = configWiring(r);
    if (!w || !existsSync(join(projectDir, r.file))) return false;
    const spec = /from\s+['"]([^'"]+)['"]/.exec(w.import)?.[1];
    return spec !== undefined && !code.includes(spec);
  });
}

/** The lines every generated gnl.config.ts imports after its storage line — the base's own wiring. */
const BASE_IMPORTS: readonly string[] = [
  "import type { CreateGnlConfig } from '@gnldev/durable';",
  "import { assistant } from './src/agents/assistant.js';",
  "import { chargeDemo } from './src/agents/charge-demo.js';",
  "import { chargeOrder } from './src/tools/charge-order.js';",
];

/** The wirings `generateConfig` writes for these recipes: blank ones and the ones the base already wires left out. */
function recipeWirings(recipes: Recipe[]) {
  return recipes.flatMap((r) => {
    const w = configWiring(r);
    return w && !BASE_IMPORTS.includes(w.import.trim()) ? [w] : [];
  });
}

/**
 * The top-level config fields `generateConfig` writes for these recipes, as written (`memoryFactory`,
 * `workflows: { checkout }`). One answer for the config and for what `gnl init` reports about it: the
 * summary used to describe a config built from the answers alone, and said "no memory" for a project
 * whose config it had just given `memoryFactory`.
 */
export function writtenConfigFields(recipes: Recipe[]): string[] {
  return [...new Set(recipeWirings(recipes).filter((w) => w.place === 'configField').map((w) => w.code.trim()))];
}

/**
 * Builds a decoupled gnl.config.ts from a set of code recipes (imports only from the project runtime),
 * shaped by whatever `gnl init` was told.
 *
 * EVERY ANSWER LANDS HERE AS A LINE, which is the iron rule from init-answers.ts made concrete: three
 * questions, three config lines (plus one NEW file for the end-users case), and no branch anywhere
 * that produces a structurally different project. A future fourth question that cannot be expressed
 * as a line in this function is a question that does not belong in `gnl init`.
 */
export function generateConfig(recipes: Recipe[], answers: InitAnswers = DEFAULT_ANSWERS): string {
  // A recipe without `wiring` — or with a wiring whose code is blank — has nothing to put here (a
  // worker, a poller, a file the app imports). Decided HERE, not trusted to the recipe table: the type
  // still allows `code: ''`, and a blank code became a field line holding only a comma. An import line
  // is kept on its own (it may be imported for its effect); a blank one is dropped.
  //
  // WHAT THE BASE ALREADY WIRES IS NOT WIRED AGAIN, also decided here. Every config this writes imports
  // the charge tool and gives it to the `charge-demo` agent (BASE_IMPORTS below); a recipe whose import
  // line is one of those is already wired, so neither its import nor its tool entry is repeated — the
  // `idempotency-tool` recipe used to be stripped by ONE of the two callers (scaffold), and the other
  // (`gnl init` in an existing project) wrote `import { chargeOrder }` twice: TS2300, and a config
  // `node` could not even parse. A recipe listed twice is wired once, for the same reason.
  const unique = <T,>(xs: T[]): T[] => [...new Set(xs)];
  const ownWirings = recipeWirings(recipes);
  const imports = unique(recipes.map((r) => r.wiring?.import.trim() ?? ''))
    .filter((i) => i !== '' && !BASE_IMPORTS.includes(i));
  const agentTools = unique(ownWirings.filter((w) => w.place === 'agentTool').map((w) => w.code.trim()));
  const configFields = writtenConfigFields(recipes);
  // Two agents from day one: the chat agent, and the proof agent whose tool wiring is the first
  // agent↔tool connection a reader sees — in the config, where every later one will also live.
  const assistantEntry = agentTools.length
    ? `assistant: { ...assistant, tools: { ${agentTools.join(', ')} } }`
    : 'assistant';
  const agentsLine = `  agents: { ${assistantEntry}, 'charge-demo': { ...chargeDemo, tools: { chargeOrder } } },`;
  const fieldLines = configFields.filter((c) => c !== 'memoryFactory').map((c) => `  ${c},`);
  // `subjects` is the CLI's own field (GnlDevConfig), not durable's — it declares nothing to the
  // engine and is read by exactly one thing: the protections matrix, which uses it to print an
  // honest `○ identity` instead of the `?` a config that says nothing earns.
  // The type the dev server itself reads (GnlDevConfig: CreateGnlConfig + port, studio, subjects, auth, surfaces,
  // limits, title, license*). It used to be a hand-copied subset of that interface plus one extension per recipe,
  // and a field it forgot (`limits`) was TS2353 in a config the generator wrote, while `tsx` ran it fine. The
  // declared type is the one owner, so a field added to it is accepted here with no second edit.
  const satisfies = "import('@gnldev/cli').GnlDevConfig";
  const endUsers = answers.identity === 'end-users';
  const store = STORE_BACKENDS[answers.store];
  const urlStore = answers.store !== 'sqlite';
  // The packages picked bring upgrade steps; they are registered where the store is built, the one place
  // every caller of `storage.upgrade()` — the app, `gnl upgrade`, `gnl doctor` — reaches.
  const upgrades = [...new Map(recipes.flatMap((r) => (r.upgrade ? [[r.upgrade.factory, r.upgrade] as const] : []))).values()];
  const storageExpr = urlStore
    ? `new ${store.cls}({ connectionString: process.env.DATABASE_URL! })`
    : `new ${store.cls}('runs.db')`;
  const storageLine = upgrades.length
    ? `registerUpgradeSteps(${storageExpr}, [${upgrades.map((u) => u.factory).join(', ')}])`
    : storageExpr;

  // The composed config gets the same three explanations the static templates carry. Kept here as
  // well as there because `gnl init` OVERWRITES the copied gnl.config.ts (see scaffoldFeatures), so
  // a user who picked features would otherwise be the only one who never read them — and would be
  // the one most likely to have declared an `effectClass` on a tool that nothing reads.
  const wroteMemory = configFields.includes('memoryFactory');

  return [
    `import { ${store.cls} } from '${store.subpath}';`,
    ...BASE_IMPORTS,
    ...(upgrades.length ? ["import { registerUpgradeSteps } from '@gnldev/durable';", ...upgrades.map((u) => u.import)] : []),
    ...imports,
    '',
    '// Generated by `gnl init` — decoupled config: imports only from the project runtime (@gnldev/durable),',
    '// never from the `gnl` CLI. `gnl dev` → REST API + Studio Playground on one port; `gnl studio` → inspector.',
    'export default {',
    ...(urlStore
      ? [
        `  // ${store.label}, because you said the journal lives in one. \`DATABASE_URL\` is read at startup and`,
        '  // is NOT defaulted — a journal that silently falls back to a local file is a journal you',
        `  // discover is empty in production. The \`${store.driver!.name}\` driver comes with this answer: installed for you`,
        '  // in a new project, and named in the `pnpm add` line if this config landed in an existing one.',
        `  storage: ${storageLine},`,
      ]
      : [`  storage: ${storageLine},`]),
    agentsLine,
    '',
    '  // WHAT A REPEATED SIDE EFFECT SHOULD DO. One switch, because the honest answer depends on whether',
    "  // anyone is there to ask — and a tool's own `effectClass` declaration is read ONLY through this:",
    '  // with no profile, a tool that carefully declared itself `transactional` is treated exactly like',
    '  // one that declared nothing.',
    '  //   assistant — a human is on screen, so a repeat can be turned into a question',
    '  //   headless  — nobody is there to ask, so a repeated payment is refused outright (typed → DLQ)',
    '  //   critical  — the above, plus a run lock, and input fingerprinting',
    `  preset: '${answers.preset}',`,
    '',
    ...(endUsers
      ? [
        '  // WHO EACH RUN BELONGS TO. You said your users have accounts, so src/identity.ts holds the',
        '  // resolver and the route wiring — read it once: the one wrong answer (take the subject from',
        '  // the request body) is the hole the engine\'s context seal exists to close.',
        "  subjects: 'end-users',",
      ]
      : [
        '  // NOBODY IN PARTICULAR. You said this is an internal tool, so runs are born without an owner',
        '  // and the ownership gates have nothing to compare against — they refuse nobody. That is a',
        '  // position, not an oversight, and the protections matrix prints it as one (`○ identity`).',
        '  // The day real users arrive: write src/identity.ts (docs/QUICKSTART-PROTECTED.md has the',
        "  // skeleton), wire it into your route, and change this to 'end-users'.",
        "  subjects: 'internal',",
      ]),
    '',
    '  // CONVERSATION MEMORY. `gnl dev` and `src/app.ts` — the file you deploy — run this same config,',
    '  // so a conversation remembers in both or in neither. Off until this line is on: `gnl add memory`',
    '  // writes src/memory.ts and turns it on.',
    wroteMemory ? '  memoryFactory,' : '  // memoryFactory,',
    '',
    FIELDS_ANCHOR,
    ...fieldLines,
    '',
    '  // RETENTION is not scheduled by anything here, deliberately. Runs stay — and a run holds the',
    '  // prompt it was given — until something sweeps them: `gnl sweep --older-than 30d` from cron or',
    '  // your scheduler, or `sweepRuns(toJournal(storage), { olderThanMs: 30 * 864e5 })` in your own job. One',
    '  // person\'s data is erased with `eraseSubject`, not by waiting.',
    ...(endUsers
      ? [
        '  //   const onAccountDeleted = (userId: string) =>',
        '  //     eraseSubject(storage, userId); // every store the storage holds: runs, threads, working memory, documents',
        '  // — that one is not retention, it is erasure, and it is the request you have to answer in',
        '  // days rather than by waiting for a sweep.',
      ]
      : []),
    '',
    '  port: 3000,',
    '  studio: true,',
    `} satisfies ${satisfies};`,
    '',
  ].join('\n');
}

/** Composes templates/minimal + feature recipes + a generated gnl.config.ts, shaped by the answers. */
function scaffoldFeatures(dir: string, name: string, features: string[], forceE2e: boolean, answers: InitAnswers): ScaffoldResult {
  const unknown = features.filter((f) => !FEATURE_IDS.includes(f));
  if (unknown.length) {
    throw new Error(`gnl: unknown feature(s): ${unknown.join(', ')} (valid: ${FEATURE_IDS.join(', ')})`);
  }
  // Preserve recipe order (idempotency-tool first, …) regardless of input order → stable config output.
  const codeFeatures = FEATURE_IDS.filter((f) => f !== E2E_FEATURE && features.includes(f));
  const wantE2e = forceE2e || features.includes(E2E_FEATURE);

  mkdirSync(dir, { recursive: true });
  copyTemplate(dir, 'minimal', name);

  // The charge tool is not a feature any more — it is the base. The default project exists to SHOW
  // the one thing this framework is for, and a starter whose only agent echoes text shows none of
  // it; the proof test the template ships (test/proof.test.ts) imports this file. The recipe stays
  // in RECIPES for `gnl add idempotency-tool` (brownfield), and stays the single source: the base
  // writes the same file the recipe would, so selecting the feature explicitly is a no-op here, not
  // a conflict. generateConfig knows the base wires it (to the charge-demo agent) and does not wire
  // it a second time, whoever calls it — so the whole selection is passed, unfiltered.
  const baseTool = RECIPES['idempotency-tool']!;
  const recipes = codeFeatures.map((f) => RECIPES[f]!);
  const written = [baseTool, ...recipes.filter((r) => r !== baseTool)];

  // Write each recipe's src file + collect its dependency (the base tool first, same mechanism).
  const deps: Record<string, string> = {};

  // The store's driver (`pg`, `mysql2`, `mongodb`) when the journal lives in a database. It is an OPTIONAL peer of @gnldev/durable — correct for
  // the engine, wrong for a project that has already answered the question: the generated config
  // imports its storage class on line one, so `pnpm dev` failed on a driver the reader was never asked
  // to install. A question that has been answered should not leave homework. (The range, from STORE_BACKENDS, is
  // durable's own peer range, pinned to it by recipe-deps.test.ts.)
  const driver = STORE_BACKENDS[answers.store].driver;
  if (driver) deps[driver.name] = driver.range;
  for (const r of written) {
    const target = join(dir, r.file);
    mkdirSync(dirname(target), { recursive: true });
    // A composed scaffold takes the recipe's defaults for its parts: `gnl init --features processors`
    // is not a conversation, and the defaults are the set the guards recipe ships enabled.
    writeFileSync(target, recipeContents(r, defaultVariants(r)));
    // The CLI's own version, not a literal — the literal version of this line has been wrong twice
    // ('^0.0.0', then '^0.1.0' about to be wrong at the first minor bump). See frameworkRange.
    Object.assign(deps, recipeDeps(r));
  }

  // Merge new deps + any process scripts into package.json (deps already present are skipped).
  const scripts = Object.fromEntries(
    written.filter((r) => r.script).map((r) => [r.script!.name, r.script!.cmd]),
  );
  if (Object.keys(deps).length || Object.keys(scripts).length) {
    patchPkg(dir, (pkg) => {
      pkg.dependencies = { ...pkg.dependencies, ...deps };
      pkg.scripts = { ...pkg.scripts, ...scripts };
    });
  }

  // Generate the wired-together gnl.config.ts (overwrites the base minimal one).
  writeFileSync(join(dir, 'gnl.config.ts'), generateConfig(recipes, answers));

  // The identity answer's other half: a NEW file, never an edit to an existing one (the iron rule —
  // see init-answers.ts). `src/app.ts` is left exactly as the host recipe wrote it; the wiring line
  // that connects the two is documented at the bottom of the file being written here.
  if (answers.identity === 'end-users') {
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'identity.ts'), IDENTITY_FILE);
    // The credential half has a place to go. The secret itself is NOT generated here: setting it turns
    // `gnl dev` from open to closed for everyone without a staff token, and src/identity.ts still needs
    // your session lookup before any user can be signed in — so it is a step you take, not a default we
    // pick. `gnl init`'s summary names it; this file is where its value goes.
    const envExample = join(dir, '.env.example');
    if (!existsSync(envExample)) {
      writeFileSync(envExample, [
        '# Copy to .env and fill in. `.env` is gitignored; this file is not.',
        '# At least 32 random bytes, the same value for your app (src/identity.ts) and for GNL:  openssl rand -hex 32',
        'GNL_END_USER_SECRET=',
        '',
      ].join('\n'));
    }
  }

  // The tool-calling mock that used to be swapped in here for the idempotency feature is gone with
  // the feature-ness of the tool itself: the base ships a dedicated `charge-demo` agent whose model
  // (`@gnldev/durable/mock`'s toolCallingModel) calls the tool, next to an `assistant` that stays a
  // plain chat agent — a scripted charge answering "hello" was the old design's one wart.

  // e2e: the crash-replay test (the idempotency proof is in the base as test/proof.test.ts already).
  if (wantE2e) addE2e(dir, templatesDir('_e2e'));

  return { dir, files: listFiles(dir).sort(), template: 'custom', features: codeFeatures.concat(wantE2e ? [E2E_FEATURE] : []) };
}

/**
 * The project's development credential: a random `GNL_ADMIN_TOKEN` in its local `.env` (git-ignored by the
 * template's `.gitignore`). `gnl dev` and the generated `src/app.ts` read it, so a fresh project starts CLOSED
 * and asks for identity — no `allowOpenAccess: true` is written anywhere. Never overwrites a value the
 * project already has. 32 characters of `[A-Za-z0-9_-]`, different for every project, so there is no
 * published value to look up. Returns true when it wrote one.
 */
export function ensureDevToken(dir: string): boolean {
  const file = join(dir, '.env');
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : '';
  if (/^GNL_ADMIN_TOKEN=./m.test(existing)) return false;
  const line = `GNL_ADMIN_TOKEN=${randomBytes(24).toString('base64url')}`;
  const head = '# Local development credential, generated for this project. `.env` is git-ignored: keep it out of commits.\n# `gnl dev` asks for it as `Authorization: Bearer <token>`. Deploy with your own value of GNL_ADMIN_TOKEN.\n';
  writeFileSync(file, existing ? `${existing.replace(/\n*$/, '\n')}${line}\n` : `${head}${line}\n`);
  return true;
}

/**
 * Scaffold a new project.
 * `features` given  → compose templates/minimal + those recipes + a generated gnl.config.ts.
 * a retired name    → the same compose path, with the feature set that name used to mean.
 * otherwise         → copy templates/minimal verbatim, optionally add the e2e test.
 */
export function scaffold(targetDir: string, opts: ScaffoldOptions = {}): ScaffoldResult {
  refuseUnknownNames('scaffold', opts, SCAFFOLD_OPTS_NAMES);
  const dir = resolve(targetDir);
  if (existsSync(dir) && readdirSync(dir).length) throw new Error(`gnl: target directory is not empty: ${dir}`);
  const name = opts.name ?? basename(dir);

  const answers = opts.answers ?? DEFAULT_ANSWERS;
  const compose = (features: readonly string[], aliasedFrom?: string): ScaffoldResult => {
    // A project with a server gets the chat surface as a FEATURE, not only as the file addHost
    // writes: the feature is what puts `surfaces: [chat]` into gnl.config.ts, and that line is what
    // `gnl dev` serves. Without it `pnpm start` answered POST /agents/:name/chat and `pnpm dev`
    // answered 404 for the same project.
    const withChat = opts.host && !features.includes('chat') ? [...features, 'chat'] : [...features];
    const res = scaffoldFeatures(dir, name, withChat, !!opts.e2e, answers);
    ensureDevToken(dir);
    if (opts.host) addHost(dir, opts.host, opts.hostMode);
    return { ...res, files: listFiles(dir).sort(), ...(aliasedFrom ? { aliasedFrom } : {}) };
  };

  if (opts.features && opts.features.length) return compose(opts.features);

  // A retired name resolves BEFORE the answers check below, or `--template full` with answers (which
  // is every interactive run, since init always has answers) would silently drop its feature set.
  const retired = opts.template ? RETIRED_TEMPLATES[opts.template] : undefined;
  if (retired) return compose(retired, opts.template);

  // Validated HERE, above the answers branch, so a typo cannot slip past it into a composed project
  // that quietly ignored the flag. `--template nope` has to fail on every path, not just the one that
  // happens to look the name up in a directory.
  const named = (opts.template ?? 'minimal') as TemplateName;
  if (!TEMPLATES.includes(named)) {
    throw new Error(
      `gnl: unknown template '${named}' (expected: ${TEMPLATES.join(' | ')}${
        Object.keys(RETIRED_TEMPLATES).length ? `, or the retired ${Object.keys(RETIRED_TEMPLATES).join('/')}` : ''
      })`,
    );
  }

  // EVERY PATH COMPOSES NOW — the static verbatim-copy path is gone, deliberately. It existed so a
  // template could ship a hand-written gnl.config.ts, which meant the config and the charge tool
  // lived in two sources (template file vs. generateConfig/RECIPES) held equal by promises. With
  // answers defaulted, composing from zero features produces the same project the copy did, from
  // one source; the template directory keeps only what has no second home (package.json, tsconfig,
  // README, the agents, the proof test).
  return compose([]);
}
