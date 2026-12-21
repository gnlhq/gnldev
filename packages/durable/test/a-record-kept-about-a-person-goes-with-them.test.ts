// A package that keeps a record ABOUT a person — a copy of their conversation — keeps it under
// personRecordKey, and the person's erasure takes it with nothing wired: purgeResource and eraseSubject
// both. The id's length is in the key, so erasing `bob` never reaches `bob:evil`, and an organization's
// `bob` is another person.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, toJournal, purgeResource, eraseSubject, personRecordPrefix, withOrg } from '../src/index.js';
import { recordsOf } from '../src/records-store.js';

// A record about a person is the store's `person_records` row (subject, namespace, key), written by `putPersonRecord`: the
// subject is its own column, so `bob` is never `bob:evil` or `bo`, whatever the ids hold (the 0.18 key `kept:res:<n>.<id>:` is gone).
const NS = 'lab:scenario';
const person = (j: unknown) => recordsOf(j, 'a-record-kept-about-a-person');

describe('a record kept about a person goes with them', () => {
  it('purgeResource erases bob\'s records and keeps bob:evil\'s', async () => {
    const journal = toJournal(new InMemoryStorage().runs);
    const r = person(journal);
    await r.putPersonRecord('bob', NS, 'support:1', { text: 'BOB-COPY' });
    await r.putPersonRecord('bob:evil', NS, 'support:2', { text: 'EVIL-COPY' });
    await r.putPersonRecord('bo', NS, 'b:support:3', { text: 'BO-COPY' });
    await purgeResource(journal, 'bob');
    expect(await r.getPersonRecord('bob', NS, 'support:1')).toBeUndefined();
    expect(await r.getPersonRecord('bob:evil', NS, 'support:2')).toEqual({ text: 'EVIL-COPY' });
    expect(await r.getPersonRecord('bo', NS, 'b:support:3')).toEqual({ text: 'BO-COPY' });
  });

  it("eraseSubject in an organization erases that organization's bob only", async () => {
    const storage = new InMemoryStorage();
    const root = toJournal(storage.runs);
    const at = (j: unknown) => person(j);
    await at(withOrg(root, 'acme')).putPersonRecord('bob', NS, 'support:1', { text: 'ACME-BOB' });
    await at(withOrg(root, 'globex')).putPersonRecord('bob', NS, 'support:1', { text: 'GLOBEX-BOB' });
    await at(root).putPersonRecord('bob', NS, 'support:1', { text: 'ROOT-BOB' });
    const report = await eraseSubject(storage, 'bob', { orgId: 'acme' });
    expect(report.journalRows).toBeGreaterThanOrEqual(1);
    expect(await at(withOrg(root, 'acme')).getPersonRecord('bob', NS, 'support:1')).toBeUndefined();
    expect(await at(withOrg(root, 'globex')).getPersonRecord('bob', NS, 'support:1')).toEqual({ text: 'GLOBEX-BOB' });
    expect(await at(root).getPersonRecord('bob', NS, 'support:1')).toEqual({ text: 'ROOT-BOB' });
    await eraseSubject(storage, 'bob');
    expect(await at(root).getPersonRecord('bob', NS, 'support:1')).toBeUndefined();
    expect(await at(withOrg(root, 'globex')).getPersonRecord('bob', NS, 'support:1')).toEqual({ text: 'GLOBEX-BOB' });
  });

  it('a record needs a person', () => {
    expect(() => personRecordPrefix('')).toThrow(/needs the id of the person/);
  });
});
