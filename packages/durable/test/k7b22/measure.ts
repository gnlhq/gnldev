// K-7b B120 — prints, as JSON, what one tree does with the k7b22 shapes: the direct digests (with the user code run) and a
// workflow start + resume on `critical` and `workKey` (outcome, steps, user code run). Run from `packages/durable` of the
// tree to measure: `node --import tsx test/k7b22/measure.ts` (add `digests` for the argsHash of the allow-list shapes). `base-observations.ts` is this output on the K-7a base eec73f07.
import { toJournal, InMemoryStorage } from '../../src/index.js';
import { NOT_PLAIN, PARITY, PLAIN, direct, gate, jsonOf } from './shapes.js';
import { captureWarnings } from '../k7b2/capture.js';

const make = async () => toJournal(new InMemoryStorage().runs);
const out: Record<string, unknown> = {};
for (const [name, x] of Object.entries(PARITY)) {
  const d = direct(x);
  const g: Record<string, unknown> = {};
  for (const door of ['critical', 'workKey'] as const) {
    for (const mode of ['json', 'same'] as const) {
      const w = captureWarnings();
      try {
        const r = await gate(make, door, x, mode === 'json' ? () => jsonOf(x([])) : x, w);
        g[`${door}/${mode}`] = { start: r.start, resume: r.resume, steps: r.steps, startLog: r.startLog, resumeLog: r.resumeLog };
      } finally { w.restore(); }
    }
  }
  out[name] = { direct: d, gate: g };
}
const digests: Record<string, string> = {};
for (const [name, s] of Object.entries(NOT_PLAIN)) digests[name] = direct(s.make).argsHash.result;
for (const [name, make] of Object.entries(PLAIN)) digests[name] = direct(make).argsHash.result;
process.stdout.write(JSON.stringify(process.argv[2] === 'digests' ? digests : out) + '\n');
process.exit(0);
