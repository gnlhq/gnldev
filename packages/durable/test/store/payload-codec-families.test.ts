// THE PAYLOAD CODEC (PL132), the A16 families: the frozen request (`run_details.input`), an extension record and a
// person record each round-trip Date, `undefined` inside an object, Map, BigInt and U+0000 through the domain's own
// write and read. (`run_details.output` has no writer or reader in the store; its column is `opaque` in the model.)
import { expect } from 'vitest';
import { withFreshStore } from './harness.js';
import { admitRun, eachLeg } from './endings/fixture.js';

const O = 'org-c';
const value = () => ({ at: new Date('2026-11-29T10:00:00.000Z'), gone: undefined, m: new Map([['k', 1]]), n: 12345678901234567890n, s: 'a\u0000b' });

function expectWhole(back: ReturnType<typeof value>): void {
  expect(back).toEqual(value());
  expect('gone' in back).toBe(true);
  expect(back.at).toBeInstanceOf(Date);
  expect(back.m).toBeInstanceOf(Map);
  expect(typeof back.n).toBe('bigint');
}

eachLeg('the payload codec: frozen request, ext and person records', (leg, it) => {
  it('the frozen request comes back as it went in', () => withFreshStore(leg, async (s) => {
    const e = await admitRun(s, O, 'r1');
    expect(await s.messages.freezeInput({ orgId: O, runId: 'r1', attemptEpoch: e, freeze: { input: { prompt: value() } } })).toBe('frozen');
    const frozen = await s.admission.readFrozenRequest({ orgId: O, runId: 'r1' });
    expectWhole((frozen!.input as { prompt: ReturnType<typeof value> }).prompt);
  }));

  it('an extension record comes back as it went in', () => withFreshStore(leg, async (s) => {
    await s.owners.putRecord({ orgId: O, namespace: 'codec:test', key: 'k1', value: value() });
    expectWhole((await s.owners.getRecord<ReturnType<typeof value>>({ orgId: O, namespace: 'codec:test', key: 'k1' }))!.value);
  }));

  it('a person record comes back as it went in', () => withFreshStore(leg, async (s) => {
    await s.system.putPersonRecord({ orgId: O, subjectId: 'ann', namespace: 'codec:test', key: 'k1', value: value() });
    expectWhole((await s.system.getPersonRecord<ReturnType<typeof value>>({ orgId: O, subjectId: 'ann', namespace: 'codec:test', key: 'k1' }))!);
  }));
});
