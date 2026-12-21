// K-7b B123 — finds the deepest nesting that completes, per place / shape / cold-or-warm, each try in a fresh `depth-proc.ts` process
// (spawned exactly as the test spawns it). Run from `packages/durable` of the tree to measure: `node --import tsx
// test/k7b23/measure-depth.ts [repeats]`. `DEPTHS` in the k7b23 test is this output on the K-7a base eec73f07 (the smallest maximum
// over the repeats). Prints one JSON line.
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const run = (env: Record<string, string>): string => {
  const r = spawnSync(process.execPath, ['--import', 'tsx', join(HERE, 'depth-proc.ts')], { env: { ...process.env, ...env }, cwd: join(HERE, '..', '..'), encoding: 'utf8' });
  return (r.stdout || '').trim().split('\n').pop() ?? '';
};
const repeats = Number(process.argv[2] ?? 1);
const out: Record<string, number[]> = {};
// mixed (B128.4) is measured cold only: its warm depth is not pinned (JIT noise, ruled out of scope).
for (const place of ['direct', 'critical', 'workKey']) for (const shape of ['object', 'array', 'mixed']) for (const warm of shape === 'mixed' ? ['0'] : ['0', '1']) {
  const key = `${place}/${shape}/${warm === '1' ? 'warm' : 'cold'}`;
  out[key] = [];
  for (let r = 0; r < repeats; r++) {
    let lo = 100, hi = 20000;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (run({ PLACE: place, SHAPE: shape, WARM: warm, DEPTH: String(m) }) === 'OK') lo = m; else hi = m - 1; }
    out[key].push(lo);
  }
}
process.stdout.write(JSON.stringify(out) + '\n');
