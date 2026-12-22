// R17: erasing `bob` must not delete `bob:evil`'s keys. User ids may contain ':', and the person-keyed
// families (`xid:res:<rid>:`, `lesson:res:<rid>:`, `suggstats:lesson:res:<rid>:`, `resthr:<rid>:`) were
// erased by a raw prefix delete — measured before this: `bob:evil`'s cross-channel id, lesson and
// lesson counter were all gone after `purgeResource(journal, 'bob')`.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, InMemoryJournal, toJournal, purgeResource } from '../src/index.js';
import { createGnl } from '../src/registry.js';
import { xidRowsOnStore } from './store-side-rows.js';
import { createMockModel, countToolResults, finalTextResult, toolCallResult } from './mock.js';
import { personalLessonKey } from '../src/store/system/rules.js';
import { bornRun, counterRows, injectInto, seedPersonal, sysOf } from './store-suggestion-rows.js';
import type { Journal } from '../src/journal.js';

/** A person's call-mode `pay` call, approved and run: its cross-channel id is a side row of the person's scope on the store. */
async function payAs(storage: InMemoryStorage, who: string, ref: string, runId: string) {
  const model = createMockModel(async ({ prompt }: any) => (countToolResults(prompt) === 0 ? toolCallResult('pay', `c-${runId}`, { ref, amount: 5 }) : finalTextResult('ok')));
  const pay = { description: 'pay', sideEffect: true, effectClass: 'transactional', recover: async () => ({ done: false as const }), semanticIdentity: { keys: ['ref'], amountFields: ['amount'] }, execute: async () => ({ ok: true }) };
  const gnl = createGnl({ storage, preset: 'assistant', agents: { p: { model, tools: { pay } } } } as never);
  const first = await gnl.run('p', { runId, prompt: 'x', threadId: `t-${runId}`, resourceId: who });
  await gnl.run('p', { runId, prompt: 'x', threadId: `t-${runId}`, resourceId: who, approvals: Object.fromEntries(first.interrupts.map((i: any) => [i.toolCallId, true])) });
}

async function seed() {
  const storage = new InMemoryStorage();
  const journal = toJournal(storage.runs);
  // Cross-channel ids: bob's, bob:evil's and a percent-encoded namesake's (what a key's `:` would be written as).
  await payAs(storage, 'bob', 'B-1', 'rb');
  await payAs(storage, 'bob:evil', 'E-1', 're');
  await payAs(storage, 'bob%3Aevil', 'P-1', 'rp');
  for (const who of ['bob', 'bob:evil', 'bob%3Aevil']) expect(await xidRowsOnStore(journal, who), `${who} has a cross-channel id`).toBe(1);
  // bob:evil's thread (a `threads` row), which a misread person id must not reach either.
  await storage.memory!.upsertThread({ id: 'th-e', resourceId: 'bob:evil', createdAt: 1, updatedAt: 1 });
  await seedLessons(journal, [['bob', BOB_ID], ['bob:evil', EVIL_ID]]);
  return { journal, storage };
}

// A lesson is the store's `person_records` row of its person, its injection count a `suggstats` counter row.
const BOB_ID = '5b2d4f0e-1111-4222-8333-944455556666';
const EVIL_ID = '5b2d4f0e-1111-4222-8333-944455557777';
async function seedLessons(journal: Journal, who: Array<[string, string]>) {
  for (const [subject, id] of who) {
    await seedPersonal(journal, id, subject, 'approved');
    await bornRun(journal, `inj-${id}`, subject);
    await injectInto(journal, `inj-${id}`, subject, [personalLessonKey(subject, id)]);
  }
}
const lessonKeys = async (journal: Journal, subject: string) => {
  const { sys, at } = await sysOf(journal);
  return (await sys.lessons({ ...at, subjectId: subject })).map((l) => l.key).filter((k) => k.startsWith('lesson:res:'));
};
const statKeys = async (journal: Journal) => (await counterRows(journal, 'suggstats')).map((r) => r.key);

describe('a person-keyed family ends where the person\'s id ends', () => {
  it('erasing bob keeps every row of bob:evil — xid, lesson, counter, thread', async () => {
    const { journal, storage } = await seed();
    await purgeResource(journal, 'bob');
    expect({
      evilXid: await xidRowsOnStore(journal, 'bob:evil'), evilLesson: (await lessonKeys(journal, 'bob:evil')).includes(personalLessonKey('bob:evil', EVIL_ID)),
      evilStats: (await statKeys(journal)).includes(personalLessonKey('bob:evil', EVIL_ID)),
      evilThread: (await storage.memory!.getThread('th-e')) !== undefined, pctXid: await xidRowsOnStore(journal, 'bob%3Aevil'),
    }).toEqual({ evilXid: 1, evilLesson: true, evilStats: true, evilThread: true, pctXid: 1 });
  });

  // (0.18's `xid:` key with a tool name that contains a colon, and its ownership traces `resthr:…`, are not rows of the store:
  // a cross-channel id is a side row with the person and the tool as columns, so no key text is cut at a `:`.)
  it('and still erases all of bob\'s own', async () => {
    const { journal } = await seed();
    await purgeResource(journal, 'bob');
    expect({
      bobXid: await xidRowsOnStore(journal, 'bob'), bobLesson: (await lessonKeys(journal, 'bob')).length,
      bobStats: (await statKeys(journal)).includes(personalLessonKey('bob', BOB_ID)),
    }).toEqual({ bobXid: 0, bobLesson: 0, bobStats: false });
  });

  it('erasing bob:evil takes only bob:evil\'s, not bob\'s', async () => {
    const { journal } = await seed();
    await purgeResource(journal, 'bob:evil');
    expect(await xidRowsOnStore(journal, 'bob:evil')).toBe(0);
    expect(await lessonKeys(journal, 'bob:evil')).toEqual([]);
    expect(await statKeys(journal)).not.toContain(personalLessonKey('bob:evil', EVIL_ID));
    expect(await xidRowsOnStore(journal, 'bob')).toBe(1);
    expect(await lessonKeys(journal, 'bob')).toEqual([personalLessonKey('bob', BOB_ID)]);
    expect(await statKeys(journal)).toContain(personalLessonKey('bob', BOB_ID));
  });

  it('lesson COUNTER rows (invisible to a lesson listing): bob\'s go, bob:evil\'s stay', async () => {
    const journal = new InMemoryJournal();
    await seedLessons(journal, [['bob', BOB_ID], ['bob:evil', EVIL_ID]]);
    await bornRun(journal, 'inj-more', 'bob:evil');
    await injectInto(journal, 'inj-more', 'bob:evil', [personalLessonKey('bob:evil', EVIL_ID)]); // a second run: bob:evil's counter reads 2
    await purgeResource(journal, 'bob');
    const rows = await counterRows(journal, 'suggstats');
    expect(rows.filter((r) => r.key === personalLessonKey('bob', BOB_ID))).toEqual([]);
    expect(rows.find((r) => r.key === personalLessonKey('bob:evil', EVIL_ID))?.value).toBe(2);
    expect(await lessonKeys(journal, 'bob:evil')).toEqual([personalLessonKey('bob:evil', EVIL_ID)]);
  });
});
