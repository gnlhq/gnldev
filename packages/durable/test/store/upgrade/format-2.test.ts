// THE STEP `format-2` (store/upgrade/format-2.ts) ON EVERY STORE: a store in format 1, built from the FROZEN format-1
// schema files (fixtures/format-1/, main's store/ddl/ before format 2) the way a format-1 open built it, holding every old
// value of every changed list, brought to format 2 by the upgrade. Each leg is one engine (harness.ts LEGS): SQLite on a
// file always; Postgres, MySQL, MariaDB and MongoDB when GNL_PG_URL, GNL_MYSQL_URL, GNL_MARIADB_URL, GNL_MONGO_URL name a
// server (each test a fresh database). The in-memory SQLite leg is skipped: the upgrade opens its own connection.
//   I1 the upgraded schema is a fresh format-2 store's, as the engine reports it (readSchema in format-1.ts), with no
//      reference table left behind; I2 no row changes; I3 a kill at any statement, then the same call, ends where one
//      uninterrupted call ends (both fault modes); I4 a value outside a NEW list stops the step before anything changes;
//      I5 the gate, the dry run, the recorded format, a second run with nothing to do, and a 0.18 store; I7 each new value
//      is accepted and a value outside each list is refused; THE REPAIR of a package table 0.19 made in a format-2 store.
// Where the engine decides between two ways (MySQL/MariaDB: one ALTER per table, or two through `_f2` names) the test
// asserts what must hold either way and PRINTS which way ran (`[format-2] …`), for the runner's report.
// A failing comparison prints each differing object: its table, its name, then what each side holds.
import { describe, expect, it } from 'vitest';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import { openStore, type OpenStoreOptions } from '../../../src/store/open.js';
import { openEngine, upgradeFrom018, UpgradeFailedFrom018Error } from '../../../src/store/upgrade/upgrade.js';
import { FORMAT_2_NEW_LISTS, FORMAT_2_TABLES, format2Drift, Format2RowsRefusedError, upgradeToFormat2 } from '../../../src/store/upgrade/format-2.js';
import { StoreFormatError } from '../../../src/store/errors.js';
import { readMongoSchema, readSqlSchema, STORE_PACKAGES, type DdlFile, type StorePackage } from '../../../src/store/schema/ddl.js';
import type { SchemaOps } from '../../../src/store/schema/types.js';
import { sqlSchemaOps } from '../../../src/store/schema/sql.js';
import { mongoSchemaOps } from '../../../src/store/schema/mongo.js';
import { stampFormat } from '../../../src/format.js';
import { faultSeams, InjectedFault, type FaultMode } from '../faults.js';
import { LEGS, legIt, TEST_KEY, type Leg } from '../harness.js';
import { legacy018 } from '../../legacy-018.js';
import {
  buildFormat1, format1Mongo, format1Sql, generatedMongoLists, generatedSqlLists, only, readFormat, readSchema, rowHashes, rowTextsOfHash, schemaDiff, seedFormat1, stepState, violatedConstraint, withoutStatusPosition,
  mongoDoc, readSchemaRaw, SEEDS, tablesOf, validatorRefusals, type SchemaReading,
} from './format-1.js';
import { createRequire } from 'node:module';
import { copyFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';

/** The servers this file runs on when they are named (the real-backend gate hands these over). */
const SERVERS = { postgres: process.env.GNL_PG_URL, mysql: process.env.GNL_MYSQL_URL, mariadb: process.env.GNL_MARIADB_URL, mongodb: process.env.GNL_MONGO_URL };
const ALL = [...STORE_PACKAGES] as StorePackage[];
const IN_MEMORY = 'the upgrade opens its own connection: an in-memory database cannot be handed to it';
/** The tables the step reads or writes: the twelve, the facts, the step records. */
const STEP_TABLES = [...FORMAT_2_TABLES, 'store_facts', 'schema_migrations'];
const isServer = (leg: Leg) => !leg.name.startsWith('sqlite');
const T = (leg: Leg, sqlite: number, server: number) => (isServer(leg) ? server : sqlite);
const generatedTables = (o: OpenStoreOptions): Set<string> => new Set((o.kind === 'mongodb' ? readMongoSchema().map((b) => b.table) : readSqlSchema(o.kind).tables.map((b) => b.table)).map((t) => `gnl_${t}`));

type StepRow = Awaited<ReturnType<SchemaOps['readSteps']>>[number];
/** The tables the step's row says a repair changed. */
const repairedIn = (r: StepRow | undefined): string[] => (JSON.parse(r?.detail ?? '{}') as { repaired?: string[] }).repaired ?? [];
/** The step's whole row in `schema_migrations`, as this version reads it. */
async function stepRow(o: OpenStoreOptions): Promise<StepRow | undefined> {
  const raw = await openEngine(o);
  try { return (await (raw.family === 'mongo' ? mongoSchemaOps(raw) : sqlSchemaOps(raw)).readSteps()).find((x) => x.step === 'format-2'); } finally { await raw.close(); }
}

async function optionsOf(leg: Leg): Promise<OpenStoreOptions> {
  return { ...(await leg.fresh()).options, hmacKey: TEST_KEY, warn: () => undefined } as OpenStoreOptions;
}
/** A MongoDB `db.command` statement carries its command as the first parameter: look at the command, not at the statement's text. */
type Sent = { readonly text: string; readonly params: readonly unknown[] };
const commandOf = (x: Sent): Record<string, unknown> => (x.text === 'db.command' ? ((x.params[0] ?? {}) as Record<string, unknown>) : {});
const isCollMod = (x: Sent): boolean => 'collMod' in commandOf(x);
const isRightsRead = (x: Sent): boolean => 'connectionStatus' in commandOf(x);
const withFaults = (o: OpenStoreOptions, f: ReturnType<typeof faultSeams>): OpenStoreOptions => ({ ...o, seams: { ...(o.seams ?? {}), faults: f.seams } });

/**
 * The statements whose failure the step swallows on purpose, by what they are; undefined for any other (whose failure must fail the call).
 *  - MongoDB `connectionStatus`: the account's rights, a hint for the refusal's wording;
 *  - Postgres: the read of the tables' owners (`missingRights`), which on a failure answers "nothing missing" and lets the ALTER itself say so;
 *  - MySQL/MariaDB: the probe `DROP CHECK|CONSTRAINT gnl_format2_probe` (it always fails: no such CHECK; only "no right" is read from the failure);
 *  - MySQL/MariaDB: the session's own `lock_wait_timeout` given back after an ALTER (the step's own error, or the end of the connection, is the one to say).
 * The give-back is the second SET of each pair: `shortWait` sets LOCK_WAIT_S, runs, then sets the session's own value back.
 */
function toleratedKill(sent: readonly Sent[], at: number): string | undefined {
  const x = sent[at]!;
  if (isRightsRead(x)) return 'best-effort read of the rights';
  if (/pg_get_userbyid\(c\.relowner\)/.test(x.text)) return 'read of the tables\' owners';
  if (/^ALTER TABLE `gnl_[a-z_]+` DROP (CHECK|CONSTRAINT) `gnl_format2_probe`$/.test(x.text)) return 'probe of the ALTER right';
  if (/^SET SESSION lock_wait_timeout = \d+$/.test(x.text)) {
    const sets = sent.slice(0, at + 1).filter((y) => /^SET SESSION lock_wait_timeout = \d+$/.test(y.text)).length;
    if (sets % 2 === 0) return 'give-back of the session\'s lock wait';
  }
  return undefined;
}


/** A format-1 store holding the seed rows. */
async function format1Store(leg: Leg, b: Parameters<typeof buildFormat1>[1] = {}): Promise<OpenStoreOptions> {
  const o = await optionsOf(leg);
  await buildFormat1(o, b);
  await seedFormat1(o);
  return o;
}

/** A fresh format-2 store of the leg (this version's open), its schema read. */
async function freshSchema(leg: Leg, packages: readonly StorePackage[]): Promise<SchemaReading> {
  const t = await leg.fresh();
  const s = await t.open({ packages: [...packages] });
  await s.close();
  return readSchema({ ...t.options, hmacKey: TEST_KEY } as OpenStoreOptions);
}

function expectSame(label: string, got: SchemaReading, want: SchemaReading, gotName?: string, wantName?: string): void {
  const d = schemaDiff(withoutStatusPosition(got), withoutStatusPosition(want), gotName, wantName);
  expect(d, `${label}: ${d.length} difference(s)\n${d.join('\n')}`).toEqual([]);
}

/** The tables the step corrects (`upgrade/format-2-runs.ts`): the run rows' derived status, `waiting_children`, `suspended_count`, `questions.listed`, the run counts. */
const CORRECTED = ['gnl_runs', 'gnl_questions', 'gnl_org_run_counts'];
function expectRows(label: string, got: Record<string, string>, want: Record<string, string>, except: readonly string[] = []): void {
  const lines = [...new Set([...Object.keys(got), ...Object.keys(want)])].sort().filter((t) => !except.includes(t) && got[t] !== want[t]).map((t) => {
    // The documents that differ (those only before, those only after), so the next run explains itself.
    const before = rowTextsOfHash.get(`${t}=${want[t]}`) ?? []; const after = rowTextsOfHash.get(`${t}=${got[t]}`) ?? [];
    const only = (a: string[], b: string[]) => a.filter((x) => !b.includes(x)).slice(0, 2).join('\n    ');
    return `${t}: before ${want[t] ?? 'absent'}, after ${got[t] ?? 'absent'}\n  only before: ${only(before, after)}\n  only after:  ${only(after, before)}`;
  });
  expect(lines, `${label}: rows changed (hash:count)\n${lines.join('\n')}`).toEqual([]);
}

/** Every row (document) of a table, as plain objects, on any engine. */
async function allRows(raw: Awaited<ReturnType<typeof openEngine>>, t: string): Promise<Array<Record<string, any>>> {
  if (raw.family === 'mongo') return (await raw.db.collection(t).find({}).toArray()) as Array<Record<string, any>>;
  return (await raw.query(`SELECT * FROM ${raw.dialect.name === 'postgres' ? `"${t}"` : raw.dialect.name === 'sqlite' ? `"${t}"` : `\`${t}\``}`)).rows as Array<Record<string, any>>;
}
/** The corrected tables equal a recount of the run rows: the stored counts per organization and status, and each run's `waiting_children`. */
async function expectEqualsARecount(label: string, o: OpenStoreOptions): Promise<void> {
  const raw = await openEngine(o);
  try {
    const runs = await allRows(raw, 'gnl_runs'); const shards = await allRows(raw, 'gnl_org_run_counts');
    const key = (org: unknown, status: unknown) => `${String(org ?? '')}/${String(status)}`;
    const recount: Record<string, number> = {}; for (const r of runs) recount[key(r.org_id, r.status)] = (recount[key(r.org_id, r.status)] ?? 0) + 1;
    const kept: Record<string, number> = {}; for (const c of shards) kept[key(c.org_id, c.status)] = (kept[key(c.org_id, c.status)] ?? 0) + Number(c.count);
    for (const k of Object.keys(kept)) if (kept[k] === 0) delete kept[k];
    expect(kept, `${label}: the stored counts equal a recount`).toEqual(recount);
    const wrong = runs.filter((p) => Number(p.waiting_children ?? 0) !== runs.filter((c) => c.org_id === p.org_id && c.parent_run_id === p.run_id && c.run_id !== p.run_id && c.status === 'suspended' && ['sub_agent', 'workflow_tool', 'network_step'].includes(c.started_by)).length).map((p) => p.run_id);
    expect(wrong, `${label}: runs whose waiting_children is not a recount`).toEqual([]);
  } finally { await raw.close(); }
}

/** The constraints of a table's generated statement whose text names `column`. */
function checksNaming(file: DdlFile, table: string, column: string): string[] {
  const create = readSqlSchema(file).tables.find((b) => b.table === table)!.statements.find((s) => s.kind === 'table')!.sql;
  return create.split('\n').map((l) => /^  CONSTRAINT ["`]([a-z0-9_]+)["`] CHECK \((.*)\),?$/.exec(l)).filter((m): m is RegExpExecArray => !!m && new RegExp(`\\b${column}\\b`).test(m[2]!)).map((m) => m[1]!);
}

/** How many CHECKs each of the twelve tables holds, as the engine reports them. */
function checkCounts(r: SchemaReading): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, e] of r) {
    const n = k.startsWith('check ') || (k.startsWith('constraint ') && e.def.startsWith('c ')) ? 1
      : k.startsWith('table ') && e.def.startsWith('CREATE TABLE') ? e.def.split('\n').filter((l) => /^  CONSTRAINT .* CHECK /.test(l)).length : 0;
    if (n && (FORMAT_2_TABLES as readonly string[]).includes(e.table.slice(4))) out[e.table] = (out[e.table] ?? 0) + n;
  }
  return out;
}

