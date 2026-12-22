// KİŞİ SİLME, KİŞİNİN YAPTIKLARINA DA ULAŞIR.
//
// `purgeResource` üç öneki siliyordu: `xid:res:`, `lesson:res:`, `suggstats:lesson:res:`. Üçünün de
// ANAHTARI kişinin adını taşıyor, yani bir önek süpürmesi onları bulur. Ama kişinin YAPTIĞI her şey
// KOŞUMLARININ altında yaşıyor — askıdaki tool kaydı ve ham `args`, donmuş `:input` (prompt +
// resourceId), onay kararları, override izi, incident'lar. Bu anahtarların hiçbiri resourceId'yi
// anmıyor, dolayısıyla hiçbir önek onlara ulaşmıyordu: silme talebinden sonra kişinin siparişleri,
// istemleri ve insan cevapları journal'da kalıyordu.
//
// Bulma aracı zaten vardı — `listRunsPaged({ resourceId })` — ve tam bu sweep'in ihtiyacı olan
// `:input` alanını okuyor. Yani boşluk "yapamıyoruz" değil, "kimse bağlamamış"tı.
//
// DOĞUM YOLLARI BU YÜZDEN ÖNEMLİ: sahibini hiç kaydetmemiş bir koşum (delegasyon, ağ, iş akışı,
// batch, rollover — hepsi bu turda düzeltildi) bu sayımda GÖRÜNMEZ, yani silme sessizce yarım kalır.
// Yarısını atlayan bir silme, reddeden bir silmeden kötüdür: kimse "gitti" denen şeyi aramaz.
import { describe, it, expect } from 'vitest';
import { InMemoryJournal } from '../src/journal.js';
import { purgeResource } from '../src/retention.js';
import { StorePortMissingError } from '../src/store/errors.js';
import { runDurable } from '../src/run.js';
import { frozenRequestOf } from '../src/run-identity.js';
import { stepCountIs } from 'ai';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from './mock.js';
import { threadStateOnStore } from './store-side-rows.js';
import { seedPersonal, sysOf } from './store-suggestion-rows.js';

// PL135: the run's frozen input (prompt + owner) is the store's `runs`/`run_details` rows, read as `frozenRequestOf`
// (the `<id>:input` key is no longer written).
const frozen = (j: InMemoryJournal, id: string) => frozenRequestOf(j, id);

const go = (journal: InMemoryJournal, o: Record<string, unknown>) =>
  runDurable({ journal, model: createMockModel(async () => finalTextResult('ok')), prompt: 'gizli istem', ...o } as any);

describe('purgeResource koşumlara ulaşır', () => {
  it("kişinin koşumu, donmuş girdisi ve thread durumu silinir", async () => {
    const journal = new InMemoryJournal();
    // Thread kapsamlı dedup durumu: bir tool çağrısı thread'in kapsamında yan satır (dup işaretçisi) bırakır.
    const tools = { createRecord: { sideEffect: true, execute: async () => ({ ok: 1 }) } };
    const model = createMockModel(async ({ prompt }: any) =>
      countToolResults(prompt) === 0 ? toolCallResult('createRecord', 'c1', { sku: 'X' }) : finalTextResult('ok'));
    await go(journal, { runId: 'pr-1', resourceId: 'u-ayse', threadId: 't-ayse', model, tools, stopWhen: stepCountIs(6),
      limits: { sideEffectDuplicates: { action: 'suspend', scope: 'thread' } } });

    expect(await frozen(journal, 'pr-1')).toBeDefined();
    expect((await threadStateOnStore(journal, 't-ayse')).rows, 'thread durumu hiç yazılmadı: silme testi boş kalır').toBeGreaterThan(0);
    const own = async () => (await journal.readRun('pr-1')).length;
    expect(await own(), 'koşumun kendi satırları yoktu: silme testi boş kalır').toBeGreaterThan(0);
    await purgeResource(journal, 'u-ayse');

    expect(await frozen(journal, 'pr-1'), 'donmuş girdi (istem + sahip) kaldı').toBeUndefined();
    expect((await threadStateOnStore(journal, 't-ayse')).rows, 'thread durumu kaldı').toBe(0);
    expect(await own(), 'koşumun kendi satırları kaldı').toBe(0);
  });

  it('BAŞKASININ koşumuna dokunmaz', async () => {
    const journal = new InMemoryJournal();
    await go(journal, { runId: 'pr-2', resourceId: 'u-ayse', threadId: 't-a' });
    await go(journal, { runId: 'pr-3', resourceId: 'u-mehmet', threadId: 't-m' });
    await purgeResource(journal, 'u-ayse');
    expect(await frozen(journal, 'pr-2')).toBeUndefined();
    expect(await frozen(journal, 'pr-3'), 'komşunun koşumu silindi').toBeDefined();
  });

  it('sahipsiz koşum bulunamaz — bu SINIR, kod bunu bilerek söylüyor', async () => {
    // Sayım `:input.resourceId` üzerinden. Sahibini kaydetmemiş bir koşum bu listede yoktur ve
    // silinmez. Bu testin varlık sebebi: sınırı GÖRÜNÜR kılmak. Doğum yollarının sahibi yazması
    // bu yüzden bir "temizlik" değil, silmenin ön koşulu.
    const journal = new InMemoryJournal();
    await go(journal, { runId: 'pr-4' }); // sahipsiz
    await purgeResource(journal, 'u-ayse');
    expect(await frozen(journal, 'pr-4')).toBeDefined();
  });

  it('mağazasız (sarmalanmış) bir journal REDDEDİLİR ve hiçbir şey silinmez — eski "üç önek" düşüşü kalktı', async () => {
    // CHANGELOG: "`purgeResource` on a journal with no store port is refused (`StorePortMissingError`)". Silme talebini
    // sessizce yarım yapmak (eski düşüş) yerine açıkça reddeder; kişinin store'daki satırları yerinde kalır.
    const base = new InMemoryJournal();
    await seedPersonal(base, 's-1', 'u-ayse', 'approved');
    const mine = async () => { const { sys, at } = await sysOf(base); return (await sys.listPersonRecords({ ...at, namespace: 'lesson' })).filter((r) => r.subjectId === 'u-ayse'); };
    expect((await mine()).length, 'kişinin kaydı hiç yazılmadı: test boş kalır').toBeGreaterThan(0);
    const bare = new Proxy(base, { get: (t, k) => (k === 'listRunsPaged' ? undefined : (t as any)[k]) });
    await expect(purgeResource(bare as any, 'u-ayse')).rejects.toBeInstanceOf(StorePortMissingError);
    expect((await mine()).length, 'reddedilen silme yine de sildi').toBeGreaterThan(0);
  });
});
