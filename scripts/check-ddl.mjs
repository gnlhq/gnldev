#!/usr/bin/env node
// The store's five schema files are generated from one table model (packages/durable/src/store/ddl/generate.py).
// This check regenerates them into a temporary directory and fails when any differs from the checked-in file,
// so a hand edit of a schema file, or a model change without its regenerated files, cannot land.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ddl = join(root, 'packages/durable/src/store/ddl');
const files = ['postgres.sql', 'mysql.sql', 'mariadb.sql', 'sqlite.sql', 'mongodb.js'];
const out = mkdtempSync(join(tmpdir(), 'gnl-ddl-'));
try {
  execFileSync('python3', ['-I', join(ddl, 'generate.py'), out], { stdio: ['ignore', 'ignore', 'inherit'] });
  const differ = files.filter((f) => readFileSync(join(ddl, f), 'utf8') !== readFileSync(join(out, f), 'utf8'));
  if (differ.length > 0) {
    console.error(`check-ddl: ${differ.join(', ')} differ from what generate.py writes.`);
    console.error('Regenerate them: cd packages/durable/src/store/ddl && python3 -I generate.py .');
    process.exit(1);
  }
  console.log(`check-ddl: the ${files.length} schema files match generate.py.`);
} finally {
  rmSync(out, { recursive: true, force: true });
}