/** The tables the upgrade's shortcut reads as not in format 2, each with its CHECKs as the server prints them. */
async function driftReport(o: OpenStoreOptions): Promise<string[]> {
  const raw = await openEngine(o);
  try {
    const drift = await format2Drift(raw);
    if (!drift.length) return [];
    const r = await readSchemaRaw(raw);
    return drift.map((t) => `gnl_${t} reads as not in format 2:\n${[...r].filter(([k, e]) => e.table === `gnl_${t}` && !/^(index|column) /.test(k)).map(([k, e]) => `    ${k}: ${e.def}`).join('\n')}`);
  } finally { await raw.close(); }
}

/** After a completed upgrade: the dry run and the upgrade list nothing, and the shortcut reads every table as format 2's. */
async function expectNothingLeft(o: OpenStoreOptions): Promise<void> {
  const drift = await driftReport(o);
  expect(drift, `the server's printed form is not the one the shortcut expects\n${drift.join('\n')}`).toEqual([]);
  expect(await upgradeFrom018({ store: o, dryRun: true })).toMatchObject({ from: 'none', steps: [] });
  expect(await upgradeFrom018({ store: o })).toEqual({ from: 'none', steps: [] });
}

/** Which way MySQL/MariaDB went, printed for the runner. */
async function logPath(o: OpenStoreOptions, texts: readonly string[]): Promise<void> {
  if (o.kind !== 'mysql' && o.kind !== 'mariadb') return;
  const raw = await openEngine(o);
  const version = raw.family === 'sql' ? String((raw as { serverVersion?: unknown }).serverVersion ?? '') : '';
  await raw.close();
  const per = FORMAT_2_TABLES.map((t) => {
    const alters = texts.filter((x) => x.startsWith(`ALTER TABLE \`gnl_${t}\` `));
    return `${t}: ${alters.length} ALTER${alters.some((x) => /ADD CONSTRAINT `[a-z0-9_]+_f2`/.test(x)) ? ' (one refused, then two through _f2)' : ''}`;
  });
  console.log(`[format-2] ${o.kind} ${version}: ${per.join('; ')}`);
}

