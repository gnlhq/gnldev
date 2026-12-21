// THE MCP PINS (I:109, B11) AND THE IDEM-CONFLICT LEDGER (I:50, B2), two steps reading the journal rows 0.18 kept them
// in, per scope (the root's, and each organization's under `org:<id>:`, `scopedKey`):
//   `legacy-mcp-pins`: each `__mcp_pin__:<server>:<tool>` record (`mcp/src/firewall.ts` `mcpPinKey`, value
//     `{ descriptionHash, pinnedAt }`) into the `mcp_pins` row of that scope. 0.18's `descriptionHash` is
//     `argsHash({ name, description, inputSchema })`: the FIRST 16 HEX of the sha256 whose whole 64 hex the runtime
//     pins now (`argsHashFull`, the same serialization). It is carried AS IT IS with `hash_len = 16` (design §7b
//     `mcp_pins`, P9-11): the firewall's next check compares it with the first 16 hex of the description's full hash;
//     equal, the row is widened to the full hash (one conditional update); different, it is a changed description
//     (`require-approval`), as for a full pin. So a description changed after the upgrade is still caught: a pin is
//     never dropped and never re-pinned by the upgrade.
//     The key is split at its one `:` after the prefix. A key with more than one `:` (a server or a tool name that
//     holds `:`) cannot be split with certainty, and is never guessed nor dropped (P9-18): a row is written for EVERY
//     split, each with `unparsed_key` = the 0.18 key, so whichever (server, tool) it was, the firewall finds a row
//     that FAILS CLOSED (`unparsed`: `require-approval`) until `gnl mcp repin`; the key is listed under `unparsed`.
//     A `descriptionHash` that is other text (a HAND-MADE summary's, not derived from its fields) is carried as the
//     64-hex pin the firewall computes today for such a summary (`handMadePinDigest`, the function `pinDigestOf`
//     calls), so the same summary matches and a changed one is `changed` (`carriedPinHash`). A value the runtime could
//     not compute a pin from (no text, or an empty one), or a name the table cannot hold, is not carried and is listed
//     under `unreadable` by its 0.18 key. A `null` value is a deletion and carries nothing.
//   `legacy-idem-ledger`: each `idem:conflict:<runId>:<at>-<seq>-<uuid>` record (`idem-ledger.ts`, value
//     `IdemConflictRecord`) into the `ext_records` row (`idem:conflict`, key `<runId>:<at>-<seq>-<uuid>`) of that scope,
//     the form `recordIdemConflict` appends and `readIdemLedger` reads (no run label: a run's purge does not reach it).
//     A record that reader could not serve (not an object, no `runId` naming the key's run, no finite `at`, no `code`)
//     is not carried and is listed under `unreadable`.
// RESUMABLE: one first-wins insert per row, each in its own transaction; a row already there (an earlier run, or the
// runtime's own write) is kept and counted `existed`; a second run changes nothing.
import { StoreValueError } from '../errors.js';
import { mongoBytes } from '../mongo-engine.js';
import type { Engine } from '../port.js';
import { handMadePinDigest } from '../../hash.js';
import { firstWinsInsert, mongoInsertIfAbsent } from '../sql-helpers.js';
import { gateId } from '../values.js';
import { scopedKey, whole } from './carry.js';
import { journalValue, legacyKeyIn, legacyTableExists, readLegacyRange } from './legacy.js';
import { recordMovedMongo, recordMovedSql } from './moved-keys.js';
import { carry, legacyOrganizations, timeOf, type Row, type SettingsReport } from './settings.js';

const PIN_PRE = '__mcp_pin__:';
const LEDGER_PRE = 'idem:conflict:';
const HEX16 = /^[0-9a-f]{16}$/;

export interface PinsReport {
  /** Rows written (an unparsed key writes one per split). */
  readonly carried: number;
  /** Rows already there (an earlier run, or the runtime's own pin): left as they are. */
  readonly existed: number;
  /** 0.18 keys carried FAIL-CLOSED (more than one `:` after the prefix): the tool asks for approval until re-pinned. */
  readonly unparsed: readonly string[];
  /** 0.18 keys not carried because their value is no 0.18 pin, or their names cannot be held. */
  readonly unreadable: readonly string[];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The first key after every key that starts with `prefix` (which ends in `:`): its last character moved one up. */
const above = (prefix: string): string => prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);

/** Whether any scope holds a 0.18 pin (the upgrade then builds the `extension` package, whose table holds them). */
export async function hasLegacyPins(engine: Engine): Promise<boolean> {
  if (!(await legacyTableExists(engine, 'run_journal'))) return false;
  for (const orgId of ['', ...(await legacyOrganizations(engine))]) {
    const p = scopedKey(orgId, PIN_PRE);
    if ((await legacyKeyIn(engine, 'run_journal', p, above(p))) !== undefined) return true;
  }
  return false;
}

/** Every (server, tool) a key's tail `<server>:<tool>` can be, one per `:` in it. Pure. */
export function pinSplits(rest: string): Array<{ server: string; tool: string }> {
  const out: Array<{ server: string; tool: string }> = [];
  for (let i = rest.indexOf(':'); i >= 0; i = rest.indexOf(':', i + 1)) out.push({ server: rest.slice(0, i), tool: rest.slice(i + 1) });
  return out;
}

