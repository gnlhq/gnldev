// HERMES records and the person boundary. Two gaps, both measured on main before this:
// 1) READ: a person's id is not a prefix boundary — ids may contain ':' — so `lessons('alice')`
//    returned `alice:evil`'s lessons too, and the injection path put them into alice's system prompt.
// 2) ERASE: a suggestion is keyed by id, not by person, so erasing alice left her pending suggestion
//    (rule text, evidence naming her runs) listable.
// Both are the store's rows now: a lesson is a `person_records` row of its person (an organization's an `ext_records`
// row), a suggestion a `suggestions` row with its evidence rows; the person is a column, never a key prefix.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal } from '../src/journal.js';
import { InMemoryStorage } from '../src/in-memory-storage.js';
import { createSuggestions } from '../src/suggestions.js';
import { purgeResource } from '../src/retention.js';
import { eraseSubject } from '../src/erase.js';
import { personalLessonKey } from '../src/store/system/rules.js';
import { bornRun, counterRows, injectInto, seedOrg, seedPersonal, sysOf } from './store-suggestion-rows.js';

async function seededLessons() {
  const j = new InMemoryJournal();
  await seedPersonal(j, 's1', 'alice', 'approved', { rule: 'rule of alice' });
  await seedPersonal(j, 's2', 'alice:evil', 'approved', { rule: 'rule of alice:evil' });
  await seedOrg(j, 'o1', ['alice'], 'approved');
  return j;
}

describe('reading lessons stops at the person', () => {
  it("lessons('alice') holds alice's and the org's, never alice:evil's", async () => {
    const api = createSuggestions(await seededLessons(), { generate: false, apply: true });
    expect((await api.lessons('alice')).map((l) => l.resourceId ?? 'org').sort()).toEqual(['alice', 'org']);
  });

  it('the longer id reads its own and not the shorter one', async () => {
    const api = createSuggestions(await seededLessons(), { generate: false, apply: true });
    expect((await api.lessons('alice:evil')).map((l) => l.resourceId ?? 'org').sort()).toEqual(['alice:evil', 'org']);
  });

  it("alice's composed system prompt carries no lesson of alice:evil's", async () => {
    const api = createSuggestions(await seededLessons(), { generate: false, apply: true });
    const { text } = await api.prepareInjection('run-alice', 'alice');
    expect(text).toContain('rule of alice');
    expect(text).not.toContain('rule of alice:evil');
  });
});

describe("erasing a person takes their suggestion records — nobody else's", () => {
  async function seededSuggestions() {
    const s = new InMemoryStorage();
    const j = s.runs;
    await seedPersonal(j, 'a-pending', 'alice');
    await seedPersonal(j, 'a-rejected', 'alice', 'rejected');
    await seedPersonal(j, 'evil', 'alice:evil');
    await seedOrg(j, 'o-shared', ['alice', 'bob']);
    await seedOrg(j, 'o-alone', ['alice'], 'pending', 'other org rule');
    return s;
  }
  const evidenceSubjects = async (j: unknown, id: string) => {
    const { sys, at } = await sysOf(j);
    return (await sys.getSuggestion({ ...at, suggId: id }))?.evidence.map((e) => e.resourceId);
  };

  it('purgeResource: her personal records go whole (decision included), the sibling id stays', async () => {
    const s = await seededSuggestions();
    await purgeResource(s.runs, 'alice', { outsideOrganizations: true });
    const { sys, at } = await sysOf(s.runs);
    expect(await sys.getSuggestion({ ...at, suggId: 'a-pending' })).toBeUndefined();
    expect(await sys.getSuggestion({ ...at, suggId: 'a-rejected' })).toBeUndefined();
    expect((await sys.getSuggestion({ ...at, suggId: 'evil' }))?.resourceId).toBe('alice:evil');
  });

  it("an org promotion keeps bob's testimony and loses hers; one only she supported goes", async () => {
    const s = await seededSuggestions();
    await purgeResource(s.runs, 'alice', { outsideOrganizations: true });
    expect(await evidenceSubjects(s.runs, 'o-shared')).toEqual(['bob']);
    expect(await evidenceSubjects(s.runs, 'o-alone')).toBeUndefined();
  });

  it('the public erasure (eraseSubject) reaches them, and the inbox no longer lists her', async () => {
    const s = await seededSuggestions();
    await eraseSubject(s, 'alice');
    const api = createSuggestions(s.runs, { generate: false, apply: true });
    const listed = await api.list();
    expect(listed.some((r) => r.resourceId === 'alice' || r.evidence.some((e) => e.resourceId === 'alice'))).toBe(false);
    expect(listed.map((r) => r.id).sort()).toEqual(['evil', 'o-shared']);
  });
});

describe('purgeResource alone takes everything the store holds of a person, and only theirs', () => {
  it("ayse's suggestions, evidence, lessons and lesson counters go; bob's stay", async () => {
    const j = new InMemoryJournal();
    for (const [subject, id] of [['ayse', 'sa'], ['bob', 'sb']] as const) {
      await seedPersonal(j, id, subject, 'approved');
      await seedPersonal(j, `${id}-open`, subject, 'pending');
      await bornRun(j, `inj-${id}`, subject);
      await injectInto(j, `inj-${id}`, subject, [personalLessonKey(subject, id)]);
    }
    await seedOrg(j, 'o1', ['ayse', 'bob']);
    const { sys, at } = await sysOf(j);
    const lessonsOf = async (who: string) => (await sys.listPersonRecords({ ...at, namespace: 'lesson' })).filter((r) => r.subjectId === who).length;
    const evidenceOf = async (who: string) => (await sys.listSuggestions({ ...at })).flatMap((r) => r.evidence).filter((e) => e.resourceId === who).length;
    const counters = async () => (await counterRows(j, 'suggstats')).map((r) => r.key).sort();
    // Before: both have two suggestions, one lesson, one counter, and evidence (their own, and one citation each on o1).
    expect(await lessonsOf('ayse')).toBe(1);
    expect(await evidenceOf('ayse')).toBe(3);
    expect(await counters()).toEqual([personalLessonKey('ayse', 'sa'), personalLessonKey('bob', 'sb')].sort());

    await purgeResource(j, 'ayse', { outsideOrganizations: true });

    const left = await sys.listSuggestions({ ...at });
    expect(left.filter((r) => r.resourceId === 'ayse')).toEqual([]);
    expect(await evidenceOf('ayse')).toBe(0);
    expect(await lessonsOf('ayse')).toBe(0);
    expect((await sys.lessons({ ...at, subjectId: 'ayse' })).map((l) => l.key)).toEqual([]);
    expect(await counters()).toEqual([personalLessonKey('bob', 'sb')]);
    // Bob's: both suggestions, their evidence, his lesson, his counter, his citation on the organization's.
    expect(left.filter((r) => r.resourceId === 'bob').map((r) => r.id).sort()).toEqual(['sb', 'sb-open']);
    expect(await evidenceOf('bob')).toBe(3);
    expect(await lessonsOf('bob')).toBe(1);
    expect((await sys.lessons({ ...at, subjectId: 'bob' })).map((l) => [l.key, l.injected])).toEqual([[personalLessonKey('bob', 'sb'), 1]]);
    expect(left.find((r) => r.id === 'o1')?.evidence.map((e) => e.resourceId)).toEqual(['bob']);
  });
});