/** The six new values of the changed lists, each written over rows holding an old value (I7, accepted). */
const NEW_VALUES: ReadonlyArray<readonly [table: string, column: string, to: string, from: string]> = [
  ['runs', 'wf_status', 'failed', 'suspended'], ['runs', 'wf_status', 'paused', 'completed'], ['triggers', 'status', 'canceled', 'pending'],
  ['batch_items', 'outcome', 'in-doubt', 'done'], ['batch_items', 'outcome', 'canceled', 'failed'], ['tool_calls', 'state', 'skipped', 'running'],
];
const OUTSIDE = 'zz-not-listed';

/** I7 on the store `o` names (writes rows: last). Returns a line per failure. */
async function acceptsAndRefuses(o: OpenStoreOptions): Promise<string[]> {
  const bad: string[] = [];
  const raw = await openEngine(o);
  try {
    if (raw.family === 'mongo') {
      for (const [t, c, to, from] of NEW_VALUES) {
        try {
          const r = await raw.db.collection(`gnl_${t}`).updateMany({ [c]: from }, { $set: { [c]: to } });
          if (r.modifiedCount < 1) bad.push(`accept ${t}.${c} = ${to}: no row held ${from}`);
        } catch (e) { bad.push(`accept ${t}.${c} = ${to}: refused: ${(e as Error).message}`); }
      }
      for (const l of generatedMongoLists(FORMAT_2_TABLES)) {
        try {
          await raw.db.collection(`gnl_${l.table}`).updateOne({}, { $set: { [l.column]: OUTSIDE } });
          bad.push(`refuse ${l.table}.${l.column}: the validator accepted ${OUTSIDE}`);
        } catch (e) {
          if ((e as { code?: number }).code !== 121) bad.push(`refuse ${l.table}.${l.column}: not a validation failure: ${(e as Error).message}`);
        }
      }
      return bad;
    }
    const d = raw.dialect;
    const file = d.name as DdlFile;
    for (const [t, c, to, from] of NEW_VALUES) {
      try {
        const r = await raw.query(`UPDATE ${d.table(t)} SET ${d.id(c)} = $1 WHERE ${d.id(c)} = $2`, [to, from]);
        if (!(r.rowCount > 0)) bad.push(`accept ${t}.${c} = ${to}: no row held ${from}`);
      } catch (e) { bad.push(`accept ${t}.${c} = ${to}: refused: ${(e as Error).message}`); }
    }
    const seen = new Set<string>();
    for (const l of generatedSqlLists(file, FORMAT_2_TABLES)) {
      if (seen.has(`${l.table}.${l.column}`)) continue;
      seen.add(`${l.table}.${l.column}`);
      const allowed = checksNaming(file, l.table, l.column);
      try {
        await raw.query(`UPDATE ${d.table(l.table)} SET ${d.id(l.column)} = $1`, [OUTSIDE]);
        bad.push(`refuse ${l.table}.${l.column}: ${OUTSIDE} was accepted (expected one of ${allowed.join(', ')} to refuse it)`);
      } catch (e) {
        const named = violatedConstraint(e);
        if (!named || !allowed.includes(named)) bad.push(`refuse ${l.table}.${l.column}: expected a violation of ${allowed.join(' or ')}, got: ${(e as Error).message}`);
      }
    }
    return bad;
  } finally { await raw.close(); }
}

