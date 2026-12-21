// Child worker for THE KEY's fresh-open race (test/store/keys-fresh-open.test.ts): several of these run as
// SEPARATE OS PROCESSES against one fresh SQLite file, leave a file barrier together and open the store with
// no key configured. The result goes to out-<id>.json: the key ids it opened with, or the error it got.
//
//   argv: <dbPath> <outDir> <workerId>
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openStore } from '../../src/store/open.js';
import { armFixtureWatchdog } from './watchdog.js';

armFixtureWatchdog();

const [dbPath, outDir, workerId] = process.argv.slice(2) as [string, string, string];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const out = (result: unknown) => writeFileSync(join(outDir, `out-${workerId}.json`), JSON.stringify(result));

writeFileSync(join(outDir, `ready-${workerId}`), '1');
const deadline = Date.now() + 20_000;
while (!existsSync(join(outDir, 'go'))) {
  if (Date.now() > deadline) throw new Error('barrier timeout');
  await sleep(2);
}
try {
  const s = await openStore({ kind: 'sqlite', path: dbPath, hmacKey: null, warn: () => undefined });
  out({ ok: true, currentKeyId: s.keys.currentKeyId, claimKeyId: s.keys.claimKeyId });
  await s.close();
} catch (e) {
  out({ ok: false, name: (e as Error).name, message: (e as Error).message, stack: (e as Error).stack });
}
process.exit(0);
