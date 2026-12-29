// K-7b B123 (finding 2 of `k7b-dogrulama-12.md`; B113): the deepest nesting the base digests must still complete — objects and arrays,
// cold (the first call of a fresh process) and warm (after the JIT has optimised the walk), at the direct call (`argsHash`, with and
// without K-7b's out-parameter) and at a fresh `critical` / `workKey` workflow start. Every try runs in a FRESH process
// (`k7b23/depth-proc.ts`), spawned the same way `k7b23/measure-depth.ts` spawned it to measure the base.
// DEPTHS: MEASURED on the K-7a base eec73f07 in a separate worktree (`node --import tsx test/k7b23/measure-depth.ts`, 4 repeats, Node
// 22.23.4, the smallest maximum kept). Cold ceilings were the same in every repeat; warm ones moved once (workKey/object 4169 vs 4177),
// because the JIT's tiering is not deterministic — so a WARM cell passes if one of three fresh processes completes, a COLD cell gets one.
// WARM CELLS (direct, critical and workKey: object and array) are pinned at 4169, the number workKey/object already had. The direct
// warm cells were 4177 and failed on CI (RangeError, 3 of 3 tries): 4177 was exactly the edge, and the edge moves by one level with the
// JIT tier, as it did for the door cells. After the doors' warm-up of 1,000 starts (400 to 1,000 starts settle the JIT's tier; at 200 starts both trees completed 4177) this branch completes
// 4176 levels where the base (main c550dedc) completes 4177: the ceiling differs by ONE level, a constant, not a per-level growth
// (the growth this test guards showed as about 3,806). Measured on this branch with 1,000 starts, 3 fresh processes per cell: every
// warm door cell completes 4169 (12 of 12) and none completes 4180 (0 of 12, RangeError), so a frame that grew per level still fails.
// Every cold cell stays at the base's numbers.
// B128.4 (finding 3 of `k7b-dogrulama-13.md`) adds MIXED nesting, cold only; green on the tip 735ce2cf (measured: the same ceilings).
// EXPECTED RED on 0816b810 (measured, 2 repeats): every object cell (cold 1128 / 1132 against 1138 / 1142; warm 3805–3806 against
// 4169–4177) and the cold array cells (1192 / 1196 against 1204 / 1208): the per-level frame grew. The warm array cells reach the base
// there (4177; one door try fell to 3830) and are green — guards, caught by the frame mutation reported in `k7b-testler-b120.md`.
import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
/** The base's maximum depth (eec73f07), per place / shape / cold-or-warm; every warm cell is pinned at 4169 (see the header). */
const DEPTHS: Record<string, number> = {
  'direct/object/cold': 1138, 'direct/object/warm': 4169, 'direct/array/cold': 1204, 'direct/array/warm': 4169,
  'critical/object/cold': 1142, 'critical/object/warm': 4169, 'critical/array/cold': 1208, 'critical/array/warm': 4169,
  'workKey/object/cold': 1142, 'workKey/object/warm': 4169, 'workKey/array/cold': 1208, 'workKey/array/warm': 4169,
  // B128.4: MIXED nesting (`{ a: … }` and `[…]` alternating), COLD only — warm mixed depth is not pinned (JIT noise, ruled out of
  // scope). Measured on eec73f07 in a separate worktree (this `depth-proc.ts`, fresh process per try, 3 repeats, all equal).
  'direct/mixed/cold': 1170, 'critical/mixed/cold': 1174, 'workKey/mixed/cold': 1174,
};

const once = (env: Record<string, string>): Promise<string> => new Promise((resolve, reject) => {
  const c = spawn(process.execPath, ['--import', 'tsx', join(HERE, 'k7b23', 'depth-proc.ts')], { env: { ...process.env, ...env }, cwd: join(HERE, '..') });
  let out = '';
  c.stdout.on('data', (d) => { out += String(d); });
  c.stderr.on('data', (d) => { out += String(d); });
  c.on('error', reject);
  c.on('exit', () => resolve(out.trim().split('\n').pop() ?? ''));
});

describe.concurrent('K-7b B123: the base\'s deepest nesting still completes (fresh processes)', () => {
  for (const [key, depth] of Object.entries(DEPTHS)) {
    const [place, shape, temp] = key.split('/') as [string, string, string];
    it(`${place}, ${shape}, ${temp}: ${depth} levels complete, as on the base`, async () => {
      const tries = temp === 'warm' ? 3 : 1;
      const seen: string[] = [];
      for (let i = 0; i < tries; i++) {
        const r = await once({ PLACE: place, SHAPE: shape, WARM: temp === 'warm' ? '1' : '0', DEPTH: String(depth) });
        seen.push(r);
        if (r === 'OK') break;
      }
      expect(seen[seen.length - 1], `${key}: ${depth} levels (the base's maximum) — tries: ${seen.join(' | ')}`).toBe('OK');
    }, 180_000);
  }
});