describe(`the format-2 step on every store (servers named here: ${Object.entries(SERVERS).filter(([, v]) => v).map(([k]) => k).join(', ') || 'none'})`, () => {
  for (const leg of LEGS) {
    const skip = leg.memory ? IN_MEMORY : false;

    legIt(leg, 'a format-1 store: refused at open, listed by the dry run, upgraded to a fresh format-2 schema with every row as it was; a second run finds nothing; the new values are taken, the rest refused', async () => {
      const o = await format1Store(leg);
      const before = await readSchema(o);
      const rowsBefore = await rowHashes(o);
      expect(await readFormat(o)).toMatchObject({ value: 1 });
      // The seed reached every changed table (a vacuous I2 otherwise).
      for (const t of FORMAT_2_TABLES) expect(rowsBefore[`gnl_${t}`], `seed rows in gnl_${t}`).toMatch(/:[1-9]\d*$/);

      // I5 THE GATE: the open refuses format 1, naming `gnl upgrade`, and changes nothing.
      const refusal = await openStore({ ...o, packages: ALL }).then(async (s) => { await s.close(); return undefined; }, (e: unknown) => e);
      expect(refusal).toBeInstanceOf(StoreFormatError);
      expect(String((refusal as Error).message)).toMatch(/format is 1.*reads format 2.*`gnl upgrade`/s);
      expectSame('after the refused open', await readSchema(o), before, 'refused-open', 'format-1');
      expectRows('after the refused open', await rowHashes(o), rowsBefore);
      expect(await readFormat(o)).toMatchObject({ value: 1 });

      // I5 THE DRY RUN: format-2 pending, nothing changed.
      const plan = await upgradeFrom018({ store: o, dryRun: true });
      expect(plan).toMatchObject({ from: '0.19', dryRun: true, steps: [{ step: 'format-2', state: 'pending' }] });
      expect(plan.steps).toHaveLength(1);
      expectSame('after the dry run', await readSchema(o), before, 'dry-run', 'format-1');
      expect(await readFormat(o)).toMatchObject({ value: 1 });

      // THE UPGRADE, every statement recorded.
      const f = faultSeams();
      const report = await upgradeFrom018({ store: withFaults(o, f) });
      expect(report.from).toBe('0.19');
      expect(report.steps).toHaveLength(1);
      expect(report.steps[0]).toMatchObject({ step: 'format-2', state: 'ran', detail: { from: 1, to: 2 } });
      const tables = (report.steps[0]!.detail as { tables: Record<string, string> }).tables;
      expect(tables).toEqual(Object.fromEntries(FORMAT_2_TABLES.map((t) => [t, 'changed'])));
      const format = await readFormat(o);
      expect(format.value).toBe(2);
      if (o.kind === 'mongodb') expect(format.bsonType, 'schema_version is stored as a BSON Long, as format 1 stored it').toBe('Long');
      expect(await stepState(o, 'format-2')).toBe('done');

      // I1 the schema is a fresh format-2 store's.
      const after = await readSchema(o);
      const fresh = await freshSchema(leg, ALL);
      expectSame('the upgraded store against a fresh format-2 store', after, fresh);
      expect([...after.keys()].filter((k) => /format2/.test(k)), 'a reference or aside table left behind').toEqual([]);
      // I2 every row as it was.
      expectRows('the upgrade', await rowHashes(o), rowsBefore, CORRECTED);
      await expectEqualsARecount('the upgrade', o);

      // THE ENGINE'S OWN RISKS, named so a failure says which.
      const texts = f.statements.filter((x) => x.operation === 'upgrade.format-2').map((s) => s.text);
      if (o.kind === 'postgres') {
        const unvalidated = [...after].filter(([k, e]) => k.startsWith('constraint ') && e.def.startsWith('c ') && !e.def.endsWith('validated=true')).map(([k]) => k);
        expect(unvalidated, 'CHECKs left NOT VALID').toEqual([]);
        // A renumbered CHECK (seat_state's: ck3 in format 1, ck5 in format 2) stayed validated: the table was not scanned for it.
        expect(texts.filter((x) => /VALIDATE CONSTRAINT "gnl_tool_calls_ck5"/.test(x)), 'a renumbered CHECK scanned again').toEqual([]);
      }
      if (o.kind === 'mysql' || o.kind === 'mariadb') {
        await logPath(o, texts);
        if (o.kind === 'mariadb') {
          // MariaDB's automatic JSON_VALID checks: present on the twelve tables, equal to a fresh store's, never dropped.
          const json = (r: SchemaReading) => [...r].filter(([k, e]) => k.startsWith('check ') && FORMAT_2_TABLES.includes(e.table.slice(4) as never) && /json_valid/i.test(e.def)).map(([k, e]) => `${k} ${e.def}`).sort();
          expect(json(after).length, 'JSON_VALID checks seen on the changed tables').toBeGreaterThan(0);
          expect(json(after)).toEqual(json(fresh));
          expect(json(before)).toEqual(json(after));
          // Only the CHECKs the schema files name are ever dropped (a JSON column's own is named after the column). The one name
          // that never exists on a server, `gnl_format2_probe`, is the step's own probe of the ALTER right (it is always refused).
          expect(texts.flatMap((x) => [...x.matchAll(/DROP CONSTRAINT `([^`]+)`/g)].map((m) => m[1]!)).filter((n) => n !== 'gnl_format2_probe' && !/^gnl_[a-z_]+_ck\d+(_f2)?$/.test(n)), 'a CHECK of the server dropped').toEqual([]);
        }
      }
      if (o.kind === 'mongodb') {
        // The validator read back is the generated one, number types and key order included.
        const { EJSON } = (createRequire(import.meta.url)('mongodb') as { BSON: { EJSON: { stringify(v: unknown, o: { relaxed: boolean }): string } } }).BSON;
        for (const b of readMongoSchema().filter((x) => (FORMAT_2_TABLES as readonly string[]).includes(x.table))) {
          const c = b.ops.find((x) => x.op === 'createCollection')!;
          if (c.op !== 'createCollection') continue;
          expect(after.get(`validator gnl_${b.table}`)?.def, `the validator of gnl_${b.table} as the server returns it`).toBe(EJSON.stringify(c.options.validator, { relaxed: false }));
        }
        // (The step also reads the account's rights with `connectionStatus`, a db.command too: count the collMod commands only.)
        expect(f.statements.filter((x) => x.operation === 'upgrade.format-2').filter(isCollMod), 'one collMod per changed collection').toHaveLength(FORMAT_2_TABLES.length);
      }

      // A SECOND RUN finds nothing: the dry run and the upgrade list nothing, and the step itself, run directly, only
      // reads (no reference table, no step row).
      await expectNothingLeft(o);
      const steps = await stepRow(o);
      const f2 = faultSeams();
      const raw = await openEngine(withFaults(o, f2));
      try {
        const again = await upgradeToFormat2(raw, raw.family === 'mongo' ? mongoSchemaOps(raw) : sqlSchemaOps(raw));
        expect(again).toEqual({ from: 2, to: 2, tables: Object.fromEntries(FORMAT_2_TABLES.map((t) => [t, 'same'])) });
      } finally { await raw.close(); }
      const reads = o.kind === 'mongodb' ? /\.(listCollections|findOne|find|aggregate)$/ : /^\s*SELECT\b/i;
      expect(f2.statements.length).toBeGreaterThan(0);
      expect(f2.statements.map((x) => x.text).filter((x) => !reads.test(x)), 'statements other than reads in a run with nothing to do').toEqual([]);
      expect(await stepRow(o), 'the step row').toEqual(steps);
      expectSame('after the second run', await readSchema(o), after, 'second-run', 'first-run');
      expect(await readFormat(o)).toMatchObject({ value: 2 });

      // The upgraded store opens.
      const s = await openStore({ ...o, packages: ALL });
      await s.close();

      // I7 the new values taken, a value outside each list refused.
      expect(await acceptsAndRefuses(o)).toEqual([]);
    }, skip, T(leg, 120_000, 900_000));

    legIt(leg, 'a kill at every statement of the step (thrown before it is sent, and after it ran), then the same call: the end of one uninterrupted call', async () => {
      const make = () => format1Store(leg, { tables: STEP_TABLES });
      const clean = await make();
      // What format 1 had: no state a kill leaves may hold fewer CHECKs on a table.
      const had = checkCounts(await readSchema(clean));
      if (clean.kind !== 'mongodb') expect(Object.keys(had).length).toBeGreaterThan(0);
      const f0 = faultSeams();
      await upgradeFrom018({ store: withFaults(clean, f0) });
      const sent = f0.statements.filter((x) => x.operation === 'upgrade.format-2');
      expect(sent.length).toBeGreaterThan(FORMAT_2_TABLES.length);
      await logPath(clean, sent.map((x) => x.text));
      const want = { schema: await readSchema(clean), rows: await rowHashes(clean) };
      expect(await readFormat(clean)).toMatchObject({ value: 2 });
      const bad: string[] = [];
      for (const kind of ['throw', 'throw-after'] as const) {
        for (let k = 1; k <= sent.length; k++) {
          const at = `${kind} at statement ${k}/${sent.length} (${sent[k - 1]!.text.replace(/\s+/g, ' ').slice(0, 100)})`;
          const o = await make();
          const f = faultSeams([{ operation: 'upgrade.format-2', statement: k, mode: { kind } as FaultMode }]);
          const threw = await upgradeFrom018({ store: withFaults(o, f) }).then(() => false, () => true);
          // The statements whose failure the step swallows on purpose (src/store/upgrade/format-2.ts), named one by one: each is a
          // hint or a clean-up that cannot change what the step does. A kill there does not fail the call, and the call that did
          // not fail must end where the uninterrupted one ended. Every other statement's kill fails the call.
          const tolerated = toleratedKill(sent, k - 1);
          if (!threw && !tolerated) { bad.push(`${at}: the call did not fail`); continue; }
          if (threw && tolerated) { bad.push(`${at}: a failed ${tolerated} failed the call`); continue; }
          if (o.kind !== 'mongodb') {
            const now = checkCounts(await readSchema(o));
            const fewer = Object.keys(had).filter((t) => (now[t] ?? 0) < had[t]!).map((t) => `${t} ${now[t] ?? 0} of ${had[t]}`);
            if (fewer.length) bad.push(`${at}: fewer CHECKs than format 1 had after the kill: ${fewer.join(', ')}`);
          }
          // A tolerated kill: the call that went through is the one compared. Any other: the same call again, then compared.
          if (!tolerated) {
            try {
              await upgradeFrom018({ store: o });
            } catch (e) { bad.push(`${at}: the call again failed: ${(e as Error).message}`); continue; }
          }
          const d = schemaDiff(await readSchema(o), want.schema, tolerated ? 'the call that did not fail' : 'resumed', 'uninterrupted');
          if (d.length) bad.push(`${at}: schema\n  ${d.slice(0, 6).join('\n  ')}`);
          const rows = await rowHashes(o);
          const changed = Object.keys(want.rows).filter((t) => rows[t] !== want.rows[t]);
          if (changed.length || Object.keys(rows).length !== Object.keys(want.rows).length) bad.push(`${at}: rows differ in ${changed.join(', ')}`);
          const fmt = await readFormat(o);
          if (fmt.value !== 2) bad.push(`${at}: schema_version ${fmt.value}`);
          if ((await stepState(o, 'format-2')) !== 'done') bad.push(`${at}: the step's record is not done`);
          // A SQLite cell's file goes now (hundreds of them would otherwise wait for the file's end in the temp directory).
          if (o.kind === 'sqlite') rmSync(dirname(o.path), { recursive: true, force: true });
        }
      }
      expect(bad, `${bad.length} of ${2 * sent.length} kills did not resume to the uninterrupted end:\n${bad.join('\n')}`).toEqual([]);
    }, skip, T(leg, 600_000, 3_600_000));

    legIt(leg, 'a value outside a new list stops the step before anything changes, naming the table, the column, the values and their counts', async () => {
      const o = await optionsOf(leg);
      await buildFormat1(o);
      await seedFormat1(o, [
        ['counters', { namespace: 'bogus', value: 7 }], ['counters', { namespace: 'bogus', value: 8 }],
        ['org_run_counts', { status: 'total', org_id: 'o', shard: 99 }],
        ['tool_calls', { source_claim_kind: 'idem', source_scope_kind: 'nowhere' }],
        ['run_tombstones', { digest_alg: 'md5' }],
      ]);
      const before = await readSchema(o);
      const rows = await rowHashes(o);
      const err = await upgradeFrom018({ store: o }).then(() => undefined, (e: unknown) => e);
      expect(err).toBeInstanceOf(UpgradeFailedFrom018Error);
      const cause = (err as Error).cause;
      expect(cause).toBeInstanceOf(Format2RowsRefusedError);
      // In the order the step reads the new lists.
      const order = FORMAT_2_NEW_LISTS.map(([t, c]) => `${t}.${c}`);
      const found = [...(cause as Format2RowsRefusedError).found].sort((a, b) => order.indexOf(`${a.table}.${a.column}`) - order.indexOf(`${b.table}.${b.column}`));
      expect(found).toEqual([
        { table: 'tool_calls', column: 'source_scope_kind', values: [{ value: 'nowhere', rows: 1 }] },
        { table: 'org_run_counts', column: 'status', values: [{ value: 'total', rows: 1 }] },
        { table: 'run_tombstones', column: 'digest_alg', values: [{ value: 'md5', rows: 1 }] },
        { table: 'counters', column: 'namespace', values: [{ value: 'bogus', rows: 2 }] },
      ]);
      const message = (err as Error).message;
      for (const m of ['gnl_counters.namespace holds "bogus" (2 rows)', 'gnl_org_run_counts.status holds "total" (1 row)', 'gnl_tool_calls.source_scope_kind holds "nowhere" (1 row)', 'gnl_run_tombstones.digest_alg holds "md5" (1 row)', 'No row was changed or removed']) {
        expect(message).toContain(m);
      }
      expectSame('after the refused step', await readSchema(o), before, 'refused', 'format-1');
      expectRows('after the refused step', await rowHashes(o), rows);
      expect(await readFormat(o)).toMatchObject({ value: 1 });
      expect(await stepState(o, 'format-2')).toBe('failed');
      // Still due, and still refused at open.
      expect(await upgradeFrom018({ store: o, dryRun: true })).toMatchObject({ from: '0.19', steps: [{ step: 'format-2', state: 'pending' }] });
      await expect(openStore({ ...o, packages: ALL })).rejects.toBeInstanceOf(StoreFormatError);
    }, skip, T(leg, 60_000, 300_000));

    legIt(leg, 'a 0.18 store is upgraded to format 2: the step records the build, the schema is a fresh format-2 store\'s', async () => {
      const o = await optionsOf(leg);
      const old = await legacy018();
      const s = await storageOn(old, o);
      try {
        const j = old.toJournal(s.runs) as unknown as { put(k: string, v: unknown): Promise<void> };
        await j.put('r-1:input', stampFormat({ prompt: 'p' }));
        await j.put('r-1:model:0', { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
      } finally { await s.close?.(); }
      const plan = await upgradeFrom018({ store: o, dryRun: true });
      expect(plan.from).toBe('0.18');
      expect(plan.steps.find((x) => x.step === 'format-2')).toEqual({ step: 'format-2', state: 'pending' });
      const report = await upgradeFrom018({ store: { ...o, packages: ALL } });
      expect(report.from).toBe('0.18');
      expect(report.steps.find((x) => x.step === 'format-2')).toMatchObject({ step: 'format-2', state: 'ran', detail: { to: 2, built: true } });
      expect(await readFormat(o)).toMatchObject({ value: 2 });
      const keep = generatedTables(o);
      const after = await readSchema(o);
      expectSame('the upgraded 0.18 store against a fresh format-2 store', only(after, (t) => keep.has(t)), only(await freshSchema(leg, ALL), (t) => keep.has(t)));
      expect([...after.keys()].filter((k) => /format2/.test(k))).toEqual([]);
      const again = await upgradeFrom018({ store: o });
      expect(again.steps.find((x) => x.step === 'format-2')).toEqual({ step: 'format-2', state: 'done' });
    }, skip, T(leg, 120_000, 600_000));

    // THE REPAIR (format-2.ts): a store in format 2, then opened by a 0.19 process with a package it had never installed
    // there: 0.19 creates that package's tables in FORMAT-1 shape, then refuses the store.
    const packageLate = async (o: OpenStoreOptions): Promise<void> => {
      // The 0.19 open with `memory`: its missing tables made from the format-1 file, the format mark first-wins.
      await buildFormat1(o, { packages: ['memory'] });
      await seedFormat1(o, [['message_batches', { kind: 'import', dest_incarnation: 'late', dest_owner_kind: 'staff' }]], false);
    };
    legIt(leg, 'running the upgrade again repairs a package table 0.19 made in format 1 after the upgrade, and keeps its row', async () => {
      const o = await optionsOf(leg);
      await buildFormat1(o, { packages: [] });
      await seedFormat1(o);
      await upgradeFrom018({ store: o });
      const earlier = (await stepRow(o))!;
      expect(earlier).toMatchObject({ state: 'done', attempts: 1 });
      expect(repairedIn(earlier)).toEqual([]);
      await packageLate(o);
      // The state, as stated: format 2 recorded, the table in format-1 shape, one row in it.
      expect(await readFormat(o)).toMatchObject({ value: 2 });
      const fresh = await freshSchema(leg, ['memory']);
      const before = await readSchema(o);
      const rows = await rowHashes(o);
      expect(rows.gnl_message_batches).toMatch(/:1$/);
      const differing = schemaDiff(withoutStatusPosition(before), withoutStatusPosition(fresh));
      expect(differing.length).toBeGreaterThan(0);
      expect(differing.filter((l) => !l.includes('gnl_message_batches')), 'only gnl_message_batches is in another shape').toEqual([]);
      // The dry run lists the step and changes nothing.
      const plan = await upgradeFrom018({ store: o, dryRun: true });
      expect(plan).toMatchObject({ from: '0.19', steps: [{ step: 'format-2', state: 'pending' }] });
      expectSame('after the dry run', await readSchema(o), before, 'dry-run', 'before');
      // The repair: that table alone.
      const report = await upgradeFrom018({ store: o });
      expect(report.from).toBe('0.19');
      expect(report.steps).toMatchObject([{ step: 'format-2', state: 'ran', detail: { from: 2, to: 2 } }]);
      // Its trace, on a row that already said done: one more failed (as it began) and one more done, the table named.
      expect(await stepRow(o)).toMatchObject({ state: 'done', attempts: earlier.attempts + 2, lastError: expect.stringContaining('a repair of message_batches began') });
      expect(repairedIn(await stepRow(o))).toEqual(['message_batches']);
      const outcome = (report.steps[0]!.detail as { tables: Record<string, string> }).tables;
      expect(outcome).toEqual(Object.fromEntries(FORMAT_2_TABLES.map((t) => [t, t === 'message_batches' ? 'changed' : t === 'triggers' ? 'absent' : 'same'])));
      expectSame('the repaired store against a fresh format-2 store', await readSchema(o), fresh);
      expectRows('the repair', await rowHashes(o), rows);
      expect(await readFormat(o)).toMatchObject({ value: 2 });
      await expectNothingLeft(o);
    }, skip, T(leg, 60_000, 600_000));

    // A store CREATED in format 2 has no `format-2` row; one brought there has a `done` one.
    const lateStore = async (row: 'no row' | 'done row'): Promise<OpenStoreOptions> => {
      const o = await optionsOf(leg);
      if (row === 'no row') await (await openStore({ ...o, packages: [] })).close();
      else { await buildFormat1(o, { packages: [] }); await upgradeFrom018({ store: o }); }
      expect(await stepState(o, 'format-2')).toBe(row === 'no row' ? undefined : 'done');
      await packageLate(o);
      return o;
    };
    /**
     * A repair killed at a statement. `dead`: the process died there, so the upgrade's own note of the failure is not
     * written either (its transaction fails too) and the row is what the repair itself had written.
     */
    const killRepair = async (o: OpenStoreOptions, statement: number, kind: 'throw' | 'throw-after', dead: boolean): Promise<void> => {
      const f = faultSeams([{ operation: 'upgrade.format-2', statement, mode: { kind } }, ...(dead ? [{ operation: 'tx:recordStepEnd', statement: 1, mode: { kind: 'throw' } } as const] : [])]);
      const err = await upgradeFrom018({ store: withFaults(o, f) }).then(() => undefined, (e: unknown) => e);
      expect((err as Error | undefined)?.cause, `${kind} at ${statement}`).toBeInstanceOf(InjectedFault);
      expect(f.statements.filter((x) => x.fault).length, 'the faults that fired').toBe(dead ? 2 : 1);
    };
    /** What a killed repair must leave, then its end after ONE more upgrade. */
    const resumed = async (o: OpenStoreOptions, at: string, late: SchemaReading, fresh: SchemaReading, rows: Record<string, string>): Promise<void> => {
      if (schemaDiff(await readSchema(o), late).length) expect(await stepRow(o), `${at}: a table changed, the row must say the repair did not end`).toMatchObject({ state: 'failed' });
      await upgradeFrom018({ store: o });
      expectSame(`${at}: resumed`, await readSchema(o), fresh, 'resumed');
      expectRows(at, await rowHashes(o), rows);
      expect(await stepRow(o), at).toMatchObject({ state: 'done' });
      expect(repairedIn(await stepRow(o)), at).toEqual(['message_batches']);
      await expectNothingLeft(o);
    };

    legIt(leg, 'a repair on a store with no row for the step names the table; killed after it changed the table, or as it records its end, the next upgrade settles it', async () => {
      const o = await lateStore('no row');
      const late = await readSchema(o);
      const fresh = await freshSchema(leg, ['memory']);
      const f0 = faultSeams();
      await upgradeFrom018({ store: withFaults(o, f0) });
      expect(await stepRow(o)).toMatchObject({ state: 'done', attempts: 2, lastError: expect.stringContaining('a repair of message_batches began') });
      expect(repairedIn(await stepRow(o))).toEqual(['message_batches']);
      const sent = f0.statements.filter((x) => x.operation === 'upgrade.format-2');
      // The last statement that changed the table itself (its catalog, or the collMod), and the last of the final record.
      const change = sent.filter((x) => /^(ALTER TABLE|DROP TABLE main)/.test(x.text) && /gnl_(format2_)?message_batches\b/.test(x.text) || isCollMod(x)).at(-1)!;
      const record = sent.filter((x) => x.tables.includes('schema_migrations')).at(-1)!;
      expect(record.n).toBeGreaterThan(change.n);
      for (const [x, kind] of [[change, 'throw-after'], [record, 'throw']] as const) {
        const p = await lateStore('no row');
        const held = await rowHashes(p);
        await killRepair(p, x.n, kind, true);
        await resumed(p, `${kind} at ${x.n} (${x.text.slice(0, 80)})`, late, fresh, held);
      }
    }, skip, T(leg, 60_000, 900_000));

    if (leg.name === 'sqlite-file') {
      it(`${leg.name}: a repair killed at every statement ends, after one more upgrade, with the row done and nothing pending`, async () => {
        const fresh = await freshSchema(leg, ['memory']);
        for (const row of ['no row', 'done row'] as const) {
          const src = await lateStore(row) as Extract<OpenStoreOptions, { kind: 'sqlite' }>;
          const late = await readSchema(src);
          const rows = await rowHashes(src);
          const clone = async () => { const c = await optionsOf(leg) as typeof src; copyFileSync(src.path, c.path); return c; };
          const f0 = faultSeams();
          await upgradeFrom018({ store: withFaults(await clone(), f0) });
          const n = f0.statements.filter((x) => x.operation === 'upgrade.format-2').length;
          expect(n).toBeGreaterThan(FORMAT_2_TABLES.length);
          for (const dead of [true, false]) for (const kind of ['throw', 'throw-after'] as const) for (let k = 1; k <= n; k++) {
            const o = await clone();
            await killRepair(o, k, kind, dead);
            await resumed(o, `${row}, ${dead ? 'process dead' : 'failure noted'}, ${kind} at ${k}/${n}`, late, fresh, rows);
            rmSync(dirname(o.path), { recursive: true, force: true });
          }
        }
      }, 600_000);
    }

    legIt(leg, 'an open refused for the format creates nothing for a package the store lacks; a new store opens, and opens again', async () => {
      const o = await optionsOf(leg);
      await buildFormat1(o, { packages: [] });
      const before = await readSchema(o);
      const refused = await openStore({ ...o, packages: ALL }).then(async (s) => { await s.close(); return undefined; }, (e: unknown) => e);
      expect(refused).toBeInstanceOf(StoreFormatError);
      expectSame('after the refused open', await readSchema(o), before, 'refused-open', 'format-1');
      expect(await readFormat(o)).toMatchObject({ value: 1 });
      const n = await optionsOf(leg);
      await (await openStore({ ...n, packages: ALL })).close();
      expect(await readFormat(n)).toMatchObject({ value: 2 });
      const raw = await openEngine(n);
      try { expect((await tablesOf(raw)).length).toBe(generatedTables(n).size); } finally { await raw.close(); }
      await (await openStore({ ...n, packages: ALL })).close();
      await expectNothingLeft(n);
    }, skip, T(leg, 60_000, 300_000));

    // A value outside a CHANGED list (runs.wf_status had one in format 1): in the store only by a write made with the checks
    // off, or by one the server never checked. The step must stop at it and name it; the row corrected, it completes.
    interface BadValue { readonly err: unknown; readonly format: number | undefined }
    const badValueInAChangedList = async (): Promise<BadValue> => {
      const o = await format1Store(leg);
      await writeUnchecked(o);
      const rows = await rowHashes(o);
      const before = await readSchema(o);
      const f = faultSeams();
      const err = await upgradeFrom018({ store: withFaults(o, f) }).then(() => undefined, (e: unknown) => e);
      expectRows('the stopped step', await rowHashes(o), rows);
      // MongoDB reads every list before the first collMod (which checks no document): no validator has changed. A SQL
      // engine meets the row at its table, the tables before it already in format 2.
      if (leg.name === 'mongodb') {
        expectSame('the stopped step', await readSchema(o), before, 'stopped', 'format-1');
        expect(f.statements.filter(isCollMod), 'collMod sent before the refusal').toEqual([]);
        expect(String((err as Error | undefined)?.message)).toContain('stopped before changing anything');
      }
      const format = (await readFormat(o)).value;
      const raw = await openEngine(o);
      try {
        if (raw.family === 'mongo') await raw.db.collection('gnl_runs').updateOne({ wf_status: UNCHECKED }, { $set: { wf_status: 'forked' } });
        else expect((await raw.query(`UPDATE ${raw.dialect.table('runs')} SET wf_status = $1 WHERE wf_status = $2`, ['forked', UNCHECKED])).rowCount).toBe(1);
      } finally { await raw.close(); }
      await upgradeFrom018({ store: o });
      expectSame('the row corrected and the upgrade run again, against a fresh store', await readSchema(o), await freshSchema(leg, ALL));
      expect(await readFormat(o)).toMatchObject({ value: 2 });
      return { err, format };
    };
    const expectNamed = (r: BadValue): void => {
      expect(r.err).toBeInstanceOf(UpgradeFailedFrom018Error);
      const cause = (r.err as Error).cause;
      expect(cause, String((cause as Error | undefined)?.message)).toBeInstanceOf(Format2RowsRefusedError);
      expect((r.err as Error).message).toContain(`gnl_runs.wf_status holds "${UNCHECKED}" (1 row)`);
      expect((cause as Format2RowsRefusedError).found).toEqual([{ table: 'runs', column: 'wf_status', values: [{ value: UNCHECKED, rows: 1 }] }]);
      expect(r.format).toBe(1);
    };
    const bad = 'a value outside a changed list, written with the checks off, stops the step and is named; the row corrected, the step completes';
    legIt(leg, bad, async () => expectNamed(await badValueInAChangedList()), skip, T(leg, 60_000, 600_000));
  }
});

const UNCHECKED = 'zz-unchecked';
/** One run's `wf_status` set to a value format 1's own list refuses, each engine by its way past the check. */
async function writeUnchecked(o: OpenStoreOptions): Promise<void> {
  const raw = await openEngine(o);
  try {
    if (raw.family === 'mongo') {
      const r = await raw.db.collection('gnl_runs').updateOne({ wf_status: 'forked' }, { $set: { wf_status: UNCHECKED } }, { bypassDocumentValidation: true });
      expect(r.modifiedCount).toBe(1);
      return;
    }
    const d = raw.dialect;
    const create = format1Sql(d.name as DdlFile).tables.find((b) => b.table === 'runs')!.statements.find((s) => s.kind === 'table')!.sql;
    const [, ck, expr] = /^  CONSTRAINT ["`]([a-z0-9_]+)["`] CHECK \((wf_status IS NULL OR .*)\),?$/m.exec(create)!;
    const write = (q: typeof raw.query) => q(`UPDATE ${d.table('runs')} SET wf_status = $1 WHERE wf_status = $2`, [UNCHECKED, 'forked']);
    let n = 0;
    switch (d.name) {
      case 'sqlite':
        await raw.query('PRAGMA ignore_check_constraints = ON');
        n = (await write(raw.query)).rowCount;
        break;
      // The same CHECK, put back without the scan of the rows already there.
      case 'postgres':
        await raw.query(`ALTER TABLE "gnl_runs" DROP CONSTRAINT "${ck}"`);
        n = (await write(raw.query)).rowCount;
        await raw.query(`ALTER TABLE "gnl_runs" ADD CONSTRAINT "${ck}" CHECK (${expr}) NOT VALID`);
        break;
      case 'mysql':
        await raw.query(`ALTER TABLE \`gnl_runs\` ALTER CHECK \`${ck}\` NOT ENFORCED`);
        n = (await write(raw.query)).rowCount;
        break;
      // A session variable: the write on the connection it is set on.
      case 'mariadb':
        await raw.schemaSession(async (q) => {
          await q('SET SESSION check_constraint_checks = OFF');
          try { n = (await write(q)).rowCount; } finally { await q('SET SESSION check_constraint_checks = ON'); }
        });
        break;
    }
    expect(n).toBe(1);
  } finally { await raw.close(); }
}

describe('the format-2 step on SQLite: what the operator added to the file or the connection', () => {
  const sqlite = LEGS.find((l) => l.name === 'sqlite-file')!;
  /** The store on one connection (TEMP objects live on it), the step run on that same connection. */
  const withStore = async (fn: (raw: SqlEngine, o: OpenStoreOptions) => Promise<void>): Promise<void> => {
    const o = await format1Store(sqlite);
    const raw = await openEngine(o) as SqlEngine;
    try { await fn(raw, o); } finally { await raw.close(); }
  };
  const run = (raw: SqlEngine) => upgradeToFormat2(raw, sqlSchemaOps(raw));

  it('views, triggers, TEMP ones and an extra index survive with their text, do not fire during the copy, and work after', () => withStore(async (raw) => {
    const q = raw.query;
    for (const s of [
      'CREATE INDEX my_own ON gnl_counters (updated_at)', 'CREATE UNIQUE INDEX my_partial ON gnl_runs (run_id) WHERE wf_status IS NOT NULL', 'CREATE TABLE seen (what TEXT)',
      'CREATE VIEW v1 AS SELECT org_id, value FROM gnl_counters', 'CREATE VIEW v2 AS SELECT org_id FROM v1',
      `CREATE TRIGGER t_on AFTER INSERT ON [gnl_counters] BEGIN INSERT INTO seen VALUES ('on'); END`,
      `CREATE TRIGGER t_view INSTEAD OF INSERT ON v1 BEGIN INSERT INTO seen VALUES ('view'); END`,
      `CREATE TRIGGER t_other AFTER INSERT ON gnl_organizations BEGIN INSERT INTO seen SELECT 'other ' || count(*) FROM gnl_counters; END`,
      'CREATE TEMP TABLE temp_seen (what TEXT)',
      `CREATE TEMP TRIGGER "odd ""name" AFTER INSERT ON main.gnl_counters BEGIN INSERT INTO temp_seen VALUES ('temp on'); END`,
      `CREATE TEMP TRIGGER temp_other AFTER INSERT ON main."gnl_organizations" BEGIN INSERT INTO temp_seen SELECT 'temp other ' || count(*) FROM main.gnl_runs; END`,
      'CREATE TEMP VIEW temp_view AS SELECT count(*) AS c FROM gnl_counters',
    ]) await q(s);
    const mine = `name IN ('my_own', 'my_partial', 'v1', 'v2', 't_on', 't_view', 't_other', 'seen', 'temp_seen', 'odd "name', 'temp_other', 'temp_view')`;
    const objects = async () => [
      ...(await q(`SELECT type, name, sql FROM main.sqlite_master WHERE ${mine} ORDER BY name`)).rows, ...(await q(`SELECT type, name, sql FROM temp.sqlite_master WHERE ${mine} ORDER BY name`)).rows,
    ].map((r) => ({ ...r }));
    const before = await objects();
    expect(before).toHaveLength(12);
    const counters = Number((await q('SELECT count(*) AS n FROM gnl_counters')).rows[0]!.n);
    const runs = Number((await q('SELECT count(*) AS n FROM gnl_runs')).rows[0]!.n);
    expect(Object.values((await run(raw)).tables)).toEqual(FORMAT_2_TABLES.map(() => 'changed'));
    expect(await objects()).toEqual(before);
    const seen = async (t: string) => (await q(`SELECT what FROM ${t} ORDER BY rowid`)).rows.map((r) => r.what);
    expect([await seen('seen'), await seen('temp_seen')], 'fired during the step').toEqual([[], []]);
    await q(`INSERT INTO gnl_counters (org_id, namespace, key_hash, field_hash, counter_key, field, value, updated_at) VALUES ('after', 'user', zeroblob(32), zeroblob(32), 'k', 'f', 1.0, 1)`);
    await q(`INSERT INTO gnl_organizations (org_id, status, created_at) VALUES ('after', 'active', 1)`);
    await q(`INSERT INTO v1 VALUES ('after', 1.0)`);
    expect(await seen('seen')).toEqual(['on', `other ${counters + 1}`, 'view']);
    expect(await seen('temp_seen')).toEqual(['temp on', `temp other ${runs}`]);
    expect(Number((await q('SELECT c FROM temp_view')).rows[0]!.c)).toBe(counters + 1);
    expect(Number((await q('SELECT count(*) AS n FROM v2')).rows[0]!.n)).toBe(counters + 1);
    // INDEXED BY is an error when the index is not there or cannot serve the search.
    expect(Number((await q('SELECT count(*) AS n FROM gnl_counters INDEXED BY my_own WHERE updated_at = 1')).rows[0]!.n)).toBeGreaterThan(0);
  }));

  for (const [what, make, says] of [
    ['a foreign key of another table to a changed one', 'CREATE TABLE child (a TEXT, b TEXT, FOREIGN KEY (a, b) REFERENCES GNL_RUNS (org_id, run_id))', /a foreign key of the table child names gnl_runs/],
    ['a TEMP table hiding a changed one', 'CREATE TEMP TABLE gnl_counters (x)', /a TEMP table gnl_counters hides the store's/],
  ] as const) {
    it(`${what} is refused before anything changes`, () => withStore(async (raw, o) => {
      await raw.query(make);
      const before = await readSchema(o);
      const rows = await rowHashes(o);
      await expect(run(raw)).rejects.toThrow(says);
      expectSame('after the refusal', await readSchema(o), before, 'refused', 'format-1');
      expectRows('after the refusal', await rowHashes(o), rows);
      expect(await readFormat(o)).toMatchObject({ value: 1 });
      expect(await stepState(o, 'format-2')).toBeUndefined();
    }));
  }

  it('a kill at every statement of a rebuild around views and triggers leaves them all, and the next call completes', async () => {
    const objects = ['CREATE VIEW v1 AS SELECT org_id FROM gnl_counters', 'CREATE TRIGGER t_on AFTER INSERT ON gnl_counters BEGIN DELETE FROM gnl_store_facts WHERE 0; END', 'CREATE INDEX my_own ON gnl_counters (updated_at)'];
    const make = async () => {
      const o = await format1Store(sqlite, { tables: ['counters', 'store_facts', 'schema_migrations'] });
      const raw = await openEngine(o) as SqlEngine;
      try { for (const s of objects) await raw.query(s); } finally { await raw.close(); }
      return o;
    };
    const clean = await make();
    const f0 = faultSeams();
    await upgradeFrom018({ store: withFaults(clean, f0) });
    const want = await readSchema(clean);
    for (const k of ['view v1', 'trigger t_on', 'index my_own']) expect(want.has(k), k).toBe(true);
    const n = f0.statements.filter((x) => x.operation === 'upgrade.format-2').length;
    for (const kind of ['throw', 'throw-after'] as const) {
      for (let k = 1; k <= n; k++) {
        const o = await make();
        await expect(upgradeFrom018({ store: withFaults(o, faultSeams([{ operation: 'upgrade.format-2', statement: k, mode: { kind } }])) }), `${kind} at ${k}`).rejects.toBeInstanceOf(UpgradeFailedFrom018Error);
        const after = await readSchema(o);
        for (const x of ['view v1', 'trigger t_on', 'index my_own']) expect(after.get(x), `${x} after ${kind} at ${k}`).toEqual(want.get(x));
        await upgradeFrom018({ store: o });
        expectSame(`${kind} at ${k}`, await readSchema(o), want, 'resumed', 'uninterrupted');
      }
    }
  }, 120_000);
});

// THE SEED ITSELF ON MONGODB, with no server: each document against the validator it will meet, so a server run meets the
// step and not the seed.
describe('the format-1 documents of the MongoDB leg', () => {
  const optionsIn = (blocks: ReadonlyArray<{ table: string; ops: ReadonlyArray<{ op: string; options: Record<string, unknown> }> }>, t: string) => blocks.find((b) => b.table === t)!.ops.find((x) => x.op === 'createCollection')!.options;
  it('every seed row is a document its format-1 validator takes, and format 2\'s; each of the twelve collections has one', () => {
    let seq = 1000;
    const next = () => ++seq;
    const seeded = new Set<string>();
    for (const [t, over] of SEEDS) {
      const doc = mongoDoc(optionsIn(format1Mongo(), t), over, next);
      expect(validatorRefusals(optionsIn(format1Mongo(), t), doc), `${t} ${JSON.stringify(over)}`).toEqual([]);
      expect(validatorRefusals(optionsIn(readMongoSchema(), t), doc), `format 2: ${t} ${JSON.stringify(over)}`).toEqual([]);
      seeded.add(t);
    }
    expect([...FORMAT_2_TABLES, 'organizations', 'threads'].filter((t) => !seeded.has(t))).toEqual([]);
  });
  it('the check itself refuses a missing field, a wrong type and an unlisted value', () => {
    const o = optionsIn(format1Mongo(), 'triggers');
    const doc = mongoDoc(o, { status: 'pending', kind: 'at' }, () => 1);
    expect(validatorRefusals(o, { ...doc, input: undefined, status: 'x', org_id: 5 }).sort()).toEqual(['input: required, absent', 'org_id: a int, not string', 'status: x is not listed']);
  });
});

/** The PUBLISHED 0.18 storage class of the engine over the database `o` names (as run-marks.test.ts opens it). */
async function storageOn(old: Awaited<ReturnType<typeof legacy018>>, o: OpenStoreOptions): Promise<any> {
  let s: any;
  switch (o.kind) {
    case 'sqlite': s = new old.SqliteStorage(o.path); break;
    case 'postgres': s = new ((await old.load('durable', 'postgres-storage.js')).PostgresStorage)({ connectionString: o.connectionString }); break;
    case 'mysql':
    case 'mariadb': s = new ((await old.load('durable', 'mysql-storage.js')).MysqlStorage)({ connectionString: o.connectionString }); break;
    case 'mongodb': s = new ((await old.load('durable', 'mongo-storage.js')).MongoStorage)({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) }); break;
  }
  await s.init?.();
  return s;
}
