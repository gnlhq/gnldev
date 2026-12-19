// Upgrade from 0.9.0, memory: what 0.9.0's memories stored for one person (u1) — root threads, an
// organization thread written through withOrgStorage, two ROOT threads named `org:…` (0.9.0 allowed
// it), working memory (resource and thread scope), observations, and the journal-kept logs of
// BasicMemory and SemanticMemory in 0.9.0's bare-array shape — beside another person's (u2) thread.
import { describe, expect, it } from 'vitest';
import { BasicMemory, ReservedThreadIdError, eraseSubject, sweepThreads, toJournal, withOrgStorage } from '@gnldev/durable';
import { AgentMemory } from '@gnldev/memory';
import { SemanticMemory } from '@gnldev/rag';
import * as S from '../../generate/shapes.mjs';
import { itMigrates, notes090, openFixture, openUpgraded, rawQuery, rowsContainingIn } from '../support.js';

const M = S.MEMORY;
const mark = (what: string) => `${S.U1_MARK}-${what}`;
const text = (msgs: any[]) => msgs.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join(' | ');

describe('upgrade from 0.9.0 — memory', () => {
  itMigrates('memory.db');

  it('the fixture is what it claims: 0.9.0 listed the org-prefixed root threads and the organization thread as the root user\'s', () => {
    expect(notes090.memory.rootListThreads).toEqual(expect.arrayContaining([M.rootThread, ...M.orgPrefixedRootThreads, `org:${M.orgId}:${M.orgThread}`]));
    expect(notes090.memory.basicShape).toBe('array');
    expect(notes090.memory.observations).toEqual([`- ${mark('OBS')} prefers tea`]);
  });

  it('a root thread 0.9.0 wrote is read, listed and recalled as before', async () => {
    const { storage } = await openUpgraded('memory.db');
    const mem = new AgentMemory({ storage, embed: S.fixtureEmbed });
    expect(text(await mem.getMessages(M.rootThread))).toContain(mark('ROOT'));
    expect((await mem.listThreads({ resourceId: 'u1' })).map((t) => t.id)).toEqual(expect.arrayContaining([M.rootThread, M.wmThread, M.omThread]));
  });

  it("an organization thread 0.9.0 wrote with no owner record of the organization's is the root's after the upgrade, as legacy-<id>", async () => {
    const { storage } = await openUpgraded('memory.db');
    const org = new AgentMemory({ storage: withOrgStorage(storage, M.orgId), embed: S.fixtureEmbed });
    const root = new AgentMemory({ storage, embed: S.fixtureEmbed });
    // No record of acme's names it acme's (none either way), so the upgrade places it as the root's `legacy-<id>`; acme's view has no such thread.
    expect((await org.listThreads({ resourceId: 'u1' })).map((t) => t.id)).not.toContain(M.orgThread);
    expect(text(await root.getMessages(`legacy-org:${M.orgId}:${M.orgThread}`))).toContain(mark('ACME'));
  });

  it('a 0.9.0 root thread named `org:…` is refused by the root memory with ReservedThreadIdError (documented)', async () => {
    const { storage } = await openUpgraded('memory.db');
    const mem = new AgentMemory({ storage, embed: S.fixtureEmbed });
    for (const id of M.orgPrefixedRootThreads) await expect(mem.getMessages(id)).rejects.toBeInstanceOf(ReservedThreadIdError);
  });

  it("after gnl upgrade the reserved-id root thread is placed: the organization's when the organization wrote its owner record, else the root's as legacy-<id>", async () => {
    expect(notes090.memory.ownerRecords[`thread:org:${M.orgId}:${M.orgRunThread}:owner`]).toMatchObject({ resourceId: 'u1', backfilled: true });
    const { storage } = await openUpgraded('memory.db');
    const root = new AgentMemory({ storage, embed: S.fixtureEmbed });
    const acme = new AgentMemory({ storage: withOrgStorage(storage, M.orgId), embed: S.fixtureEmbed });
    const rootIds = (await root.listAllThreads()).map((t) => t.id);
    // The root's own `org:…` threads (no organization's view can produce them, or an undecided one) are the root's, as legacy-<id>.
    for (const id of M.orgPrefixedRootThreads) {
      expect(rootIds).toContain(`legacy-${id}`);
      expect(text(await root.getMessages(`legacy-${id}`))).toContain(mark('ORGPREFIX'));
    }
    // Threads acme wrote its owner record for are acme's: not in the root's list, read through acme's view.
    expect(rootIds).not.toContain(`legacy-org:${M.orgId}:${M.orgRunThread}`);
    expect(text(await acme.getMessages(M.orgRunThread))).toContain(mark('ACMERUN'));
    expect((await acme.listAllThreads()).map((t) => t.id)).toContain(M.orgRunThread);
  });

  // final-B M1: 0.9.0's gate backfilled a root owner record (`backfilled: true`, the store's resourceId — acme's u1) for a
  // ROOT request it refused. The upgrade must not read that as "the root's": a thread acme's own record claims stays acme's,
  // and the root's erasure does not take it.
  it("acme's thread a refused 0.9.0 root request named stays acme's after the upgrade: not erased by the root, taken by acme's own erasure", async () => {
    expect(notes090.memory.intruderRefused).toEqual({ [M.orgRunThread]: 'ThreadOwnerMismatchError', [M.orgMemThread]: 'ThreadOwnerMismatchError' });
    expect(notes090.memory.ownerRecords[`thread:org:${M.orgId}:${M.orgRunThread}:owner`]).toMatchObject({ resourceId: 'u1', backfilled: true });
    const f = await openUpgraded('memory.db');
    const acme = new AgentMemory({ storage: withOrgStorage(f.storage, M.orgId), embed: S.fixtureEmbed });
    const erased = await eraseSubject(f.storage, 'u1');
    expect(erased.unreachedThreads ?? []).not.toContain(`org:${M.orgId}:${M.orgRunThread}`);
    expect(text(await acme.getMessages(M.orgRunThread))).toContain(mark('ACMERUN'));
    await eraseSubject(f.storage, 'u1', { orgId: M.orgId });
    expect(await acme.getMessages(M.orgRunThread)).toEqual([]);
  });

  it('working memory 0.9.0 wrote (resource and thread scope) is read back', async () => {
    const { storage } = await openUpgraded('memory.db');
    const res = new AgentMemory({ storage, embed: S.fixtureEmbed, workingMemory: { scope: 'resource', template: '# Notes' } });
    expect(await res.getWorkingMemory(M.wmThread)).toContain(mark('WM'));
    const thr = new AgentMemory({ storage, embed: S.fixtureEmbed, workingMemory: { scope: 'thread', template: '# Notes' } });
    expect(await thr.getWorkingMemory(M.wmThread)).toContain(mark('WMTHREAD'));
  });

  it('observations 0.9.0 made are recalled, and loadContext still carries them', async () => {
    const { storage } = await openUpgraded('memory.db');
    const calls = { n: 0 };
    const om = new AgentMemory({
      storage,
      embed: S.fixtureEmbed,
      observationalMemory: { enabled: true, observerModel: S.textModel('- new observation', calls), observation: { messageThreshold: 4 } },
    });
    expect((await om.recallObservations(M.omThread, 'tea')).map((o: any) => o.text).join(' ')).toContain(mark('OBS'));
    const ctx = await om.loadContext(M.omThread, { resourceId: 'u1' });
    expect(text(ctx.messages)).toContain(mark('OBS'));
    expect(calls.n).toBe(0);
  });

  it("BasicMemory reads 0.9.0's array log from the store, keeps it on the next append, and loses nothing to concurrent appends", async () => {
    const f = await openUpgraded('memory.db');
    const [, store] = f.files as [string, string];
    const rowsOf = () => rawQuery<{ seq: number; content: string }>(store, "SELECT seq, content FROM gnl_messages WHERE thread_id = ? AND org_id = '' ORDER BY seq", M.basicThread);
    // The upgrade moved the array log into the store and deleted it from the journal: one copy.
    expect(rawQuery(store, 'SELECT key FROM gnl_run_journal WHERE key = ?', `mem:${M.basicThread}:messages`)).toEqual([]);
    const bm = new BasicMemory(toJournal(f.storage.runs));
    const before = await bm.getMessages(M.basicThread);
    expect(text(before)).toContain(mark('BASIC'));
    const rowsBefore = rowsOf();
    expect(rowsBefore.length).toBe(before.length);
    expect(rowsBefore.map((r) => r.seq)).toEqual(rowsBefore.map((_, i) => i + 1));
    await Promise.all([1, 2, 3].map((i) => bm.append(M.basicThread, [{ role: 'user', content: `after ${i}` }])));
    const after = await bm.getMessages(M.basicThread);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.map((m: any) => m.content).filter((c: unknown) => typeof c === 'string' && c.startsWith('after ')).sort()).toEqual(['after 1', 'after 2', 'after 3']);
    const rowsAfter = rowsOf();
    expect(rowsAfter.map((r) => r.seq)).toEqual(rowsAfter.map((_, i) => i + 1));
    expect(rowsAfter.slice(0, rowsBefore.length)).toEqual(rowsBefore);
    expect(rowsAfter.length).toBe(rowsBefore.length + 3);
    expect(rawQuery(store, 'SELECT key FROM gnl_run_journal WHERE key = ?', `mem:${M.basicThread}:messages`)).toEqual([]);
  });

  it("SemanticMemory reads 0.9.0's array log and keeps it on the next append", async () => {
    const { storage } = await openUpgraded('memory.db');
    const j = toJournal(storage.runs);
    const sm = new SemanticMemory({ journal: j, embed: S.fixtureEmbed });
    const before = await sm.getMessages(M.semanticThread);
    expect(text(before)).toContain(mark('SEM'));
    await sm.append(M.semanticThread, [{ role: 'user', content: 'after' }]);
    const after = await sm.getMessages(M.semanticThread);
    expect(after).toHaveLength(before.length + 1);
    expect(text(after)).toContain(mark('SEM'));
  });

  it('the retention sweep removes a 0.9.0 BasicMemory array log older than the window, and keeps the recent one', async () => {
    const f = await openUpgraded('memory.db');
    const r = await sweepThreads(toJournal(f.storage.runs), { olderThanMs: 90 * 86_400_000, now: Date.UTC(2026, 9, 1) });
    expect(r.purged).toContain(M.basicOldThread);
    expect(r.purged).not.toContain(M.basicThread);
    expect(rowsContainingIn(f.files, 'old basic message')).toEqual([]);
  });

  // Not specific to 0.9.0 data: SemanticMemory keeps its log under `sem:<thread>:log`, and the sweep
  // finds threads by `mem:` keys, so a log written today is not swept either. Kept here because the
  // upgrade contract says retention leaves nothing behind, and this fixture is where it shows.
  it('the retention sweep removes a 0.9.0 SemanticMemory log older than the window', async () => {
    const f = await openUpgraded('memory.db');
    const r = await sweepThreads(toJournal(f.storage.runs), { olderThanMs: 90 * 86_400_000, now: Date.UTC(2026, 9, 1) });
    expect(r.purged).toContain(M.semanticOldThread);
    expect(rowsContainingIn(f.files, 'old semantic message')).toEqual([]);
  });

  /** Erases u1 in the root and in the organization; returns the rows still holding u1's text, and what the erasure reported. */
  async function eraseU1() {
    const f = await openUpgraded('memory.db');
    const root = await eraseSubject(f.storage, 'u1');
    const org = await eraseSubject(f.storage, 'u1', { orgId: M.orgId });
    const unreached = [...root.unreachedThreads, ...org.unreachedThreads];
    const left = rowsContainingIn(f.files, S.U1_MARK);
    return { f, left, unreached, unreported: left.filter((row) => !unreached.some((t) => row.includes(t))) };
  }

  it('erasing u1 leaves nothing of u1 the report does not name (root threads, organization thread, working memory, observations, BasicMemory), and keeps u2', async () => {
    const { f, unreported } = await eraseU1();
    expect(unreported.filter((r) => !r.includes(mark('ORGPREFIX')))).toEqual([]);
    expect(rowsContainingIn(f.files, 'U2-KEEP').length).toBeGreaterThan(0);
  });

  it('erasing u1 removes the 0.9.0 root threads named `org:…` too, or reports them in unreachedThreads', async () => {
    const { left, unreached } = await eraseU1();
    const unreported = M.orgPrefixedRootThreads.filter((id) => left.some((r) => r.includes(`in ${id}`)) && !unreached.includes(id));
    expect(unreported, `left behind and not reported: ${JSON.stringify(left)}; unreachedThreads: ${JSON.stringify(unreached)}`).toEqual([]);
  });

  // Not specific to 0.9.0 data either (see the sweep above): the erasure finds journal-kept threads by
  // `mem:` keys, so it names SemanticMemory's thread in unreachedThreads instead of erasing its log.
  it("erasing u1 removes SemanticMemory's journal log, not only reports it", async () => {
    const { left } = await eraseU1();
    expect(left.filter((r) => r.includes(mark('SEM')))).toEqual([]);
  });
});
