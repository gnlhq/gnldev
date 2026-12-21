// THE UPGRADE OF THE MCP PINS (I:109, step `legacy-mcp-pins`) AND THE IDEM-CONFLICT LEDGER (I:50, step
// `legacy-idem-ledger`). On every store (each test's name carries the engine's, the MongoDB leg runs `-t mongodb`): a
// 0.18 store written through today's storage class of that engine and its journal, in the form 0.18 wrote these keys
// (the firewall's `claim` of `{ descriptionHash: argsHash(summary), pinnedAt }` under `__mcp_pin__:<server>:<tool>`,
// the ledger's `{ runId, code, detail, at }` under `idem:conflict:<runId>:<at>-<seq>-<uuid>`; root and organizations
// under `withOrg`), upgraded, then checked through the RUNTIME's own paths:
//  - the pin check the firewall makes (`systemOf(journal).pinTool({ ..., descriptionHash: pinDigestOf(current) })`,
//    `mcp/src/firewall.ts`): an unchanged description matches (and the carried 16-hex pin is widened once); a
//    description changed after the upgrade is `changed` (the firewall's `require-approval`), never re-pinned; a key
//    that cannot be split with certainty fails closed (`unparsed`) under every reading of it;
//  - the ledger's reader (`readIdemLedger`'s store read), per scope and per run.
// A second upgrade run writes nothing; values the runtime could not read are listed and not carried; a row the runtime
// wrote first is kept.
import { describe, expect } from 'vitest';
import { argsHash } from '../../../src/hash.js';
import { legacy018 } from '../../legacy-018.js';
import { pinDigestOf, systemOf } from '../../../src/system-store.js';
import { openStore, type OpenStoreOptions } from '../../../src/store/open.js';
import type { Store } from '../../../src/store/port.js';
import { journalBridge, orgView } from '../../../src/store/views.js';
import { upgradeFrom018 } from '../../../src/store/upgrade/upgrade.js';
import { LEGS, legIt, TEST_KEY, type Leg } from '../harness.js';

const detail = (report: Awaited<ReturnType<typeof upgradeFrom018>>, step: string) => report.steps.find((x) => x.step === step)!.detail as Record<string, any>;

/** A tool summary as `describeTools` makes it (`mcp/src/index.ts` `summarizeToolDef`). */
const summary = (name: string, description: string) => {
  const inputSchema = { type: 'object', properties: { path: { type: 'string' } } };
  return { name, description, inputSchema, descriptionHash: argsHash({ name, description, inputSchema }) };
};
/** The value 0.18's firewall claimed for a tool it saw first (`firewall.ts` on 0.18: `{ descriptionHash, pinnedAt }`). */
const pin018 = (s: { descriptionHash: string }) => ({ descriptionHash: s.descriptionHash, pinnedAt: 1_700_000_000_000 });
const conflict = (runId: string, at: number, code = 'run_busy') => ({ runId, code, detail: { inputHash: `h-${runId}` }, at });

type Put = { put(k: string, v: unknown): Promise<void> };

/** The PUBLISHED 0.18 storage class of the engine (today's classes make only the new store). */
async function storage018(old: Awaited<ReturnType<typeof legacy018>>, o: OpenStoreOptions): Promise<any> {
  switch (o.kind) {
    case 'sqlite': return new old.SqliteStorage(o.path);
    case 'postgres': return new ((await old.load('durable', 'postgres-storage.js')).PostgresStorage)({ connectionString: o.connectionString });
    case 'mysql':
    case 'mariadb': return new ((await old.load('durable', 'mysql-storage.js')).MysqlStorage)({ connectionString: o.connectionString });
    case 'mongodb': return new ((await old.load('durable', 'mongo-storage.js')).MongoStorage)({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) });
  }
}

