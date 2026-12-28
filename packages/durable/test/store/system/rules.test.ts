// The system domain's rules that today's 0.18 suite cannot catch on the new store (plan A10; the owner's tests
// policy): the isolation of organizations, the rules today's code does not have (each marked with its CHANGELOG or
// ruling), and the reads' plans. Today's behaviour scenarios are not re-created here.
import { expect } from 'vitest';
import { engineOf } from '../../../src/store/port.js';
import type { SqlEngine } from '../../../src/store/sql-dialect/dialect.js';
import { CounterDeltaNotFiniteError, CounterKeyReservedError } from '../../../src/store/errors.js';
import { orgView, personView } from '../../../src/store/views.js';
import { requireNodeSqlite } from '../../../src/node-sqlite.js';
import { admitRun, eachLeg, fullHash, openSystem, rawRows, tick } from './fixture.js';

eachLeg('system rules', (leg, it) => {
  // ── a developer's counter (§8 "a developer's counter"; PL76h, PL76j, PL77a, PL77b) ──
  it('a counter refuses an engine family\'s key and a non-finite delta before any statement; an empty add writes nothing', async () => {
    const r = await openSystem(await leg.fresh());
    const m = r.mark();
    await expect(r.sys.incrBy({ key: '__usage__', fields: { runs: 1 } })).rejects.toBeInstanceOf(CounterKeyReservedError);
    await expect(r.sys.incrBy({ key: 'run-1:proc:__gnl_limits_counters', fields: { n: 1 } })).rejects.toBeInstanceOf(CounterKeyReservedError);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) await expect(r.sys.incrBy({ key: 'k', fields: { a: 1, b: bad } })).rejects.toBeInstanceOf(CounterDeltaNotFiniteError);
    expect(await r.sys.incrBy({ key: 'k', fields: {} })).toEqual({});
    expect(r.since('system.incrBy', m)).toHaveLength(0);
    expect(await r.sys.getCounters({ key: 'k' })).toBeUndefined();
    await r.store.close();
  });

  it('two organizations\' counters of one key are two rows; field names, long keys and doubles round-trip; a run\'s purge leaves a key that begins with its id', async () => {
    const r = await openSystem(await leg.fresh());
    const a = orgView(r.store, 'a'), b = orgView(r.store, 'b');
    await r.sys.incrBy({ via: a, key: 'k', fields: { n: 1 } });
    await r.sys.incrBy({ via: b, key: 'k', fields: { n: 5 } });
    expect(await r.sys.getCounters({ via: a, key: 'k' })).toEqual({ n: 1 });
    expect(await r.sys.getCounters({ via: b, key: 'k' })).toEqual({ n: 5 });
    expect(await r.sys.getCounters({ key: 'k' })).toBeUndefined(); // the root scope's own key
    const longKey = 'x'.repeat(3_000), longField = 'f'.repeat(600);
    expect(await r.sys.incrBy({ key: longKey, fields: { 'gpt-4.1': 0.1, $x: 0.2, '': -1, [longField]: 2 } })).toEqual({ 'gpt-4.1': 0.1, $x: 0.2, '': -1, [longField]: 2 });
    await r.sys.incrBy({ key: longKey, fields: { 'gpt-4.1': 0.2 } });
    expect(await r.sys.getCounters({ key: longKey })).toEqual({ 'gpt-4.1': 0.1 + 0.2, $x: 0.2, '': -1, [longField]: 2 });
    // PL77b: no run's deletion reaches a counter (today a purge deleted the keys under `<runId>:`).
    await admitRun(r.store, '', 'run-9');
    await r.sys.incrBy({ key: 'run-9:mine', fields: { n: 1 } });
    await r.store.cancel.purgeRun({ orgId: '', runId: 'run-9', allowUnfinished: true });
    expect(await r.sys.getCounters({ key: 'run-9:mine' })).toEqual({ n: 1 });
    await r.store.close();
  });

  it('a counter read through a person\'s view answers by today\'s key rule; its add lands in the parent\'s organization', async () => {
    const r = await openSystem(await leg.fresh());
    await admitRun(r.store, 'o', 'r1'); // a run of `ann` (the fixture's caller)
    const o = orgView(r.store, 'o');
    await r.sys.incrBy({ via: personView(o, 'ann'), key: 'r1:clicks', fields: { n: 1 } });
    await r.sys.incrBy({ via: o, key: 'plain', fields: { n: 1 } });
    expect(await r.sys.getCounters({ via: personView(o, 'ann'), key: 'r1:clicks' })).toEqual({ n: 1 });
    expect(await r.sys.getCounters({ via: personView(o, 'bob'), key: 'r1:clicks' })).toBeUndefined();
    expect(await r.sys.getCounters({ via: personView(o, 'ann'), key: 'plain' })).toBeUndefined();
    expect(await r.sys.getCounters({ via: o, key: 'r1:clicks' })).toEqual({ n: 1 });
    await r.store.close();
  });

  // ── the audit trail (§7d, §9g.4 (3); CHANGELOG I10, I11, I12, G16) ──
  it('an organization\'s audit view counts and scans its own lines only; the platform merges every organization and the root, newest first', async () => {
    const r = await openSystem(await leg.fresh());
    for (const [org, n] of [['a', 3], ['b', 2], ['', 1]] as const) {
      for (let k = 0; k < n; k++) { await r.sys.appendAudit({ orgId: org, actor: 'ops', action: 'run.cancel', targetKind: 'run', targetId: `${org}-r${k}`, detail: { k } }); await tick(); }
    }
    const pa = await r.sys.listAudit({ via: orgView(r.store, 'a'), orgId: 'b', limit: 10 }); // the bound organization wins over `?org`, as today
    expect(pa.total).toBe(3);
    expect(pa.items.map((x) => x.target)).toEqual(['a-r2', 'a-r1', 'a-r0']);
    expect(pa.items[0]).toMatchObject({ org: 'a', detail: { k: 2 } });
    expect(pa.items[0]!.id).toMatch(/^[0-9a-f]{32}$/);
    const all = await r.sys.listAudit({ limit: 10 });
    expect(all.total).toBe(6);
    expect(all.items.map((x) => x.target)).toEqual(['-r0', 'b-r1', 'b-r0', 'a-r2', 'a-r1', 'a-r0']);
    expect(all.items[0]!.org).toBeUndefined();
    expect((await r.sys.listAudit({ via: personView(orgView(r.store, 'a'), 'ann'), limit: 10 })).total).toBe(0);
    await r.store.close();
  });

  it('a line about a person who is erasing is written anonymised by the writer (§7d)', async () => {
    const r = await openSystem(await leg.fresh());
    await r.store.owners.registerOrganization({ orgId: 'o' });
    await r.store.owners.beginPersonErasure({ orgId: 'o', subjectId: 'maria', erasureId: 'e1' });
    await r.sys.appendAudit({ orgId: 'o', actor: 'maria', action: 'thread.rename', targetKind: 'thread', targetId: 't1', subjectId: 'maria', reason: 'why', detail: { title: 'secret' } });
    await r.sys.appendAudit({ orgId: 'o', actor: 'ops', action: 'user.update', targetKind: 'user', targetId: 'bob', subjectId: 'bob', detail: { ok: 1 } });
    const items = (await r.sys.listAudit({ orgId: 'o', limit: 10 })).items;
    const m = items.find((x) => x.action === 'thread.rename')!;
    expect(m.actor).toMatch(/^hmac:[0-9a-f]{16}:[0-9a-f]{64}$/);
    expect(m.target).toMatch(/^hmac:/);
    expect(m.reason).toBeUndefined();
    expect(m.detail).toBeUndefined();
    expect(JSON.stringify(items)).not.toContain('maria');
    expect(items.find((x) => x.action === 'user.update')).toMatchObject({ actor: 'ops', target: 'bob', detail: { ok: 1 } });
    await r.store.close();
  });

  // ── THE SWEEP BY AGE (PL108a, PL115d, PL115e) ──
  it('the age sweep of the trail: an organization\'s view deletes and reads nothing; the platform\'s deletes by the line\'s time in every organization', async () => {
    const r = await openSystem(await leg.fresh());
    for (const org of ['a', 'b', '']) await r.sys.appendAudit({ orgId: org, actor: 'ops', action: 'x', targetKind: 'other', targetId: 't' });
    const m = r.mark();
    expect(await r.sys.sweepLog({ via: orgView(r.store, 'a'), ns: '__audit__', olderThanMs: 0, now: Date.now() + 60_000 })).toEqual({ scanned: 0, deleted: 0, keptNoTs: 0, deletedMarkers: 0 });
    expect(r.since('system.sweepLog', m)).toHaveLength(0);
    // Young lines on the store's clock (no `now`): nothing goes; every line is counted in `scanned`.
    expect(await r.sys.sweepLog({ ns: '__audit__', olderThanMs: 60_000 })).toEqual({ scanned: 3, deleted: 0, keptNoTs: 0, deletedMarkers: 0 });
    const seen: string[] = [];
    const out = await r.sys.sweepLog({ ns: '__audit__', olderThanMs: 0, now: Date.now() + 60_000, markerFor: (i) => { seen.push(i.key); return `m:${i.id}`; }, deleteMarker: async () => 1 });
    expect(out).toEqual({ scanned: 3, deleted: 3, keptNoTs: 0, deletedMarkers: 3 });
    expect(seen.every((k) => k.startsWith('__audit__:'))).toBe(true);
    expect((await r.sys.listAudit({ limit: 10 })).total).toBe(0);
    await r.store.close();
  });

  it('the age sweep over ext_records tests each record\'s own `at`, keeps one with none, keeps today\'s prefix-neighbour guard, refuses a typed namespace and a run\'s id', async () => {
    const r = await openSystem(await leg.fresh());
    const now = 1_000_000;
    const put = (key: string, value: unknown) => r.store.owners.appendRecord({ orgId: '', namespace: 'log:ev', key, value });
    await put('old', { id: 'old', payload: 1, at: now - 10_000 });
    await put('young', { id: 'young', payload: 2, at: now - 10 });
    await put('nots', { id: 'nots', payload: 3 });
    await put('p', { id: 'p', payload: 4, at: now - 10_000 }); // a prefix of a kept key: kept (today's guard)
    await put('p:child', { id: 'p:child', payload: 5, at: now - 10 });
    await r.store.owners.appendRecord({ orgId: 'o', namespace: 'log:ev', key: 'old', value: { at: now - 10_000 } }); // another organization's
    const out = await r.sys.sweepLog({ ns: 'ev', olderThanMs: 1_000, now });
    expect(out).toEqual({ scanned: 5, deleted: 1, keptNoTs: 1, deletedMarkers: 0 });
    expect((await r.store.owners.listRecords({ orgId: '', namespace: 'log:ev' })).map((x) => x.key)).toEqual(['nots', 'p', 'p:child', 'young']);
    expect(await r.store.owners.getRecord({ orgId: 'o', namespace: 'log:ev', key: 'old' })).toBeDefined();
    await expect(r.sys.sweepLog({ ns: 'mem', olderThanMs: 1 })).rejects.toThrow(/sweepThreads/);
    await admitRun(r.store, '', 'run-7');
    await expect(r.sys.sweepLog({ ns: 'run-7', olderThanMs: 1 })).rejects.toThrow(/sweepRuns/);
    await r.store.close();
  });

  // ── MCP pins (§7b; P9-11, P9-18, P9-24, PL95b) ──
  it('an old 16-hex pin is widened by the same description, a carried unparsed pin and a too-long name fail closed, and the re-pin writes its line', async () => {
    const r = await openSystem(await leg.fresh());
    const e = engineOf(r.store);
    const old = Buffer.from(fullHash(7).slice(0, 16), 'hex');
    if (e.family === 'sql') {
      const d = (e as SqlEngine).dialect;
      await (e as SqlEngine).query(`INSERT INTO ${d.table('mcp_pins')} (org_id, server, tool, description_hash, hash_len, unparsed_key) VALUES ($1, $2, $3, $4, 16, NULL), ($1, $5, $6, $4, 16, $7)`, ['', 's', 'old', d.bindBytes(old), 's', 'bad', '__mcp_pin__:s:b:ad']);
      expect(await r.sys.pinTool({ server: 's', tool: 'old', descriptionHash: fullHash(7) } as never).catch(() => 'needs orgId')).toBe('needs orgId');
      expect(await r.sys.pinTool({ orgId: '', server: 's', tool: 'old', descriptionHash: fullHash(7) })).toEqual({ outcome: 'match', widened: true });
      expect(await r.sys.pinTool({ orgId: '', server: 's', tool: 'old', descriptionHash: fullHash(7) })).toEqual({ outcome: 'match', widened: false });
      expect(await r.sys.pinTool({ orgId: '', server: 's', tool: 'bad', descriptionHash: fullHash(7) })).toEqual({ outcome: 'unparsed' });
    }
    expect(await r.sys.pinTool({ orgId: '', server: 's', tool: 'x'.repeat(200), descriptionHash: fullHash(1) })).toEqual({ outcome: 'refused-name' });
    await r.sys.pinTool({ orgId: 'o', server: 's', tool: 't', descriptionHash: fullHash(1) });
    expect(await r.sys.pinTool({ orgId: 'p', server: 's', tool: 't', descriptionHash: fullHash(2) })).toEqual({ outcome: 'pinned' }); // per organization
    expect(await r.sys.repinTool({ orgId: 'o', server: 's', tool: 't', shownHash: fullHash(1), newHash: fullHash(1), actor: 'ops' })).toBe('same');
    expect(await r.sys.repinTool({ orgId: 'o', server: 's', tool: 't', shownHash: fullHash(3), newHash: fullHash(2), actor: 'ops' })).toBe('stale');
    expect(await r.sys.repinTool({ orgId: 'o', server: 's', tool: 'none', shownHash: fullHash(1), newHash: fullHash(2), actor: 'ops' })).toBe('absent');
    expect((await r.sys.listAudit({ orgId: 'o', limit: 10 })).total).toBe(0);
    expect(await r.sys.repinTool({ orgId: 'o', server: 's', tool: 't', shownHash: fullHash(1), newHash: fullHash(2), actor: 'ops' })).toBe('repinned');
    expect((await r.sys.listAudit({ orgId: 'o', limit: 10 })).items).toEqual([expect.objectContaining({ actor: 'ops', action: 'mcp.repin', target: 's:t', org: 'o', detail: { server: 's', tool: 't', old_hash: fullHash(1), new_hash: fullHash(2) } })]);
    expect(await r.sys.pinTool({ orgId: 'o', server: 's', tool: 't', descriptionHash: fullHash(2) })).toEqual({ outcome: 'match', widened: false });
    await r.store.close();
  });

  // ── the cache (§7b CHANGELOG (1)) ──
  it('an expired cache entry is a miss by the store\'s clock and stays until the maintenance pass removes it', async () => {
    const r = await openSystem(await leg.fresh());
    await r.sys.cacheSet({ orgId: 'o', key: 'k', value: 'v', ttlMs: 1 });
    await r.sys.cacheSet({ orgId: 'o', key: 'forever', value: 'w' });
    await r.sys.cacheSet({ orgId: 'p', key: 'k', value: 'other' });
    await tick(20);
    expect(await r.sys.cacheGet({ orgId: 'o', key: 'k' })).toBeUndefined();
    expect(await rawRows(r.store, 'cache', { org_id: 'o' })).toHaveLength(2);
    expect(await r.sys.sweepExpiredCache()).toBe(1);
    expect(await r.sys.cacheGet({ orgId: 'o', key: 'forever' })).toBe('w');
    expect(await r.sys.cacheGet({ orgId: 'p', key: 'k' })).toBe('other');
    await r.store.close();
  });

  // ── suggestions (P9-15, P9-16, P9-23) ──
  it('a thread\'s purge deletes its evidence and only the PENDING suggestion left with none; an erasure blanks decided_by', async () => {
    const r = await openSystem(await leg.fresh());
    const o = 'o';
    await r.sys.addSuggestion({ orgId: o, suggId: 'p1', scope: 'org', rule: 'r', mechanism: 'm', evidence: { runId: 'r1', threadId: 'th', subjectId: 'ann' } });
    await r.sys.addSuggestion({ orgId: o, suggId: 'd1', scope: 'org', rule: 'r', mechanism: 'm', evidence: { runId: 'r2', threadId: 'th', subjectId: 'ann' } });
    await r.sys.decideSuggestion({ orgId: o, suggId: 'd1', approve: true, by: 'bob' });
    expect(await r.sys.deleteThreadEvidence({ orgId: o, threadId: 'th' })).toEqual({ evidence: 2, suggestions: 1 });
    expect((await r.sys.getSuggestion({ orgId: o, suggId: 'd1' }))).toMatchObject({ status: 'approved', evidence: [], decidedBy: 'bob' });
    expect(await r.sys.getSuggestion({ orgId: o, suggId: 'p1' })).toBeUndefined();
    expect(await r.sys.eraseSuggestionsOf({ orgId: o, subjectId: 'bob' })).toEqual({ evidence: 0, suggestions: 0, blanked: 1 });
    expect((await r.sys.getSuggestion({ orgId: o, suggId: 'd1' }))!.decidedBy).toBeUndefined();
    await r.store.close();
  });

  // ── the freeze before admission (revision 6; PL57b, PL56c) ──
  it('a freeze before the run is admitted inserts the run_details row, and the admission keeps its lessons', async () => {
    const r = await openSystem(await leg.fresh());
    const v = { ids: [], text: '' };
    expect(await r.sys.freezeLessons({ orgId: 'o', runId: 'r1', choose: async () => v })).toEqual(v);
    expect(await rawRows(r.store, 'runs', { org_id: 'o' })).toHaveLength(0);
    await admitRun(r.store, 'o', 'r1');
    expect(await r.sys.freezeLessons({ orgId: 'o', runId: 'r1', choose: async () => ({ ids: ['x'], text: 'changed' }) })).toEqual(v);
    await r.store.close();
  });

  // ── the lab's scenarios across persons: one key range (IN2), its plan on SQLite ──
  it('the list of an agent\'s scenarios across persons is one key range on (org_id, namespace, record_key)', async () => {
    const target = await leg.fresh();
    const r = await openSystem(target);
    await r.sys.putPersonRecord({ orgId: 'o', subjectId: 'ann', namespace: 'lab:scenario', key: 'bot:1', value: { v: 1, agent: 'bot', at: 1 } });
    await r.sys.putPersonRecord({ orgId: 'o', subjectId: 'bob', namespace: 'lab:scenario', key: 'bot:2', value: { v: 1, agent: 'bot', at: 3 } });
    await r.sys.putPersonRecord({ orgId: 'o', subjectId: 'bob', namespace: 'lab:scenario', key: 'bot2:1', value: { v: 1, agent: 'bot2', at: 9 } });
    await r.store.owners.putRecord({ orgId: 'o', namespace: 'lab:scenario', key: 'bot:3', value: { v: 1, agent: 'bot', at: 2 } });
    expect((await r.sys.listScenarios<{ at: number }>({ orgId: 'o', agent: 'bot' })).map((s) => s.at)).toEqual([3, 2, 1]);
    await r.store.close();
    if (leg.name === 'sqlite-file') {
      // The plan of the statement `personList` sends (sql.ts), read from the file itself (the engine reads no EXPLAIN rows).
      const { DatabaseSync } = requireNodeSqlite(import.meta.url) as unknown as { DatabaseSync: new (p: string) => { prepare(s: string): { all(...a: unknown[]): unknown[] }; close(): void } };
      const db = new DatabaseSync((target.options as { path: string }).path);
      const plan = db.prepare('EXPLAIN QUERY PLAN SELECT subject_id, namespace, record_key, "value" FROM "gnl_person_records" WHERE org_id = ? AND namespace = ? AND record_key >= ? AND record_key < ? ORDER BY record_key, subject_id').all('o', 'lab:scenario', 'bot:', 'bot;');
      db.close();
      expect(JSON.stringify(plan)).toContain('gnl_person_records_key');
    }
  });
});
