// K-7a round R3, R-C2 (k7a-kararlar.md "Round R3"): the upgrade deletes nothing, so a 0.18.0 process opened on a store this version
// upgraded still refuses every id it refused before. The 0.18.0 side is a child process (generate/run-0.18.0-r3.mjs) running the
// published 0.18.0 from GNL_018_ROOT (node generate/load-0.18.0.mjs <dir>); skipped without it. The store is the committed `r3-world`;
// the ids and 0.18's answers before the upgrade are in notes-r3-<backend>.json.
// MEASURED on tip 73398499: 14-16 ids that 0.18 refused before the upgrade run again (+1) in a 0.18 process after it.
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { kinds, notesOf, restore, open, upgrade, closeAll, type Kind, type Answer } from '../from-0.18.0/support-r3.js';

const ROOT_018 = process.env.GNL_018_ROOT;
const CHILD = fileURLToPath(new URL('../../generate/run-0.18.0-r3.mjs', import.meta.url));

describe.skipIf(!ROOT_018).each(kinds(true))('K-7a R-C2: a 0.18.0 process on the upgraded store refuses what it refused before — %s', (kind: Kind) => {
  it('every id 0.18 refused before the upgrade is refused by 0.18 after it, and runs nothing', async () => {
    const v018: Record<string, Answer> = notesOf(kind).world.answers;
    const refused = Object.entries(v018).filter(([, a]) => a.outcome === 'RunSweptError').map(([t]) => t);
    const store = await restore(kind, 'r3-world');
    await upgrade(await open(store));
    await closeAll();
    const r = spawnSync(process.execPath, ['--no-warnings', CHILD], { encoding: 'utf8', env: { ...process.env, GNL_018_ROOT: ROOT_018, ACTION: 'probe', SET: 'world', IDS: JSON.stringify(refused), ...store.env } });
    const line = r.stdout.split('\n').find((l) => l.startsWith('RESULT '));
    expect(line, `the 0.18.0 process: ${r.stdout.slice(-500)}${r.stderr.slice(-1500)}`).toBeDefined();
    const after: Record<string, Answer> = JSON.parse(line!.slice(7));
    const wrong = refused.filter((t) => after[t]?.outcome !== 'RunSweptError' || after[t]?.effects !== 0).map((t) => `${t}=${after[t]?.outcome}+${after[t]?.effects}`);
    expect(wrong, 'ids 0.18 refused before the upgrade and not after it').toEqual([]);
  }, 300_000);
});
