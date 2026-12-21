// ÇÖKME DÖNGÜSÜNÜN DE BİR TAVANI VAR.
//
// İki merdiven aynı yere çıkıyor ama biri korkuluksuzdu. `failed` kaydı `attempts` sayıyor ve
// `maxRetries`'e varınca kalıcı olarak duruyor. Bayat `running` kaydı — yani "çalıştı ama sonucu
// yazamadan öldü" — hiçbir şey saymıyordu: her devralma taze bir `{status:'running', startedAt}`
// damgalıyor, sayaç sıfırlanıyordu. Sonuç: kilitlenmiş bir çalıştırıcı ne kadar tur atarsa aracı o
// kadar kez çalıştırıyor.
//
// Bu FARK ETMESİ zor olan cinsten, çünkü hata mesajı yok. Araç düşmüyor, patlamıyor; sadece her
// turda bir kere daha koşuyor. Yan etkili araçta H7 kapısı zaten durduruyordu (onay yoksa devralma
// yok) — ama `idempotent: true` diyen araçta kapı bilerek açık: "tekrarı zararsız" beyanı,
// "sınırsız tekrarı zararsız" demek değil. Sağlayıcı tarafında hız sınırı, kota ve ücret var.
//
// Ölçüm şöyle kuruluyor: execute HİÇ çözülmüyor ve çağrı sahipsiz bırakılıyor — bir işlemin
// tool'un ortasında ölmesinin birebir izi. Geriye bayat bir `running` kalıyor, bir sonraki tur onu
// devralıyor.
import { describe, it, expect } from 'vitest';
import { durableTool } from '../src/durable-tool.js';
import { InMemoryStorage, RetryLimitExceededError } from '../src/index.js';
import { InMemoryJournal } from '../src/journal.js';
import type { DurableCtx, ToolJournalRecord } from '../src/journal.js';
import { anotherProcess, aroundEach } from './own-journal.js';
import { readToolEntry, seedRun, seedRunningCall } from './store-seed.js';
import { openedStore, portIfAny } from '../src/bundled-store.js';
import { scopeOf } from '../src/store-scope.js';
import { ageClaim } from './store/tool-calls/fixture.js';

const KEY = 'call-1';

/**
 * One round: call the tool and kill its process in the middle of execute (a crash). A dead process
 * never writes to the journal again — nor renews its claim (holdClaim). A hanging execute alone is not
 * a death: in a live process it keeps its claim, and modelled that way the "crash" rounds raced a live
 * attempt.
 */
async function crashOnce(journal: any, runId: string, tool: any, ctx?: Partial<DurableCtx>) {
  // The store is open before the round: a fresh store's first open (its side database, measured ~2 s under
  // load) is not part of the round's 12 ms claim window (C4-reds (D), the same cause as a-session-blip).
  await openedStore(portIfAny(journal)!.store);
  let dead = false;
  // The dying process's journal: another process's on the same store (own-journal.ts; a hand-made Proxy has no
  // port, PL75d). An in-memory store has no process liveness, so nothing is removed that was there.
  const deadAfterBody = anotherProcess(journal, (real) =>
    aroundEach(real, (_p, v) => (...args: unknown[]) => (dead ? new Promise(() => {}) : v(...args))));
  const dies = { ...tool, execute: (...a: unknown[]) => { dead = true; return tool.execute(...a); } };
  const c = { journal: deadAfterBody, runId, claimTtlMs: 1, ...ctx } as DurableCtx;
  const before = JSON.stringify(await readToolEntry(journal, runId, `${runId}:tool:${KEY}`).catch(() => undefined));
  // Bilerek await EDİLMİYOR: çağrı askıda kalır, kayıt 'running' olarak journal'da durur.
  void durableTool(dies, c, 'senkronEt').execute!({ n: 1 }, { toolCallId: KEY }).catch(() => {});
  // The round is over when the store shows it: the record's stamp changed (a fixed 12 ms sleep raced the store's first open and
  // the claim's write under load). A round past the ceiling writes nothing new, so the wait is bounded; then the 1 ms ttl is past.
  const stamp = async () => JSON.stringify(await readToolEntry(journal, runId, `${runId}:tool:${KEY}`).catch(() => undefined));
  const until = Date.now() + 400;
  while (Date.now() < until && (await stamp()) === before) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 15)); // the body has started (the process is dead); no renewal is in flight any more
  // The dead process's claim is stale at once, by the store's own clock: not left to a 1 ms ttl racing the next round's read.
  const sc = await scopeOf(journal, 'crashOnce');
  for (const row of await sc.store.toolCalls.listRunCalls({ ...sc.at, runId })) {
    if (row.state === 'running') await ageClaim(sc.store, sc.at.orgId ?? '', row.callId, 60_000);
  }
}

function hangingTool(extra: Record<string, unknown>) {
  let started = 0;
  return {
    tool: { ...extra, execute: async () => { started++; return new Promise(() => {}); } } as any,
    started: () => started,
  };
}

