// `gnl add job` and `gnl add schedule` write a process of their own (`pnpm worker`, `pnpm schedules`). Like the
// server entry, it must read `.env` (the database URL and the keys live there) and drain on SIGTERM, or a deploy
// kills it with a job in hand.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scaffold } from '../src/scaffold.js';
import { RECIPES } from '../src/recipes.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function scaffolded(feature: 'job' | 'schedule') {
  const dir = mkdtempSync(join(tmpdir(), 'gnl-proc-'));
  dirs.push(dir);
  const app = join(dir, 'app');
  scaffold(app, { features: [feature] });
  const recipe = RECIPES[feature]!;
  return {
    source: readFileSync(join(app, recipe.file), 'utf8'),
    scripts: (JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts,
    script: recipe.script!.name,
  };
}

describe.each(['job', 'schedule'] as const)('the %s process', (feature) => {
  it('its package.json script loads .env', () => {
    const { scripts, script } = scaffolded(feature);
    expect(scripts[script]).toMatch(/^tsx --env-file-if-exists=\.env /);
  });

  it('the file it writes imports drainOnSignal and calls it', () => {
    const { source } = scaffolded(feature);
    expect(source).toMatch(/import \{[^}]*\bdrainOnSignal\b[^}]*\} from '@gnldev\/durable';/);
    expect(source).toMatch(/^drainOnSignal\(/m);
  });
});
