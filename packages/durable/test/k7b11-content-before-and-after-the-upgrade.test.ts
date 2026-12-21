// K-7b ruling B70 — no behaviour change and no new mismatch after an upgrade:
//   (a) the agent-run fingerprint is EXACTLY the base formula on exactly what the base hashed ("null = absent", B58,
//       decides only whether a request carries content; it does not change the hash);
//   (b) no copy of the caller's content: what reaches the model and what is recorded is byte-for-byte the base's.
// Shapes (test/k7b11/content-defs.ts): `prompt: null` beside messages, `messages: null` beside a prompt, both nulls,
// and a class instance with `toJSON` inside the content. Fixture: runs started by the base code (2cf7b992,
// test/k7b11/make-base-content.ts) plus, for a fresh run of each shape on the base, the model's input and the record.
// Tip 34dd0ea1 (verifier finding 3): the resend warns / is refused under strict; the model gets a prototype-less copy.
import { describe, it, expect, afterEach, beforeEach, afterAll } from 'vitest';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InMemoryStorage, toJournal } from '../src/index.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { runDurable } from '../src/run.js';
import { captureWarnings, type Captured } from './k7b2/warnings.js';
import { SHAPES, seeingModel } from './k7b11/content-defs.js';
import { frozenRequestOf, runOwnerOf } from '../src/run-identity.js';
import { TEST_KEY } from './store/harness.js';

const FIX = fileURLToPath(new URL('./k7b11/fixtures/', import.meta.url));
const EXPECTED = JSON.parse(readFileSync(join(FIX, 'base-content-2cf7b992.json'), 'utf8')).expected as Record<string, { model: Record<string, string>; record: string }>;
let w: Captured;
const ends: Array<() => unknown> = [];
const dirs: string[] = [];
beforeEach(() => { w = captureWarnings(); });
afterEach(async () => { w.restore(); for (const e of ends.splice(0).reverse()) await e(); });
afterAll(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
// PL135: the fixture is a 0.18 file; the runs the base started are served as a process of this version serves them: the file
// is refused until `upgrade()`, which moves them onto the store (under the key the upgrade used).
async function baseStore() {
  const d = mkdtempSync(join(tmpdir(), 'k7b11-content-')); dirs.push(d);
  const f = join(d, 'c.db'); copyFileSync(join(FIX, 'base-content-2cf7b992.db'), f);
  const was = process.env.GNL_HMAC_KEY;
  process.env.GNL_HMAC_KEY = TEST_KEY;
  const s = new SqliteStorage(f);
  ends.push(async () => { await s.close(); if (was === undefined) delete process.env.GNL_HMAC_KEY; else process.env.GNL_HMAC_KEY = was; });
  await s.upgrade();
  return toJournal(s.runs);
}

/**
 * What a run's `:input` record held (PL135: the store's frozen request and the run's row): the request's content, the
 * owner kind, the fingerprint (hex) and the origin, in the order the base wrote them. The record's `_v` stamp is not
 * kept: the 0.18 record format no longer exists (kararlar-ek.md PL79a, PL98c: `_v` dropped).
 */
async function storedRecordOf(j: object, id: string): Promise<string> {
  const f = await frozenRequestOf(j, id);
  if (!f?.input) return 'undefined';
  const o = await runOwnerOf(j as never, id);
  return JSON.stringify({ ...f.input, ownerKind: o.state === 'owned' ? o.owner.kind : o.state, hash: f.inputHash?.toString('hex'), origin: f.origin });
}
/** The base's expected record without its `_v` stamp (PL98c). */
const withoutStamp = (rec: string): string => { const { _v: _gone, ...rest } = JSON.parse(rec) as Record<string, unknown>; return JSON.stringify(rest); };

describe('K-7b B70 (a): a run the base started, resent identically after the upgrade', () => {
  for (const [name, shape] of Object.entries(SHAPES)) for (const strict of [false, true]) {
    it(`${name} [${strict ? 'strictInput' : 'default'}]: no warning, not refused`, async () => {
      const j = await baseStore(); const { model } = seeingModel(); const id = `base-${name}`;
      expect((await frozenRequestOf(j, id))?.hasInput, 'precondition: the run the base started is on the upgraded store').toBe(true);
      const r = await runDurable({ journal: j, model, runId: id, ...shape(), ...(strict ? { strictInput: true } : {}) } as never).then((x: any) => ({ ok: true, text: x.text }), (e: any) => ({ ok: false, err: e?.name }));
      expect(r, 'B70: the same request is not a mismatch after the upgrade').toMatchObject({ ok: true });
      expect(w.about(id), 'B70/B3: an old record does not start warning').toEqual([]);
    });
  }
});

describe('K-7b B70 (b): what reaches the model and what is recorded is the base\'s, byte for byte', () => {
  for (const [name, shape] of Object.entries(SHAPES)) {
    it(`${name}: a fresh run — the model's input and the recorded :input equal the base's`, async () => {
      const j = toJournal(new InMemoryStorage().runs); const sm = seeingModel(); const id = `fresh-${name}`;
      await runDurable({ journal: j, model: sm.model, runId: id, ...shape() } as never);
      const exp = EXPECTED[name]!;
      expect(sm.seen, 'B70 (b): the model is given what the base gives (the caller\'s own object, not a copy)').toEqual(exp.model);
      // The fingerprint is part of the record: it must be the base formula's.
      expect(await storedRecordOf(j, id), 'B70 (b): the record is the base\'s').toBe(withoutStamp(exp.record));
    });
  }
});
