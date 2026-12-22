// K3 decision item 2 asked whether the crash ladder's "it MAY have already run" question could be answered with the
// PROVIDER's own id (`approvals: { call_0: true }`). Since K-1 that question is the outcome question, which no
// approval answers, under any id: this file now pins that, over REST /run and /resume, real kill -9.
import { describe, it, expect, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApi, effectsOf, openStorage, runRequest, turnBody } from './k3x/lib.js';

const ROOT = join(__dirname, '..', '..', '..');
const TSX = join(ROOT, 'node_modules', '.bin', 'tsx');
const PG_URL = process.env.GNL_PG_URL;
const durableRequire = createRequire(join(ROOT, 'packages', 'durable', 'package.json'));
const BACKENDS = ['sqlite', ...(PG_URL ? ['pg'] : [])];
const cleanups: Array<() => Promise<void>> = [];
afterAll(async () => { await Promise.allSettled(cleanups.map((c) => Promise.race([c(), new Promise((r) => setTimeout(r, 20_000))]))); }, 60_000);
let seq = 0;
async function store(backend: string, dir: string): Promise<{ BACKEND: string; DB: string }> {
  if (backend === 'sqlite') return { BACKEND: 'sqlite', DB: join(dir, 'j.db') };
  const name = `k3raw_${process.pid}_${Date.now().toString(36)}_${seq++}`;
  const { Client } = durableRequire('pg');
  const admin = new Client({ connectionString: PG_URL }); await admin.connect(); await admin.query(`CREATE DATABASE ${name}`); await admin.end();
  cleanups.push(async () => { const a = new Client({ connectionString: PG_URL }); await a.connect(); await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await a.end(); });
  const u = new URL(PG_URL!); u.pathname = '/' + name; return { BACKEND: 'pg', DB: u.toString() };
}
function crash(env: Record<string, string>): Promise<number | null> {
  const child = spawn(TSX, [join(__dirname, 'k3x', 'crash-proc.ts')], { env: { ...process.env, ...env }, cwd: join(__dirname, '..') });
  const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
  return new Promise((r) => child.on('close', (c) => { clearTimeout(timer); r(c); }));
}
const json = async (res: Response) => { const text = await res.text(); try { return { status: res.status, body: JSON.parse(text), text }; } catch { return { status: res.status, body: {} as any, text }; } };
const gnlIdsIn = (text: string) => [...new Set([...text.matchAll(/call_0\.gnl-[0-9a-z\-]+/g)].map((m) => m[0]))];

/** crash, wait past the takeover grace (SQLite ~2 s, Postgres ~6 s), then the first turn is asked again: the ladder's question. */
async function setup(backend: string, calls: number) {
  const dir = mkdtempSync(join(tmpdir(), 'k3raw-'));
  const st = await store(backend, dir); const effects = join(dir, 'eff');
  const code = await crash({ ...st, EFFECTS: effects, CALLS: String(calls), KILL_AFTER_MS: calls > 1 ? '800' : '0' });
  expect(code, 'killed in the tool body').not.toBe(0);
  expect(effectsOf(effects).length, 'precondition: the body was entered').toBeGreaterThanOrEqual(1);
  const before = effectsOf(effects).length;
  await new Promise((r) => setTimeout(r, backend === 'sqlite' ? 5000 : 12000));
  const storage = await openStorage(st.BACKEND, st.DB);
  const api = buildApi(storage, effects, 'serve', calls);
  const asked = await json(await api(runRequest('run', turnBody())));
  return { api, effects, before, asked, storage, close: async () => { try { await storage.close?.(); } catch { /* */ } } };
}

describe.each(BACKENDS)('k3 raw-id approval of a crash question [%s]', (backend) => {
  // K-1: the dead call's question is the OUTCOME question (did its effect happen?). An approval answers "may it
  // run?", never that — by its GNL id or by the provider's id, on /run or /resume. It is answered through
  // gnl pending (declareInDoubtDone / declareInDoubtNotDone). The provider-id alias binding itself is unchanged
  // and still covered for questions approvals do answer.
  it('one call in doubt: the question is the outcome question, and approving it — by its GNL id or the provider\'s id, /run or /resume — runs nothing', async () => {
    const s = await setup(backend, 1);
    console.log(`[raw ${backend}] asked: ${s.asked.status} ${s.asked.text.slice(0, 220)}`);
    expect(s.asked.text, 'the outcome question is there').toMatch(/MAY already have happened/);
    const ids = gnlIdsIn(s.asked.text);
    expect(ids.length).toBe(1);
    for (const approvals of [{ [ids[0]!]: true }, { call_0: true }]) {
      const viaRun = await json(await s.api(runRequest('run', turnBody(approvals))));
      expect(viaRun.text, 'still waiting on the outcome question').toMatch(/MAY already have happened/);
      const viaResume = await json(await s.api(runRequest('resume', { runId: 'r-crash', resourceId: 'ayse', approvals })));
      expect(viaResume.status).not.toBe(200);
    }
    expect(effectsOf(s.effects).length, 'an approval ran the dead call again').toBe(s.before);
    await s.close();
  }, 180_000);
});
