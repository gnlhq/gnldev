// K-7b B123 child process: does an input nested DEPTH levels deep complete, in a FRESH process?
// env: PLACE (direct | critical | workKey), SHAPE (object | array | mixed), WARM (0 | 1), DEPTH.
// mixed (B128.4): the levels alternate, `{ a: … }` on even levels and `[…]` on odd ones, as in finding 3 of `k7b-dogrulama-13.md`.
// direct: `argsHash(v)` (the digest every door, tool key and cache goes through); with K-7b's out-parameter too (`argsHash(v, {})`),
// so both forms must complete. critical / workKey: a fresh workflow start with `v` as its input (in-memory store; the digest does
// not depend on the store). WARM=1 first runs the same call 12000 times (direct) or 1,000 starts (doors: 400 to 1,000 settle the tier, 200 did not always) on a 50-level input, so the
// JIT has optimised the walk — the warm ceiling differs from the cold one. 3000 direct calls were not enough: the object walk was
// still between two tiers, and 4177 levels completed or not by how busy the machine was (3 of 10 on one CPU). From 6000 on it always
// completes, and the ceiling is the same (4180 does not complete), so the pinned depth is as strict as before. Prints `OK` or `ERR <name>: <message>`, exits 0.
import { workflow, step } from '@gnldev/workflow';
import { argsHash } from '../../src/hash.js';
import { InMemoryStorage, toJournal } from '../../src/index.js';
import { createGnl } from '../../src/registry.js';

const { PLACE, SHAPE, WARM, DEPTH } = process.env as Record<string, string>;
const nest = (n: number): unknown => { let v: unknown = 1; for (let i = 0; i < n; i++) v = SHAPE === 'array' ? [v] : SHAPE === 'mixed' ? (i % 2 ? [v] : { a: v }) : { a: v }; return v; };
const say = (s: string) => process.stdout.write(`${s}\n`);
let call: (v: unknown) => Promise<unknown>;
if (PLACE === 'direct') {
  // argsHash(v, form) exists only from K-7b on; on the base the second argument is ignored, so the same call measures both trees.
  call = async (v) => { argsHash(v); (argsHash as (v: unknown, f?: object) => string)(v, {}); };
} else {
  const gnl = createGnl({ journal: toJournal(new InMemoryStorage().runs), ...(PLACE === 'critical' ? { preset: 'critical' } : {}), workflows: { wf: workflow<any>().then(step('s', async () => 'done')) } as never } as never);
  let n = 0;
  call = (v) => gnl.runWorkflow('wf', v as never, (PLACE === 'workKey' ? { workKey: `d-${n++}`, workScope: 'org', context: { __gnl_orgId: 'o' } } : { runId: `d-${n++}` }) as never);
}
try {
  if (WARM === '1') { const small = nest(50); for (let i = 0; i < (PLACE === 'direct' ? 12_000 : 1_000); i++) await call(small); }
  await call(nest(Number(DEPTH)));
  say('OK');
} catch (e) { say(`ERR ${(e as Error)?.name}: ${(e as Error)?.message?.slice(0, 120)}`); }
process.exit(0);