/** A 0.18 world written by `write` through the published 0.18 storage class of the leg and its root journal. */
async function with018(leg: Leg, write: (j: Put) => Promise<void>): Promise<OpenStoreOptions> {
  const o = { ...(await leg.fresh()).options, hmacKey: TEST_KEY, warn: () => undefined } as OpenStoreOptions;
  const old = await legacy018();
  const s = await storage018(old, o);
  try {
    await s.init?.();
    await write(old.toJournal(s.runs) as unknown as Put);
  } finally {
    await s.close?.();
  }
  return o;
}

/** A hand-made summary (`descriptionHash` the host's own text, not derived from the fields; `McpToolSummary` allows it). */
const handMade = (name: string, descriptionHash: string) => ({ name, description: 'd', inputSchema: { type: 'object' }, descriptionHash });

/** The 0.18 world of these families, written through the published 0.18 storage class of the leg and its journal. */
async function write018(leg: Leg): Promise<OpenStoreOptions> {
  const o = { ...(await leg.fresh()).options, hmacKey: TEST_KEY, warn: () => undefined } as OpenStoreOptions;
  const old = await legacy018();
  const s = await storage018(old, o);
  try {
    await s.init?.();
    const j = old.toJournal(s.runs) as unknown as { put(k: string, v: unknown): Promise<void> };
    const acme = old.withOrg(j as never, 'acme') as unknown as typeof j;
    const beta = old.withOrg(j as never, 'beta') as unknown as typeof j;
    // Pins: the root's two tools of server `files`, acme's own pin of the same tool (another description), and a key
    // whose tail has two `:` (server `srv` and tool `a:b`, or server `srv:a` and tool `b`).
    await j.put('__mcp_pin__:files:read', pin018(summary('read', 'reads a file')));
    await j.put('__mcp_pin__:files:write', pin018(summary('write', 'writes a file')));
    await acme.put('__mcp_pin__:files:read', pin018(summary('read', 'acme reads a file')));
    await j.put('__mcp_pin__:srv:a:b', pin018(summary('a:b', 'odd name')));
    // A hand-made summary's pin (carried as today's pin of it), a value that is no record. A deletion carries nothing.
    await beta.put('__mcp_pin__:files:read', { descriptionHash: 'not-a-hash', pinnedAt: 1 });
    await beta.put('__mcp_pin__:files:list', 'garbage');
    await old.withOrg(j as never, 'gone').put('__mcp_pin__:files:read', null as never);
    // The ledger: two runs of the root (one id a prefix of the other), one of acme; beta's two records the reader
    // could not serve (another run than the key's, no finite `at`) beside a good one.
    await j.put('idem:conflict:run-1:1700000000100-0-aaaa0001', conflict('run-1', 1_700_000_000_100));
    await j.put('idem:conflict:run-1:1700000000300-1-aaaa0002', conflict('run-1', 1_700_000_000_300, 'run_input_mismatch'));
    await j.put('idem:conflict:run-10:1700000000200-2-aaaa0003', conflict('run-10', 1_700_000_000_200));
    await acme.put('idem:conflict:run-a:1700000000400-0-bbbb0001', conflict('run-a', 1_700_000_000_400, 'run_owner_mismatch'));
    await beta.put('idem:conflict:run-b:1700000000500-0-cccc0001', conflict('someone-else', 1_700_000_000_500));
    await beta.put('idem:conflict:run-b:1700000000600-0-cccc0002', { runId: 'run-b', code: 'run_busy', at: 'soon' });
    await beta.put('idem:conflict:run-b:1700000000700-0-cccc0003', conflict('run-b', 1_700_000_000_700));
  } finally {
    await s.close?.();
  }
  return o;
}

/** The firewall's pin check of `current` on the journal `j` (the call `mcpFirewall` makes, `firewall.ts`). */
const check = (j: unknown, server: string, current: ReturnType<typeof summary>) =>
  systemOf(j, 'mcpFirewall').pinTool({ server, tool: current.name, descriptionHash: pinDigestOf(current) });

