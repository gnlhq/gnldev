// K-7b B128.2 child process (finding 2 of `k7b-dogrulama-13.md`, `S/mem/mem.mjs` and `S/mem/door-mem.mjs`): digest the
// `toJSONChain` input in a process whose heap is capped (the parent passes `--max-old-space-size=256`). N elements; each one's
// `toJSON` returns a FRESH object of 2000 keys whose own `toJSON` returns 1, so the base keeps none of those objects alive.
// env: CALL — `bare` (`argsHash(x)`), `form` (`argsHash(x, {})`, the out-parameter every K-7b door passes; on the base the second
// argument is ignored), `critical` (a fresh `critical` workflow start with `{ items: x }` on the in-memory store); N.
// Prints `OK <digest>` (direct) or `OK <outcome> <digest the start froze>` (door), or `ERR <name>: <message>`. Running out of heap kills the process
// (V8's fatal error, exit 134) before it prints anything — the parent reads that as a failure.
import { workflow, step } from '@gnldev/workflow';
import { argsHash } from '../../src/hash.js';
import { InMemoryStorage, toJournal } from '../../src/index.js';
import { createGnl } from '../../src/registry.js';
import { scopeOf } from '../../src/store-scope.js';
import { engineOf } from '../../src/store/port.js';

const { CALL, N } = process.env as Record<string, string>;
const say = (s: string) => process.stdout.write(`${s}\n`);
const chain = (n: number): unknown[] => Array.from({ length: n }, () => ({
  toJSON() { const big: Record<string, unknown> = {}; for (let k = 0; k < 2000; k++) big['key' + k] = 'value' + k; big.toJSON = () => 1; return big; },
}));
try {
  if (CALL === 'bare') say(`OK ${argsHash(chain(Number(N)))}`);
  else if (CALL === 'form') say(`OK ${(argsHash as (v: unknown, f?: object) => string)(chain(Number(N)), {})}`);
  else {
    const journal = toJournal(new InMemoryStorage().runs);
    const gnl = createGnl({ journal, preset: 'critical', workflows: { wf: workflow<any>().then(step('s', async () => 'done')) } as never } as never);
    const r: any = await gnl.runWorkflow('wf', { items: chain(Number(N)) } as never, { runId: 'k7b24-mem' } as never);
    // the digest the start froze for the run (the run's `wf_input_hash` the same-id check compares against)
    const sc = await scopeOf(journal, 't');
    const e = engineOf(sc.store);
    if (e.family !== 'sql') throw new Error('the in-memory store is a SQL store');
    const row = (await e.query(`SELECT wf_input_hash FROM ${e.dialect.table('run_details')} WHERE org_id = $1 AND run_id = $2`, [sc.at.orgId ?? '', 'k7b24-mem'])).rows[0];
    const raw = row ? e.dialect.readBytes(row.wf_input_hash) : null;
    const hash = raw ? Buffer.from(raw).toString('hex') : undefined;
    say(`OK ${r?.suspended ? 'suspended' : (r?.status ?? 'completed')} ${hash}`);
  }
} catch (e) { say(`ERR ${(e as Error)?.name}: ${(e as Error)?.message?.slice(0, 120)}`); }
process.exit(0);
