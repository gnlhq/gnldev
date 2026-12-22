// ONAY KAYDI: imzalı ve durumlu.
//
// Kapatılan somut arıza (ölçüldü, saldırgan YOK): operatör Onayla'ya bastı → tur çöktü → operatör
// Reddet'e bastı → YAN ETKİ ÇALIŞTI. Sebep: karar çıplak bir `true` idi ve "ilk karar kazanır"
// kuralı, işi henüz YAPILMAMIŞ bir onayı da yenilemez kılıyordu. Kayıt `suspended` kaldığı için
// gelen kutusu ikinci tıkı davet ediyordu.
//
// Çizilen sınır SAAT değil, ETKİ: bir karar, cevapladığı çağrı terminal hale gelene kadar
// değiştirilebilir. Terminal olduktan sonra karar geçmiştir; onu değiştirmek bir sonucu yeniden
// yazmak olur, yönlendirmek değil.
//
// "Kim cevapladı" sorusu da aynı kayda giriyor: imzasız bir karar ne denetlenebilir ne de
// precision@suspend'de operatör tıkından ayrılabilir.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal } from '../src/journal.js';
import { resolveApprovals, decisionOf, type ApprovalRecord } from '../src/run.js';
import { runKeys } from '../src/journal.js';
import { claimRunOwner, STAFF } from '../src/run-identity.js';
import { scopeOf } from '../src/store-scope.js';
import { upgraded018 } from './store-seed.js';
import { legacy018 } from './legacy-018.js';
import { askQuestion, endCallOf, answersOf, callFacts } from './fixtures/question-seed.js';

/** The question an answer is for (d25 step 1: an answer is written only for a question that is waiting): the store's. */
const ask = (j: InMemoryJournal, run: string, id: string) => askQuestion(j, run, id, { kind: 'confirm' });
/** The answer the store holds for `id`. */
const rec = (j: InMemoryJournal, run: string, id: string) => answersOf(j, run, id);

