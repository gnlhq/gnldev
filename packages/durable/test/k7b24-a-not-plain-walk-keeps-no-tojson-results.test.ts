// K-7b B128.2 (finding 2 of `k7b-dogrulama-13.md`; B113): once the walk knows an input is not plain, it keeps none of the objects a
// `toJSON` returned. The input: 2000 elements, each one's `toJSON` returning a FRESH 2000-key object whose own `toJSON` returns 1
// (`toJSONChain 2000`, `S/mem/mem.mjs`). The base digests it with the heap capped at 256 MB; so must the tip — through `argsHash`
// without and with K-7b's out-parameter, and through a `critical` start (in-memory store) — with the base's digest. Each call runs
// in a FRESH process (`k7b24/memory-proc.ts`): the direct cells with `--max-old-space-size=256`, the `critical` cell with 768 (B128.6).
// B128.6: a not-plain input at a `critical` start also gets B102's accepted JSON-form fingerprint (`contentFingerprint`, a sorted
// `JSON.stringify`, 83 MB of JSON here) — alone it needs more than 512 MB (measured: OOM at 512, completes at 544), so the cell gets
// 768 and pins only that the start completes with the base's frozen digest. It does NOT tell the retention apart: 735ce2cf completes
// there too (measured, from 536 MB up); the `form` cell is the one that pins B128.2.
// BASE: MEASURED on the K-7a base eec73f07 in a separate worktree (the same child, `node --max-old-space-size=256 --import tsx
// test/k7b24/memory-proc.ts`, 3 repeats per call): `bare` and `form` `OK 8b0fb854f7cdb38d` at 256 MB, `critical` `OK completed
// 969e239280cda1d0` (the digest of `{ items: x }` the start froze in `_input`) at 256 and at 512 MB, 3/3 each.
// EXPECTED RED on the tip 735ce2cf (measured, 2 repeats): `form` (and `critical` at 256 MB, before B128.6) die with `FATAL ERROR: Reached heap limit Allocation
// failed - JavaScript heap out of memory` (exit 134): `state.seen` holds every fresh `toJSON` result until `argsHash` returns.
// `bare` is green there (no out-parameter, nothing recorded) — a guard; so is `critical` at 768 MB (B128.6).
import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
/** The base's digest of `toJSONChain 2000` (eec73f07, measured). */
const BASE_DIGEST = '8b0fb854f7cdb38d';
/** The digest a `critical` start of `{ items: toJSONChain 2000 }` freezes on the base (eec73f07, measured). */
const BASE_DOOR_DIGEST = '969e239280cda1d0';
const BASE: Record<string, string> = { bare: `OK ${BASE_DIGEST}`, form: `OK ${BASE_DIGEST}`, critical: `OK completed ${BASE_DOOR_DIGEST}` };
/** Heap cap per call; `critical` is larger only for B102's accepted JSON-form fingerprint (B128.6, see the header). */
const HEAP_MB: Record<string, number> = { bare: 256, form: 256, critical: 768 };

const once = (heapMb: number, env: Record<string, string>): Promise<{ last: string; code: string; tail: string }> => new Promise((resolve, reject) => {
  const c = spawn(process.execPath, [`--max-old-space-size=${heapMb}`, '--import', 'tsx', join(HERE, 'k7b24', 'memory-proc.ts')], { env: { ...process.env, ...env }, cwd: join(HERE, '..') });
  let out = '';
  c.stdout.on('data', (d) => { out += String(d); });
  c.stderr.on('data', (d) => { out += String(d); });
  c.on('error', reject);
  c.on('exit', (code, signal) => {
    const lines = out.trim().split('\n');
    resolve({ last: lines.filter((l) => /^(OK|ERR) /.test(l)).pop() ?? '', code: String(code ?? signal), tail: lines.filter((l) => /FATAL|heap/i.test(l)).slice(0, 2).join(' | ') });
  });
});

describe.concurrent('K-7b B128.2: toJSONChain 2000 completes under a capped heap, as on the base (fresh processes)', () => {
  for (const [call, want] of Object.entries(BASE)) {
    it(`${call} (${HEAP_MB[call]} MB): ${want}`, async () => {
      const r = await once(HEAP_MB[call]!, { CALL: call, N: '2000' });
      expect(r.last, `${call} under --max-old-space-size=${HEAP_MB[call]} (exit ${r.code}${r.tail ? `; ${r.tail}` : ''}) — the base completes`).toBe(want);
    }, 300_000);
  }
});