/**
 * The pin a 0.18 value is carried as, or undefined when the runtime could not compute one from it. 16 lower-case hex
 * (what 0.18's `describeTools` wrote): as it is, `hash_len = 16`. Any other non-empty text (a hand-made summary's
 * `descriptionHash`): the full pin the firewall computes today for that summary, `handMadePinDigest` (the function
 * `pinDigestOf` calls), `hash_len = 64`. An empty text (today's pin of it depends on the fields, which 0.18 did not
 * keep) or a value with no text is not carried. Pure.
 */
export function carriedPinHash(doc: unknown): Buffer | undefined {
  if (!isObject(doc) || typeof doc.descriptionHash !== 'string' || doc.descriptionHash === '') return undefined;
  const v = doc.descriptionHash;
  return HEX16.test(v) ? Buffer.from(v, 'hex') : Buffer.from(handMadePinDigest(v), 'hex');
}

async function insertPin(engine: Engine, orgId: string, server: string, tool: string, hash: Buffer, unparsedKey: string | null, moved: readonly string[]): Promise<'inserted' | 'existed'> {
  const key = { org_id: orgId, server, tool };
  const len = whole(engine, 'hash_len', hash.length * 2);
  if (engine.family === 'mongo') {
    const values = { description_hash: mongoBytes(hash), hash_len: len, unparsed_key: unparsedKey };
    return engine.transaction(async (tx) => { const w = await mongoInsertIfAbsent(tx, { table: 'mcp_pins', key, values }); await recordMovedMongo(tx, moved); return w; }, { label: 'upgrade.mcp-pins' });
  }
  const values = { description_hash: engine.dialect.bindBytes(hash), hash_len: len, unparsed_key: unparsedKey };
  return engine.transaction(async (tx) => { const w = await firstWinsInsert(tx, { table: 'mcp_pins', key, values }); await recordMovedSql(tx, moved); return w; }, { label: 'upgrade.mcp-pins' });
}

const held = (field: string, v: string): boolean => {
  try { gateId(field, v); return true; } catch (e) {
    if (e instanceof StoreValueError) return false;
    throw e;
  }
};

/** The step `legacy-mcp-pins` (see the file's head). */
export async function moveLegacyMcpPins(engine: Engine): Promise<PinsReport> {
  const out = { carried: 0, existed: 0, unparsed: [] as string[], unreadable: [] as string[] };
  if (!(await hasLegacyPins(engine))) return out;
  for (const orgId of ['', ...(await legacyOrganizations(engine))]) {
    const prefix = scopedKey(orgId, PIN_PRE);
    for (const row of await readLegacyRange(engine, 'run_journal', prefix)) {
      const legacyKey = String(row.key);
      const doc = journalValue(row);
      if (doc === null) continue;
      const hash = carriedPinHash(doc);
      const all = pinSplits(legacyKey.slice(prefix.length));
      const certain = all.length === 1;
      // A name the table cannot hold is left out: the firewall refuses that name itself (`refused-name`, fails closed).
      const splits = all.filter((s) => held('server', s.server) && held('tool', s.tool));
      if (hash === undefined || !held('orgId', orgId) || splits.length === 0) { out.unreadable.push(legacyKey); continue; }
      if (!certain) out.unparsed.push(legacyKey);
      // The 0.18 key is recorded as moved with its last row (moved-keys.ts): a kill before it replays every split
      // (first wins) and records it then. An unreadable pin (listed) and a deletion (`null`) stay.
      for (const [n, s] of splits.entries()) {
        if ((await insertPin(engine, orgId, s.server, s.tool, hash, certain ? null : legacyKey, n === splits.length - 1 ? [legacyKey] : [])) === 'inserted') out.carried++; else out.existed++;
      }
    }
  }
  return out;
}

/** Whether the record is one `readIdemLedger` serves under the key's run (`tail` = `<runId>:<at>-<seq>-<uuid>`). Pure. */
export function ledgerReadable(doc: unknown, tail: string): boolean {
  return isObject(doc) && typeof doc.runId === 'string' && doc.runId !== '' && tail.startsWith(`${doc.runId}:`)
    && typeof doc.at === 'number' && Number.isFinite(doc.at) && typeof doc.code === 'string';
}

/** The step `legacy-idem-ledger` (see the file's head). */
export async function moveLegacyIdemLedger(engine: Engine): Promise<SettingsReport> {
  if (!(await legacyTableExists(engine, 'run_journal'))) return { carried: 0, existed: 0, unreadable: [] };
  const rows: Row[] = [];
  for (const orgId of ['', ...(await legacyOrganizations(engine))]) {
    const prefix = scopedKey(orgId, LEDGER_PRE);
    for (const row of await readLegacyRange(engine, 'run_journal', prefix)) {
      const legacyKey = String(row.key);
      rows.push({ orgId, namespace: 'idem:conflict', key: legacyKey.slice(prefix.length), doc: journalValue(row), at: timeOf(row), legacyKey });
    }
  }
  return carry(engine, rows, (r) => ledgerReadable(r.doc, r.key));
}