describe('onay kaydı — imza', () => {
  it('karar KİM ve NE ZAMAN ile birlikte yazılır', async () => {
    const j = new InMemoryJournal();

    for (const id of ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']) await claimRunOwner(j, id, STAFF); // decisions are a run's records
    await ask(j, 'r1', 'call-1');
    await resolveApprovals(j, 'r1', { 'call-1': true }, { actor: 'ayse' });
    const r = await rec(j, 'r1', 'call-1');
    expect(r?.decision).toBe(true);
    expect(r?.actor).toBe('ayse');
    expect(r?.from).toBe('question');
    // The answer sits on the question's row (the store exposes no `at` of it: the time is not asserted here).
    const st = await scopeOf(j, 'test');
    const q = (await st.store.toolCalls.readQuestions({ ...st.at, runId: 'r1', callAddress: 'r1:tool:call-1' } as never))[0]!;
    expect(q.status).toBe('answered');
    expect(q.decision).toBe(true);
  });

  it('aktör bilinmiyorsa alan HİÇ yazılmaz — boş bir imza uydurulmaz', async () => {
    const j = new InMemoryJournal();

    for (const id of ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']) await claimRunOwner(j, id, STAFF); // decisions are a run's records
    await resolveApprovals(j, 'r2', { 'call-1': false });
    // A "no" with no question waiting is the store's (`call_denials`): recorded, with no actor made up.
    const st = await scopeOf(j, 'test');
    const rec = (await st.store.toolCalls.readAnswers({ ...st.at, runId: 'r2' })).find((a) => a.id === 'call-1');
    expect(rec?.decision).toBe(false);
    expect(rec?.actor).toBeNull();
  });
});

describe('onay kaydı — durum', () => {
  it('İŞ YAPILMADIYSA fikir değiştirilebilir: onay → ret', async () => {
    const j = new InMemoryJournal();

    for (const id of ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']) await claimRunOwner(j, id, STAFF); // decisions are a run's records
    await ask(j, 'r3', 'call-1'); // tool kaydı 'suspended' (terminal değil) — tur çökse de öyle kalır
    await resolveApprovals(j, 'r3', { 'call-1': true }, { actor: 'op' });
    const merged = await resolveApprovals(j, 'r3', { 'call-1': false }, { actor: 'op' });
    expect(merged?.['call-1']).toBe(false);
    expect((await rec(j, 'r3', 'call-1'))?.decision).toBe(false);
  });

  it('İŞ YAPILDIYSA karar dondu: sonraki cevap yok sayılır', async () => {
    const j = new InMemoryJournal();

    for (const id of ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']) await claimRunOwner(j, id, STAFF); // decisions are a run's records
    await ask(j, 'r4', 'call-1');
    await resolveApprovals(j, 'r4', { 'call-1': true });
    await endCallOf(j, 'r4', 'call-1'); // etki gerçekleşti: the call ran and succeeded on the store
    const merged = await resolveApprovals(j, 'r4', { 'call-1': false });
    // Olmuş bir işi "reddetmek" onu geri almaz; kararı değiştirmek sonucu yeniden yazmak olurdu.
    expect(merged?.['call-1']).toBe(true);
  });

  // The old "hasRun unknown -> do not change" state no longer exists: the store decides under the call row's lock and always
  // knows whether the call ran. The fact that replaces it: the row decides — not run: the answer changes; ran: it is final.
  it('hasRun bilinmiyorsa DEĞİŞTİRME → artık satır karar verir: çalışmadıysa değişir, çalıştıysa değişmez; kilit yarışında ikisi birden olmaz', async () => {
    const j = new InMemoryJournal();
    for (const id of ['r5', 'r5b', 'r5c']) await claimRunOwner(j, id, STAFF);
    // Not run: no probe is given, the row says so, the answer changes.
    await ask(j, 'r5', 'call-1');
    await resolveApprovals(j, 'r5', { 'call-1': true });
    expect((await resolveApprovals(j, 'r5', { 'call-1': false }))?.['call-1']).toBe(false);
    // Ran: no probe is given, the row says so, the answer is final.
    await ask(j, 'r5b', 'call-1');
    await resolveApprovals(j, 'r5b', { 'call-1': true });
    await endCallOf(j, 'r5b', 'call-1');
    expect((await resolveApprovals(j, 'r5b', { 'call-1': false }))?.['call-1']).toBe(true);
    // The race: a change of mind against the call's claim. Exactly one of {the no stands and nothing ran, the call ran and the yes is final}.
    for (let n = 0; n < 6; n++) {
      const run = `r5c${n}`;
      await claimRunOwner(j, run, STAFF);
      const epoch = await askQuestion(j, run, 'call-1', { kind: 'confirm' });
      await resolveApprovals(j, run, { 'call-1': true });
      const st = await scopeOf(j, 'test');
      const call = callFacts(run, 'call-1');
      const seen = (await st.store.toolCalls.readCall({ ...st.at, callId: call.callId } as never))!;
      const [, taken] = await Promise.all([
        resolveApprovals(j, run, { 'call-1': false }),
        st.store.toolCalls.takeClaim({ ...st.at, runId: run, attemptEpoch: epoch, call, claimTtlMs: 60_000, holdId: `h-${n}`, over: { state: seen.state, claimEpoch: seen.claimEpoch }, refusal: { __denied: true, reason: 'refused' } } as never),
      ]);
      const decision = (await rec(j, run, 'call-1'))?.decision;
      expect(taken.outcome === 'taken' ? decision === true : decision === false, `claim ${taken.outcome}, decision ${decision}`).toBe(true);
    }
  });

  it('aynı cevabın tekrarı bir çatışma değildir (at-least-once istemcinin re-POSTu)', async () => {
    const j = new InMemoryJournal();

    for (const id of ['r1', 'r2', 'r3', 'r4', 'r5', 'r6']) await claimRunOwner(j, id, STAFF); // decisions are a run's records
    await ask(j, 'r6', 'call-1');
    await resolveApprovals(j, 'r6', { 'call-1': true }, { actor: 'ayse' });
    const before = await rec(j, 'r6', 'call-1');
    const st = await scopeOf(j, 'test');
    const qs = () => st.store.toolCalls.readQuestions({ ...st.at, runId: 'r6', callAddress: 'r6:tool:call-1' } as never);
    const rowBefore = await qs();
    await resolveApprovals(j, 'r6', { 'call-1': true }, { actor: 'ayse', hasRun: async () => false });
    // Aynı karar yeniden yazılmaz: imza ve zaman damgası İLK cevaba ait kalır.
    expect(await rec(j, 'r6', 'call-1')).toEqual(before);
    expect(await qs()).toEqual(rowBefore);
  });
});

describe('onay kaydı — geriye uyum', () => {
  it('sahadaki ÇIPLAK boolean hâlâ bir karardır', async () => {
    // Migration yok: eski satırlar anlamını korur, yoksa yayınlanmış journalların yarısı
    // "cevap yok" diye okunur ve bekleyen her iş yeniden sorulur. The 0.18 data is upgraded; the answer is the store's.
    const { journal: j } = await upgraded018(async (old) => {
      const o = await legacy018(); // the 0.18 journal is the published 0.18's: its own owner claim writes the run's owner
      await o.durable.claimRunOwner(old, 'r7', o.durable.STAFF);
      await old.put(runKeys.tool('r7', 'call-1'), { status: 'suspended', toolName: 'pay', output: { __gnl_suspend: { toolCallId: 'call-1', toolName: 'pay', args: {}, reason: 'q', kind: 'confirm', needs: 'confirm' } } });
      await old.put(runKeys.approval('r7', 'call-1'), true);
    });
    const merged = await resolveApprovals(j, 'r7', undefined);
    expect(merged?.['call-1']).toBe(true);
    expect((await rec(j, 'r7', 'call-1'))?.decision).toBe(true);
    expect(decisionOf(true)).toBe(true);
  });

  it('harcanmış yuva (attempt kapsamı) hâlâ "cevap yok"', async () => {
    const { journal: j } = await upgraded018(async (old) => {
      const o = await legacy018();
      await o.durable.claimRunOwner(old, 'r8', o.durable.STAFF);
      await old.put(runKeys.tool('r8', 'call-1'), { status: 'suspended', toolName: 'pay', output: { __gnl_suspend: { toolCallId: 'call-1', toolName: 'pay', args: {}, reason: 'q', kind: 'confirm', needs: 'confirm' } } });
      await old.put(runKeys.approval('r8', 'call-1'), { __gnl_approval_spent: true, at: 1 });
    });
    expect(decisionOf({ __gnl_approval_spent: true, at: 1 })).toBeUndefined();
    // The spent slot is no answer on the store ...
    expect(await rec(j, 'r8', 'call-1')).toBeUndefined();
    // Ve insanın TAZE cevabı onu devralır (mevcut davranış korunuyor) — soru yeniden sorulmuşsa.
    await resolveApprovals(j, 'r8', { 'call-1': true }, { actor: 'ayse' });
    expect((await rec(j, 'r8', 'call-1'))?.decision).toBe(true);
  });

  it('tanınmayan bir satır ONAY olarak okunmaz', async () => {
    // Bozuk/yabancı bir değerin "evet" sayılması, sessizce çalışan bir yan etki demektir.
    expect(decisionOf({ decision: true })).toBeUndefined(); // v yok
    expect(decisionOf('true')).toBeUndefined();
    expect(decisionOf(null)).toBeUndefined();
    expect(decisionOf(undefined)).toBeUndefined();
    // İLERİ SÜRÜM: kaydı daha yeni bir GNL yazmış. Şekli tanımıyoruz; içindeki `true`'yu "evet" diye
    // okumak, anlamını bilmediğimiz bir alana dayanarak yan etki çalıştırmak olurdu.
    expect(decisionOf({ v: 2, decision: true })).toBeUndefined();
    // BOZUK karar: sürüm doğru ama `decision` boolean değil. Truthy bir string'in "evet" sayılması
    // tam da sessizce çalışan yan etki demektir.
    expect(decisionOf({ v: 1, decision: 'yes' })).toBeUndefined();
  });
});