describe('bayat running merdiveninin tavanı', () => {
  it('idempotent araç sınırsız yeniden koşmaz — maxRetries burada da geçerli', async () => {
    const journal = new InMemoryStorage().runs;
    const { tool, started } = hangingTool({ idempotent: true, sideEffect: false });

    for (let i = 0; i < 6; i++) await crashOnce(journal, 'cl-1', tool);

    // maxRetries varsayılanı 3. Bir çöküş döngüsü 6 tur attı; araç TAM 3 kez koşmalı.
    // Alt sınır da iddia ediliyor bilerek: bellek-içi kurulum deterministik, yani "en fazla 3"
    // yazmak zincir HİÇ koşmasa da yeşil kalan bir iddiaydı — tavanı ölçerken tabanı düşürüyordu.
    expect(started(), 'her çöküş turu aracı bir kez daha koşturdu — sayaç yok').toBe(3);
  });

  it('tavana varınca SUSMAZ — RetryLimitExceededError ile söyler', async () => {
    const journal = new InMemoryStorage().runs;
    const { tool } = hangingTool({ idempotent: true, sideEffect: false });
    for (let i = 0; i < 4; i++) await crashOnce(journal, 'cl-2', tool);

    // Tavanın üstünde yapılan yeni bir çağrı sessizce hiçbir şey yapmamalı; ne olduğunu söylemeli.
    const ctx = { journal, runId: 'cl-2', claimTtlMs: 1 } as DurableCtx;
    await expect(durableTool(tool, ctx, 'senkronEt').execute!({ n: 1 }, { toolCallId: KEY }))
      .rejects.toBeInstanceOf(RetryLimitExceededError);
  });

  it('sayaç kayıtta GÖRÜNÜR — çöküş turları journal’dan okunabilir', async () => {
    // Teşhis edilebilirlik: "kaç kere çöktü" sorusunun cevabı kaydın içinde olmalı, yoksa tavan
    // vurduğunda kimse nedenini bulamaz.
    const journal = new InMemoryStorage().runs;
    const { tool } = hangingTool({ idempotent: true, sideEffect: false });
    await crashOnce(journal, 'cl-3', tool);
    await crashOnce(journal, 'cl-3', tool);
    const rec = await readToolEntry(journal, 'cl-3', 'cl-3:tool:' + KEY) as ToolJournalRecord | undefined;
    expect(rec?.status).toBe('running');
    expect((rec as { attempts?: number }).attempts).toBe(2);
  });

  it('çöküşten sonraki HATA aynı sayacı sürdürür — merdiven sıfırlanmaz', async () => {
    // Önce çökme, sonra düzgün bir throw: ikisi ayrı sayaç tutarsa tavan hiç dolmaz.
    const journal = new InMemoryStorage().runs;
    const { tool } = hangingTool({ idempotent: true, sideEffect: false });
    await crashOnce(journal, 'cl-4', tool);
    await crashOnce(journal, 'cl-4', tool); // running.attempts = 2

    const boom = { idempotent: true, sideEffect: false, execute: async () => { throw new Error('patladı'); } } as any;
    const ctx = { journal, runId: 'cl-4', claimTtlMs: 1 } as DurableCtx;
    await expect(durableTool(boom, ctx, 'senkronEt').execute!({ n: 1 }, { toolCallId: KEY })).rejects.toThrow('patladı');

    const rec = await readToolEntry(journal, 'cl-4', 'cl-4:tool:' + KEY) as ToolJournalRecord | undefined;
    expect(rec?.status).toBe('failed');
    expect((rec as { attempts?: number }).attempts, 'çöküş turları unutuldu, sayaç 1’e döndü').toBe(3);
  });

  it('NARROW RACE: two workers over one stale claim at once: the count only moves forward (it is the store\'s take that counts, once, under its lock)', async () => {
    // 0.18 read the count twice (the ladder's decision, then the takeover stamp), so a worker landing between the reads could rewind it.
    // Today the count is the claim's own: the store's take answers the attempt number under the run's lock (durable-tool.ts `holder.attempt`),
    // and the catch writes that number. A rewind would show as a final count below the bodies that started.
    const journal = new InMemoryStorage().runs;
    await seedRunningCall(journal, 'cl-race', await seedRun(journal, 'cl-race'), KEY, { toolName: 'senkronEt', claimTtlMs: 30_000, ageMs: 120_000 });
    let started = 0;
    const boom = { idempotent: true, sideEffect: false, maxRetries: 50, execute: async () => { started++; throw new Error('boom'); } } as any;
    const ctx = { journal, runId: 'cl-race', claimTtlMs: 1 } as DurableCtx;
    const run = () => durableTool(boom, ctx, 'senkronEt').execute!({ n: 1 }, { toolCallId: KEY }).then(() => 'ok', (e: Error) => e.message);
    const out = await Promise.all([run(), run()]);
    expect(started, 'at least one worker took the stale claim and ran the body').toBeGreaterThan(0);
    expect(out.some((m) => /boom/.test(String(m))), 'a worker that ran the body saw its error').toBe(true);
    const rec = await readToolEntry(journal, 'cl-race', 'cl-race:tool:' + KEY) as ToolJournalRecord | undefined;
    expect(rec?.status).toBe('failed');
    expect((rec as { attempts?: number }).attempts, 'the seeded attempt plus every body that started: never rewound').toBe(1 + started);
  });

  it('TEK çöküş hâlâ devralınıyor — tavan normal kurtarmayı engellemiyor', async () => {
    const journal = new InMemoryStorage().runs;
    let ran = 0;
    const ok = { idempotent: true, sideEffect: false, execute: async () => { ran++; return { ok: true }; } } as any;
    await seedRunningCall(journal, 'cl-5', await seedRun(journal, 'cl-5'), KEY, { toolName: 'senkronEt', claimTtlMs: 30_000, ageMs: 120_000 });
    const ctx = { journal, runId: 'cl-5' } as DurableCtx;
    await durableTool(ok, ctx, 'senkronEt').execute!({ n: 1 }, { toolCallId: KEY });
    expect(ran).toBe(1);
  });
});