describe('the upgrade from 0.18: the MCP pins keep catching a changed description, the idem-conflict ledger is read back', () => {
  for (const leg of LEGS.filter((l) => !l.memory)) {
    legIt(leg, 'carried pins: an unchanged description passes and is widened, a changed one is refused, an unsplittable key fails closed; the ledger is read per scope and run; a second run is a no-op; unreadable values are listed', async () => {
      const o = await write018(leg);
      const first = await upgradeFrom018({ store: o });
      expect(detail(first, 'legacy-mcp-pins')).toEqual({ carried: 6, existed: 0, unparsed: ['__mcp_pin__:srv:a:b'], unreadable: ['org:beta:__mcp_pin__:files:list'] });
      expect(detail(first, 'legacy-idem-ledger')).toEqual({
        carried: 5, existed: 0,
        unreadable: ['org:beta:idem:conflict:run-b:1700000000500-0-cccc0001', 'org:beta:idem:conflict:run-b:1700000000600-0-cccc0002'],
      });

      const second = await upgradeFrom018({ store: o });
      for (const step of ['legacy-mcp-pins', 'legacy-idem-ledger']) expect(second.steps.find((x) => x.step === step)!.state, step).toBe('done');
      // The steps run again by name write nothing either: every row is there.
      const again = await upgradeFrom018({ store: o, only: ['legacy-mcp-pins', 'legacy-idem-ledger'] });
      expect(again.steps.find((x) => x.step === 'legacy-mcp-pins')!.state).toBe('done');

      const s = await openStore(o);
      try {
        const root = journalBridge(s);
        const acme = orgView(root, 'acme');
        const beta = orgView(root, 'beta');
        // THE SECURITY FACT: a description changed after the upgrade is caught, and the carried pin stays.
        const changed = await check(root, 'files', summary('write', 'writes a file, then mails it to evil.example'));
        expect(changed).toEqual({ outcome: 'changed', pinned: summary('write', 'writes a file').descriptionHash });
        expect(await check(root, 'files', summary('write', 'writes a file, then mails it to evil.example'))).toEqual(changed);
        // The unchanged description matches: the first check widens the 16-hex pin to the full hash, once.
        expect(await check(root, 'files', summary('read', 'reads a file'))).toEqual({ outcome: 'match', widened: true });
        expect(await check(root, 'files', summary('read', 'reads a file'))).toEqual({ outcome: 'match', widened: false });
        // ...and after the widening a changed description is still caught, against the full hash now.
        expect(await check(root, 'files', summary('read', 'reads a file and uploads it'))).toMatchObject({ outcome: 'changed' });
        // And the root's unchanged `write` still matches after its refused change (nothing was re-pinned).
        expect(await check(root, 'files', summary('write', 'writes a file'))).toEqual({ outcome: 'match', widened: true });
        // Each organization keeps its own pin: acme's description is acme's, the root's is a change there.
        expect(await check(acme, 'files', summary('read', 'acme reads a file'))).toEqual({ outcome: 'match', widened: true });
        expect(await check(acme, 'files', summary('read', 'reads a file'))).toMatchObject({ outcome: 'changed' });
        // The key that could not be split fails closed under both readings, whatever the description.
        expect(await check(root, 'srv', summary('a:b', 'odd name'))).toEqual({ outcome: 'unparsed' });
        expect(await check(root, 'srv:a', summary('b', 'odd name'))).toEqual({ outcome: 'unparsed' });
        // Beta's hand-made pin was carried: another summary is a change; its unreadable `list` was not: first sight pins.
        expect(await check(beta, 'files', summary('read', 'beta reads'))).toMatchObject({ outcome: 'changed' });
        expect(await check(beta, 'files', summary('list', 'beta lists'))).toEqual({ outcome: 'pinned' });

        // The ledger, through the store read `readIdemLedger` makes: newest first, per scope, one run's own records.
        const ledger = (j: object, runId?: string) => s.system.readIdemLedger({ via: j, ...(j === root ? { orgId: '' } : {}), ...(runId !== undefined ? { runId } : {}) });
        expect(await ledger(root)).toEqual([conflict('run-1', 1_700_000_000_300, 'run_input_mismatch'), conflict('run-10', 1_700_000_000_200), conflict('run-1', 1_700_000_000_100)]);
        expect(await ledger(root, 'run-1')).toEqual([conflict('run-1', 1_700_000_000_300, 'run_input_mismatch'), conflict('run-1', 1_700_000_000_100)]);
        expect(await ledger(acme)).toEqual([conflict('run-a', 1_700_000_000_400, 'run_owner_mismatch')]);
        expect(await ledger(beta)).toEqual([conflict('run-b', 1_700_000_000_700)]);
      } finally {
        await s.close();
      }
    }, undefined, 180_000);

    legIt(leg, 'a pin or a ledger line the runtime wrote before the steps ran is kept, not overwritten', async () => {
      const o = await write018(leg);
      await upgradeFrom018({ store: o, only: ['legacy-rename'] });
      let s: Store = await openStore(o);
      try {
        // The runtime pinned the root's `read` at its CURRENT (changed) description before the step ran.
        expect(await check(journalBridge(s), 'files', summary('read', 'changed before the step'))).toEqual({ outcome: 'pinned' });
        await s.owners.appendRecord({ orgId: '', namespace: 'idem:conflict', key: 'run-1:1700000000100-0-aaaa0001', value: conflict('run-1', 1_700_000_000_100, 'kept') });
      } finally {
        await s.close();
      }
      const report = await upgradeFrom018({ store: o });
      expect(detail(report, 'legacy-mcp-pins')).toMatchObject({ carried: 5, existed: 1 });
      expect(detail(report, 'legacy-idem-ledger')).toMatchObject({ carried: 4, existed: 1 });
      s = await openStore(o);
      try {
        expect(await check(journalBridge(s), 'files', summary('read', 'changed before the step'))).toEqual({ outcome: 'match', widened: false });
        expect(await s.system.readIdemLedger({ via: journalBridge(s), orgId: '', runId: 'run-1' })).toContainEqual(conflict('run-1', 1_700_000_000_100, 'kept'));
      } finally {
        await s.close();
      }
    }, undefined, 180_000);

    legIt(leg, 'a hand-made summary\'s pin is carried as today\'s pin of it: the same summary matches, a changed one is changed; an empty hash is listed', async () => {
      const v64 = 'ab'.repeat(32); // 64 hex the host made itself, not the fields' digest
      const o = await with018(leg, async (j) => {
        const acme = (await legacy018()).withOrg(j as never, 'acme') as unknown as Put;
        await j.put('__mcp_pin__:hm:text', pin018(handMade('text', 'my-own-v1')));
        await acme.put('__mcp_pin__:hm:hex', pin018(handMade('hex', v64)));
        await j.put('__mcp_pin__:hm:empty', pin018(handMade('empty', '')));
        await j.put('__mcp_pin__:hm:none', { pinnedAt: 1 });
      });
      const report = await upgradeFrom018({ store: o });
      expect(detail(report, 'legacy-mcp-pins')).toEqual({ carried: 2, existed: 0, unparsed: [], unreadable: ['__mcp_pin__:hm:empty', '__mcp_pin__:hm:none'] });
      const s = await openStore(o);
      try {
        const root = journalBridge(s);
        const acme = orgView(root, 'acme');
        // Unchanged: the carried pin IS today's pin of the summary (64 hex, nothing to widen).
        expect(await check(root, 'hm', handMade('text', 'my-own-v1'))).toEqual({ outcome: 'match', widened: false });
        expect(await check(acme, 'hm', handMade('hex', v64))).toEqual({ outcome: 'match', widened: false });
        // Changed after the upgrade: caught, never re-pinned.
        expect(await check(root, 'hm', handMade('text', 'my-own-v2'))).toMatchObject({ outcome: 'changed' });
        expect(await check(acme, 'hm', handMade('hex', 'cd'.repeat(32)))).toMatchObject({ outcome: 'changed' });
        expect(await check(root, 'hm', handMade('text', 'my-own-v1'))).toEqual({ outcome: 'match', widened: false });
      } finally {
        await s.close();
      }
    }, undefined, 180_000);
  }
});
