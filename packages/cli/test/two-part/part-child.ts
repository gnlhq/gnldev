// ONE PART as its own process (two-part test, layouts L1 and L3). It is given its own location and nothing else:
// argv[2] is `{ kind, at, part, mode }`, and the environment carries no GNL_2P_* variable (the parent strips them;
// this process checks). Protocol on stdout/stdin, one JSON line each:
//   → {"ready": PartResult}           after the workload
//   ← "erase" (P1) | "exit"
//   → {"erased": {...}}               after the erasure (P1)
//   ← "exit"
import { createInterface } from 'node:readline';
import { openStore, type Location } from './open.js';
import { runPart, type Mode, type Part } from './workload.js';

const arg = JSON.parse(process.argv[2]!) as Location & { part: Part; mode: Mode };
const leaked = Object.keys(process.env).filter((k) => k.startsWith('GNL_2P_'));
if (leaked.length) { process.stderr.write(`part ${arg.part} was given another part's location: ${leaked.join(', ')}\n`); process.exit(3); }

const say = (o: unknown) => process.stdout.write(`${JSON.stringify(o)}\n`);
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const next = async () => String((await lines.next()).value ?? 'exit').trim();

const storage = await openStore(arg);
try {
  const { result, erase } = await runPart(storage, arg.part, arg.mode);
  say({ ready: result });
  let cmd = await next();
  if (cmd === 'erase') { say({ erased: await erase() }); cmd = await next(); }
} catch (e) {
  say({ error: String((e as Error)?.stack ?? e) });
} finally {
  await storage.close?.();
}
process.exit(0);
