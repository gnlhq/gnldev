# GNL — Correct Durable Agents

[English](./README.md) · **Türkçe**

**GNL, TypeScript için tam bir agent framework'ü; temelinden dayanıklı.** Çalışma zamanı, HTTP sunucusu,
Studio, iş akışları, RAG, bellek, değerlendirme, yetkilendirme, kanallar — hepsini kullan. Ya da sadece
çekirdeği mevcut agent'ına tak: yan etkili bir araç çağrısı asla iki kez çalışmaz, çöken bir koşu kaldığı
yerden devam eder. Ne kadarını kullanırsan, o kadar çok iş senin yerine yapılır.

- **Framework'ün tamamı:** ajanları `createGnl` ile kaydet, `createRestApi` ile sun (REST + OpenAPI +
  SSE), Studio'da izle ve onayla, [aşağıdaki paketleri](#paketler) ihtiyaç oldukça ekle — her biri
  çekirdeğin garantilerini taşır.
- **Sadece çekirdek:** mevcut agent'ında `generateText` yerine `runDurable` kullan, aşağıdaki gibi.
  Başka bir şey değişmez: aynı model, aynı araçlar, senin veritabanın.

**Nereden başlanır:** [GNL ile bir uygulama kur](./docs/BUILD-AN-APP.tr.md) — hangi ihtiyaç için hangi parça, proje düzeni, bir uygulamanın açılıp kapanma sırası ve sık yapılan hatalar. Her export'un imzası ve varsayılanları: [API başvurusu](./docs/api/README.md). Birinden ötekine adım adım: [Çekirdekten tam framework'e](./docs/CORE-TO-FRAMEWORK.tr.md).

Vercel AI SDK üstüne kurulu; AI SDK'nın agentic loop'unu (`generateText`/`streamText` + `tools`)
değiştirmez: **yan etkili bir tool çağrısı ASLA sessizce iki kere olmaz.** Bunun kesin anlamı **"exactly-once
effect"**tir — çağrı-bazlı dedup + güvenli-varsayılan; garantinin tam adı
[**yan etkiler için at-most-once**](./packages/durable/README.md#what-never-charged-twice-actually-means):
`recover()`/`idempotencyKey` ile garanti sağlayıcının
kendisine kadar uzanır, belirsizlikte (crash sonrası ya da yan etkili araç hata fırlattıktan sonra sonuç bilinmiyorsa) sessiz tekrar yerine **sonuç sorusu**: önce `recover()`, sonra `idempotent: true`, sonra `gnl pending`'de bir insan.
AI SDK biliyorsan bunu da biliyorsun.

```ts
import { runDurable, gnlTool } from '@gnldev/durable';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { openai } from '@ai-sdk/openai';
import { tool } from 'ai';
import { z } from 'zod';

const chargeCard = gnlTool(
  tool({
    description: 'Müşterinin kartını çek',
    inputSchema: z.object({ amount: z.number() }),
    execute: async ({ amount }) => payments.charge(amount),
  }),
  {
    sideEffect: true,      // para hareket ediyor — çökme ya da hata sonrası tahminle asla yeniden çalışmaz
    idempotency: 'args',   // model aynı işi yeni bir toolCallId ile yeniden planlasa da tekrar çalışmaz
  },
);

const res = await runDurable({
  runId: 'order-123',                       // BU İŞİN kimliği (bir orderId) — asla sessionId değil
  journal: new SqliteStorage('runs.db').runs,
  model: openai('gpt-4o'),
  tools: { chargeCard },
  prompt: 'Siparişi iptal et, benzer ürün öner',
});
// Çökme sonrası: AYNI runId ile tekrar çağır → kart 2. kez çekilmez. Tamamlanan adımlar journal'dan
// replay edilir; yalnızca bitmemiş olan yeniden koşar. Çökme, tahsilat yapıldıktan SONRA ama journal'a
// yazılmadan ÖNCE açılan pencereye denk geldiyse resume tahminde bulunmaz — OutcomeUnknownError
// FIRLATIR (koşu bekler, bir insana sorulur); aşağıdaki "Dürüst konumlandırma" bölümüne bak.
```

> **Bir kimlik bir İŞTİR, bir oturum değil.** `runDurable` ham yüzeydir: verdiğin string kimliğin
> kendisidir, yani oraya bir konuşma id'si koymak sonraki her turu ilk turun replay'ine çevirir.
> `createGnl` ve HTTP adaptörlerinde ise işi adlandırırsın (`workKey`) ve id'yi motor türetir:
> [Work identity](./packages/durable/README.md#work-identity-workkey).

## Neden? (koz — code-verified)
Agent framework'lerinde durability ya yok ya da **opak snapshot** düzeyinde (ör. policy'ye tabi bir durable agent'ın
step-snapshot'ı — eşzamanlı resume'da çift çalıştırmayı engelleyen atomik claim yok, bir adımdan replay/fork yok; retry'da
idempotency kullanıcıya bırakılır → çift-tahsilat riski). GNL'in tek ama keskin farkı: **aynı iş asla sessizce iki
kez yapılmaz** — aynı tool çağrısı (`toolCallId`) ASLA sessizce iki kez çalışmaz (çağrı-bazında, CAS-garantili tek yürütme);
opt-in `idempotency: 'args'` ile aynı
**argümanlar** da sessizce iki kez çalışmaz — model aynı işi yepyeni bir `toolCallId` ile yeniden planlasa bile (sahadaki baskın
duplicate vakası, aşağıya bak); sonucu belirsiz kalan bir çağrı önce
`recover()` ile sağlayıcıya sorulur, hâlâ belirsizse sessizce tekrar etmek yerine **bekleyip bir insana ("oldu mu?") sorulur**.
Aracın, motorun enjekte ettiği `idempotencyKey`'i aşağıya taşıdığı (ya da `recover()` cevapladığı) kurulumda zincir
uçtan uca tam-bir-kez'e tamamlanır — bu ortak bir garantidir ve öyle söylenir ("asla iki kez tahsil edilmez"
ifadesinin [gerçek anlamı](packages/durable/README.md#what-never-charged-twice-actually-means))
— **+ deterministic replay + time-travel.** Her özellik tek bir `Journal` arayüzü üstüne kurulur → bu garantileri
**miras alır.**

### LLM-aware idempotency (`idempotency: 'args'`)
Sahada belgelenmiş çift-yan-etki vakalarının çoğu crash-replay'den değil, LLM'in aynı işi **yeni** bir
`toolCallId` ile yeniden planlamasından doğar (belgelenmiş bir AI SDK deseni: aynı tool tek turda 5 kez, *"Tool call
ids are different"*). Çağrı-anahtarlı exactly-once — her durable motorunki, bizim varsayılanımız dahil —
bu vakaya tanım gereği kördür. Tool başına opt-in yap, GNL journal anahtarını `toolCallId` yerine
**argümanlardan** türetsin:

```ts
import { gnlTool } from '@gnldev/durable';
import { tool } from 'ai';

const tools = {
  charge: gnlTool(
    tool({ description: 'Siparişi tahsil et', inputSchema: z.object({ orderId: z.string() }), execute: chargeCard }),
    {
      idempotency: 'args',                       // varsayılan: 'call' (toolCallId-anahtarlı, değişmedi)
      // ya da mantıksal anahtarla: idempotencyKey: (input) => input.orderId,
    },
  ),
};
```

Tüm duplicate'ler — aynı adım içindeki eşzamanlı olanlar dahil (hata almak yerine kazananın sonucunu
bekler) — TEK çalıştırmaya iner; kalanlar journal'daki çıktıyı alır. Dedup penceresi varsayılan olarak
run-scoped'tır; `idempotencyWindow: 'cross-run'` ile aynı argümanlar (ya da mantıksal anahtar, ör.
`orderId`) **tüm** run'lar arasında bir kez çalışır — retry'lanan işler ve yeniden tetiklenen agent'lar
dahil. Bu tekrarlanan-toolCallId desenini uçtan uca yeniden üretip engellendiğini gösteren kanıt testi:
`packages/durable/test/args-idempotency.test.ts`.

#### AI SDK drop-in: `withIdempotency` — `runDurable` olmadan
Zaten düz bir `generateText`/`streamText` + `tools` loop'undasın ve `runDurable`'a geçmek istemiyorsan?
Tool haritasını sarmalaman yeter — aynı çağrı noktaları, aynı loop:

```ts
import { withIdempotency, InMemoryJournal } from '@gnldev/durable';
// ya da: const journal = new SqliteStorage('runs.db').runs;

const tools = withIdempotency(rawTools, {
  journal: new InMemoryJournal(),
  // window varsayılanı 'cross-run' → bir orderId hangi çağrı/run'dan gelirse gelsin bir kez tahsil edilir
  // window: 'run', runId: 'order-123',        // dedup'ı tek run'a daralt
  // key: (name, args) => (args as any).orderId, // mantıksal anahtarla dedup
});
```

**Dürüst sınır:** bu katman sana *"aynı argüman iki kez çalışmaz"*ı verir — happy-path dedup ve cross-run
tek-çalıştırma tam çalışır. Tam durability'yi vermez: loop entegrasyonu olmadan blocked/retry/approval
merdiveni (crash-recovery, approval gating) standalone modda suspend etmek yerine **THROW eder**. Bunlar
için `runDurable` gerekir. Çalışan örnek (API key gerekmez): `examples/showcase/src/ai-sdk-idempotency.ts`;
testler: `packages/durable/test/with-idempotency.test.ts`.

| Sadece bizde | Parite (+durable twist) |
|---|---|
| [at-most-once](./packages/durable/README.md#what-never-charged-twice-actually-means) tool/model/MCP/RAG yan etkisi · **LLM-aware args-bazlı idempotency** (`idempotency: 'args'` / `idempotencyKey` — modelin aynı çağrıyı yeni `toolCallId` ile yeniden planlamasını dedup'lar) · deterministic replay (opt-in `replay: 'strict'` → **tool argümanı** kayması `DivergenceError` fırlatır; **model adımı** kayması strict'te bile yalnız `console.warn` eder, lenient varsayılanda hiç kontrol edilmez — replay dayatılan kısıt değil, **opt-in güvence**) · time-travel + fork · **deterministik model fallback** (kazanan journal'a yazılır, resume yapışır) · **org-scoped journal** (`withOrg` — organizasyon izolasyonu + aynı garantinin mirası) · **edge-native**: çekirdek **503,0 KiB gzip**, AI SDK dahil **586,1 KiB gzip** = CF Workers ücretsiz limitinin (3 MiB) %19,1'i (`pnpm --filter @gnldev/showcase bundle` ile ölçülür — esbuild, minify, esm/browser) · durable queue (heartbeat'li lock renew) · event bus (exactly-once işaretleme + at-least-once teslim) · network-ötesi A2A (opt-in HMAC-SHA256 imza) · idempotent OTEL · cross-run cache · dış-çağrı **zaman aşımları** (`timeouts: {modelStepMs,toolMs,claimTtlMs}` → `StepTimeoutError`) · **fail-closed auth** (her ortamda, kim olduğunu söyleyen bir şey yoksa her kapı başlamayı reddeder; açık erişim tek adlı seçenek: `allowOpenAccess: true`) · **onay (approval) kararları journal'da first-class** (onaylandı-ama-tool-çalışmadan-crash senaryosunda resume kararı `approvals` parametresi verilmese bile journal'dan uygular) · **onay, sonucu bilinmeyen çağrıyı asla yeniden çalıştırmaz**: süreci ölen ya da gövdesi hata fırlatan (fırlatılan her değer, `timeouts.toolMs` sınırı dahil) yan etkili bir çağrı, eski bir onaya dayanarak bir daha çalıştırılmaz; etkiden önce mi sonra mı olduğunu gnl ayırt edemez, bu yüzden önce aracın `recover()`'ını sorar, sonra `idempotent: true`'ya bakar, sonra bir insana sorar (`gnl pending`). `ToolDidNotRunError` fırlatan araç "hiçbir şey yapılmadı" demiş olur: bu model için düz bir hatadır | agent loop · **requestContext DI** (dinamik model/system/tools) · memory (recall/schema-WM/thread/OM) · workflows (evented) · MCP (client+server) · evals (+datasets) · auto-REST/OpenAPI (409/422 resumable sözleşmesi) · processors · RAG (+rerank) · cost ledger |

## Gereksinimler

**Node.js 22.13 veya üstü.** Varsayılan depolama `node:sqlite` kullanıyor; modül 22.5'te bayrak arkasındaydı, import edilebilir hâle 22.13'te geldi —
daha eski bir çalışma zamanında ilk koşu `ERR_UNKNOWN_BUILTIN_MODULE: No such built-in module: node:sqlite` ile başarısız olur.
Node 20 LTS'teyseniz ya yükseltin ya da `journal`'ı `@gnldev/durable/postgres`'e
yönlendirin. Depo pnpm 10 ile geliştiriliyor ve test ediliyor.

## Hızlı başlangıç (DX)
Tek yol, üç komut (mock model — API key gerekmez):
```bash
npm create gnl@latest my-agent    # tek kapı, en fazla dört soru — hepsi --yes ile atlanabilir
cd my-agent && pnpm install
pnpm dev                          # REST API + Studio Playground (tek port). Aç: http://localhost:3000/studio
                                  # (REST API `/` altına mount'lu ve index route'u yok — çıplak `/` 404 döner)
```
**Zaten bir uygulaman mı var?** Kökünde `npx @gnldev/cli init` koş (`gnl` binary'si `@gnldev/cli` içindedir; bağımlılık olunca `npx gnl …` çalışır): projeyi tanır (`package.json`) ve yalnız
*yeni* dosyalar yazar — `gnl.config.ts`, `src/agents/`, `src/tools/` — seninkilere asla dokunmaz; manifest'i
düzenlemek yerine ekleyeceğin `pnpm add` satırını basar.
**Mock'tan gerçek modele:** `npx gnl add model <nvidia|openai|anthropic|openai-compatible>` sağlayıcı
dosyasını mock'un yanına yazar ve değiştireceğin tek import satırını söyler; anahtar `.env`'e girer —
`gnl dev`/`studio` açılışta yükler (shell'den gelen değer her zaman kazanır).
(Klondan çalışmak istersen: `pnpm install && pnpm -r build`, sonra aynı komutlar `examples/` içinden.)
Frontend'den type-safe çağrı:
```ts
import { GnlClient } from '@gnldev/client';                 // veya: '@gnldev/client/react' → useChat
const gnl = new GnlClient({ baseUrl: 'http://localhost:3000' });
const { text } = await gnl.run('assistant', { prompt: 'merhaba' });
for await (const ev of gnl.stream('assistant', { prompt: 'akış' })) { /* text-delta… */ }
```

## Paketler
`packages/` altında **31** manifest var; bunların **30**'u Apache-2.0 ile npm'e çıkar. Çıkmayan tek paket,
depo yükseltme testlerini tutan ve dağıtılmayan `@gnldev/upgrade-tests`. Geliştirmede var olan iki
paket başka kanaldan dağıtılır: paralı auth katmanı (`@gnldev/auth-ee`), kendi lisansıyla, burada
`@gnldev/auth`'un tanımladığı aynı `AuthProvider` arayüzünü uygular; bir de yönetilen bir çalışma
zamanı için paketleyici, ki onun yayınlanacağı bir registry yok. Bu ağaçtaki hiçbir şey ikisine de
bağlı değil. Aşağıdaki tablo doğrudan kullandığınız paketleri kapsar.

Üçü bir uygulamadan çağrılmaz: `@gnldev/options` (bir fonksiyonun almadığı seçenek adının reddedilmesi
kuralı), `@gnldev/semantic-qualify` (semantik hakemin geçmesi gereken sınav) ve `@gnldev/studio-ui`
(Studio'nun hazır derlenmiş ön yüzü).

| Paket | Ne |
|---|---|
| **`@gnldev/durable`** | Çekirdek: `runDurable`/`resumeRun`/`streamDurable` · `durableTool`/`withDurableModel` · journal (memory/**sqlite/libsql/postgres/mysql-mariadb/mongodb**) · `createGnl`+model-router · `createAgentTool` + **dinamik ağ (`runNetwork`, CAS-frozen routing)** · `getRunCost` · `reconstructState`/`forkRun` · run-lock (**atomik takeover: `putIfMatch`**) · `rolloverRun` (dönem devri) · retention (`sweepRuns`/`sweepLog`/`sweepThreads` — yalnız journal kapsamı; `WorkStore` kuyruk/olay defterinin süpürücüsü yok) · özyinelemeli `purgeRun` · disk geri kazanımı `compact()` · **`timeouts` (`modelStepMs`/`toolMs`/`claimTtlMs`) → `StepTimeoutError`** |
| **`@gnldev/memory`** | `AgentMemory`: recall (messageRange/threshold/filter/resource-scope) · schema WM + `updateWorkingMemory` tool · thread CRUD/clone · observational memory (Observer/Reflector, pluggable tokenizer) · MessageList |
| **`@gnldev/rag`** | vector store (dev: in-memory · **prod: pgvector**) · **`chunkText`/`chunkDocuments`** (recursive/markdown/character) · **`GraphRag`** (benzerlik-grafı retrieval) · `createRagTool` · `llmReranker` · `SemanticMemory` |
| **`@gnldev/workflow`** | then/parallel/branch · foreach/loop · **`retry` (bildirimsel retry-policy, sayaç journal'da)** · `wf.runResumable()` (top-level export değil, `Workflow` **metodu**) + `sleep`/`waitFor` (evented/scheduled) |
| **`@gnldev/processors`** | piiRedactor · moderationProcessor · toolFilter · **`toolSearch` (semantik tool seçimi, journal'lı)** · tokenLimit · promptInjectionDetector · outputLimit |
| **`@gnldev/evals`** | **16 hazır scorer** — 8 LLM-hakem (faithfulness/hallucination/…), 4 modelsiz metin scorer'ı, 3 kural-tabanlı scorer (exactMatch/contains/regexScore) + embeddingSimilarity (embedding fonksiyonunu siz verirsiniz) · llmJudge · `scoreRun` · `evalDataset` (resumable) · **`createDatasetsManager`** (versiyon geçmişi + deney `compare`) |
| **`@gnldev/mcp`** | MCP client (`mcpTools`) **+ server** (`createMcpServer`, taşımanın doğruladığı çağırana göre anahtarlanan sunucu-tarafı journal dedup) |
| **`@gnldev/server`** | `createRestApi` + OpenAPI · **fail-closed auth** (hiçbir provider yapılandırılmamışsa kurulum her ortamda hata verir; bilinçli açık erişim `allowOpenAccess: true`) · **409/422 resumable sözleşmesi** (blok/limit hataları `BLOCKED_ERROR_CODES` tek kaynağından `resumable`/`retry` ayrımıyla döner) |
| **`@gnldev/otel`** | `exportRunToOtlp` + **`otlpPresets`** (Langfuse/Braintrust/Honeycomb/Datadog/Collector + jenerik API-key OTLP) · **canlı mod** (`@gnldev/otel/live`) |
| **`@gnldev/queue`** | durable job queue + worker · **heartbeat'li lock renew** (uzun handler'larda takeover'ı önler) + boş-poll backoff (varsayılan açık; `backoff: false` kapatır) |
| **`@gnldev/events`** | event bus (fan-out) — exactly-once işaretleme + at-least-once teslim; handler idempotent olmalı · **ölü-mektup** (`maxAttempts`/`retryDelayMs` ile aralıklı yeniden denemeler, sonra tüketici başına karantina — `listDeadEvents`/`retryDeadEvent`, Studio'da görülüp serbest bırakılabilir) · boş-poll backoff (varsayılan açık) |
| **`@gnldev/scheduler`** | workflow'lar için cron / aralık / tek-seferlik tetikleyiciler (`scheduleWorkflow`, `createScheduler`); birden çok poller aynı takvimi paylaşabilir, bir slot asla iki kez ilerletilmez |
| **`@gnldev/auth`** | her kapının konuştuğu auth sözleşmesi + `roleAuth` (dört kimlik sınıfı, `signSubjectToken` ile senin imzaladığın `endUsers` token'ları); her kapı kapalı başlar |
| **`@gnldev/channels`** | Slack ve Telegram'da agent'lar: imzalı webhook dayanıklı bir işe dönüşür, cevap bir kez gönderilir |
| **`@gnldev/chat-adapter`** · **`@gnldev/agui`** | AI SDK'nın `useChat` akışı (`chatSurface()`) · AG-UI / CopilotKit olayları (`aguiSurface()`); ikisi de `createRestApi`'ye `surfaces` ile bağlanır |
| **`@gnldev/experiment`** · **`@gnldev/lab`** · **`@gnldev/optimizer`** | kaydı tutulmuş bir koşuyu parçaları çıkarılmış olarak yeniden oynat ve neyin değiştiğini say · bir agent'ın neden öyle yaptığını açıkla (deneysel) · paranın nereye gittiğini bul ve daha ucuz bir kurulumun aynı işi yaptığını kanıtla |
| **`@gnldev/tool-schema`** | bir tool'un JSON Schema'sını, bir kısmını reddeden sağlayıcı için yeniden yazar (`createGnl({ schemaCompat })`) |
| **`@gnldev/docs-mcp`** | GNL dokümanları, kodlama asistanları için bir MCP sunucusu olarak |
| **`@gnldev/a2a`** | uzak agent (network-ötesi dedup — aynı runId replay olur) · **opt-in HMAC-SHA256 imzalı istek** (`createA2ATool({ secret })` ↔ `createRestApi(config, { a2aSecret })`, timestamp penceresiyle replay direnci) |
| **`@gnldev/cache`** | cross-run cache |
| **`@gnldev/studio`** | inspector **+ Playground**: agent seç→prompt→streaming yanıt→onay · time-travel/fork + cost/trace/metrics/diff · admin↔API ayrımı + rol auth |
| **`@gnldev/client`** | type-safe REST/SSE client (framework-agnostik core) + React hook'ları (`@gnldev/client/react`: `useGnlAgent`/`useChat`) |
| **`@gnldev/cli`** | proje: `gnl init` (**tek kapı, sonra en fazla dört soru** — tekrar gelen iş ne olsun (`--preset`), her koşum kime ait (`--identity`), kayıt nerede tutulsun (`--store`), insanlar buraya nasıl ulaşsın (`--serving`, ayrıca `--host <framework>`) → bağlanmış bir `gnl.config.ts` üretilir ve az önce kurulan koruma matrisi basılır; etkileşimsiz: `--features a,b,c` / `--yes`, TTY yoksa prompt hiç açılmaz. Mevcut bir projede yalnız *yeni* dosyaları yazar) / `add <idempotency-tool\|chat\|schedule\|job\|processors\|cache\|otel\|rag\|mcp\|memory\|workflow\|auth>` (her biri dosyasını, bir de o dosyanın import ettiği bağımlılıkları yazar — üçünün bağımlılığı yok, zaten temel şablonda) / `add model <sağlayıcı>` / `add host <framework> [--mount]` / `dev` / `studio` · inceleme: `runs`/`run`/`inspect` (**terminalde zaman yolculuğu**) · `doctor` (bu projeyi şu an ne koruyor) · `eval` (CI için eşik kapılı süitler) · operasyon: `fork`/`resume`/`sweep`/`rm`/`pricing`/`pending`/`calls`/`upgrade`/`triggers`/`erasures`/`adopt-org` (doğrudan `@gnldev/durable`'ın kendi export'larına bağlı, hiçbiri yeniden implement edilmedi) · **üçüncü taraftan tek runtime bağımlılığı** (`gnl.config.ts` yüklemek için `tsx`; elle yazılmış ANSI/tablo, chalk/ora/commander yok) · `create-gnl` (`npm create gnl`) |

### Ücretsiz ve paralı — çizgi nerede

**İzolasyon ücretsiz.** Organizasyon sınırı, dört kimlik sınıfı
(`superAdmin`/`admin`/`client`/`viewer`) ve bir son kullanıcının sohbetini, belleğini ve koşularını
diğerinden ayıran `resourceId` kuralları — hepsi `@gnldev/auth` ve `@gnldev/server` içinde. (Studio bir
operatör konsoludur: son kullanıcı başına hizmet vermek yerine uygulama kimliğini tümden reddeder —
bkz. [@gnldev/auth](./packages/auth/README.md).)
Hiçbiri ödeme yapınca açılmıyor: faturayla birlikte gelen bir güvenlik varsayılanı yanlış şekildir, ve ödemeyen
kurulumun daha az izole olması bir hataydı, iş modeli değil.

**Kimlik yönetimi paralı.** `@gnldev/auth-ee` şunları ekliyor: SSO/OAuth (Auth0, WorkOS), ilişkisel
depoda kullanıcı hesapları, denetim kaydı, çok-organizasyon yönetimi — ve dört sabit sınıf yerine
**kişi başına izin**. Sonuncusu ücretsiz katmanın cevaplayamadığı bir soruyu cevaplıyor:

```
Ayşe   runs:read ✓   threads:read ✗   money:read ✗
       → bir koşunun başarısız olduğunu görür, müşterinin ne yazdığını görmez
```

Okuma izinleri de yazma izinleri gibi adlandırılmış (`runs`, `threads`, `money`, `audit`, `users`,
`catalog`), böylece "destek koşuları okusun" ile "destek her müşterinin mesajını okusun" tek bir karar
olmaktan çıkıyor. Ücretsiz `viewer` kendi organizasyonunun içindeki her şeyi okur ve daraltılamaz —
satın aldığınız fark bu.

## Örnekler (`examples/`)
- **`showcase`** — paketleri kendi kendini doğrulayan tek dosya: `pnpm --filter @gnldev/showcase demo` → 22 bölüm 22/22 ✓ (mock model, API key gerekmez) · `bench` (overhead ölçer)
- **`app`** — **Durable AI Support Desk** (web UI + API): `pnpm --filter @gnldev/app start` → :3100 (UI) + :3100/studio (ops). Ticket→mesaj→onay→at-most-once iade + queue/events/otel.
- **`react-client`** — `@gnldev/client/react` demosu (`useChat` + streaming + onay), API key'siz echo backend. `pnpm --filter @gnldev/react-client-example run server` + `… dev`.
- **`mcp-server`** — gerçek HTTP üzerinden çok-müşterili MCP sunucusu: kim çağırıyor, neyi çağırabilir, nesne kimin, ne sıklıkta — her biri kendi katmanında ve anlatılmak yerine test edilmiş. `pnpm --filter @gnldev/mcp-server-example demo`.

## Tedarik zinciri hijyeni
Kurduğun bir bağımlılık, makinende ve derlemende kod çalıştırır. GNL'in bu repoda bugün
doğrulanabilir duruşu:
- **Sıfır install script** — hiçbir pakette `postinstall`/`preinstall` yok.
- **Minimal bağımlılık yüzeyi** — çekirdeğin (`@gnldev/durable`) tam olarak **iki** runtime bağımlılığı var
  (`superjson` ve bu deponun küçük seçenek-adı denetleyicisi `@gnldev/options`); veritabanı sürücüleri
  (`pg`, `mysql2`, `mongodb`, `libsql`) açıkça opt-in olduğun opsiyonel peer'lerdir ve çekirdeği import etmek hiçbirini yüklemez.
- **İmzalı, provenance-attested yayın** (`npm publish --provenance`) yayın planıdır — CI dışında yayın olmaz.

## Geliştirme
```bash
pnpm install
pnpm -r build && pnpm -r typecheck && pnpm test   # tüm test takımı (npx vitest run)

# gerçek backend entegrasyon testi (opsiyonel):
docker-compose up -d
GNL_INTEGRATION=1 npx vitest run packages/durable/test/integration-real.test.ts
docker-compose down
```
TypeScript strict · 0 `@ts-ignore` (tip kaçışları sınırlı tutuldu; sınır/serileştirme noktalarında bir miktar `any`) · bağımlılıklar: `superjson`, `@gnldev/options` (+ opsiyonel hono/opentelemetry). Peer: `ai`, `zod`. **Telemetri/phone-home yok.**

## Deployment
gnl tamamen Hono tabanlı → Node deploy birkaç satır:
```ts
import { createRestApi } from '@gnldev/server';
import { roleAuth } from '@gnldev/auth';
import { serve } from '@hono/node-server';
// `auth` zorunlu: o olmadan (ya da `allowOpenAccess: true` olmadan) createRestApi kurulmayı reddeder.
const auth = roleAuth({ admin: { token: process.env.GNL_ADMIN_TOKEN! } });
serve({ fetch: createRestApi(config, { auth }).fetch, port: Number(process.env.PORT ?? 3000) });
```
`@hono/node-server`'ı `@hono/node-server@1` olarak kurun: CLI, server ve Studio 1.x hattında geliştirilip test edilir; sürümsüz kurulum 2.x'e çözülür ve npm onu `@gnldev/cli`'nin yanında reddeder (ERESOLVE).
Yayına alınabilir bir uygulamanın tüm düzeni (web, worker, zamanlayıcı, kapanış): [GNL ile bir uygulama kur](./docs/BUILD-AN-APP.tr.md).
`createRestApi` web standardı bir fetch handler döndürür, dolayısıyla mevcut bir sunucuya da doğrudan
takılır — `@gnldev/server/node`'daki `toNodeHandler` onu Express, Fastify, Koa, Nest ya da çıplak
`node:http` ile birleştirir; Deno, Bun ve Workers'ta ise handler zaten o runtime'ların beklediği
biçimdedir.

**Journal uyarısı:** serverless/edge runtime'larda `node:sqlite` çalışmaz → ağ-tabanlı journal kullanın (`@gnldev/durable/postgres`; GNL'de D1 deposu yok). `SqliteStorage` yalnız uzun-ömürlü Node süreçleri içindir.

## Dürüst konumlandırma
**Her parçası tek bir dayanıklı çekirdek (`@gnldev/durable`) üstüne kurulu tam bir agent framework'ü**:
etrafındaki paketler — sunucu, Studio, bellek, iş akışları, RAG, MCP, işlemciler, değerlendirme,
yetkilendirme, kanallar — onun garantilerini miras alır; olgunlukları farklıdır (her README ne ölçtüğünü
söyler). Hepsini kullan ya da sadece çekirdeği mevcut agent'ına tak. Farkı temelinde:
**çağrı-bazında exactly-once effect + deterministic replay**. "Exactly-once" burada mutlak bir fiziksel garanti değil — **çağrı-bazlı dedup + güvenli-varsayılan**
demektir: aynı `toolCallId` bir daha çalışmaz, sonucu belirsiz kalan çağrı `recover()`/`idempotencyKey` ile
sağlayıcıya kadar takip edilir, hâlâ belirsizse sistem **sessizce tekrar etmek yerine bekleyip bir insana sorar**
(yeniden planlanmış bir çağrının sızmasını engelleyen sentinel `packages/durable/test/blocked-sentinel.test.ts`'te,
recover merdiveni `packages/durable/test/crash-window.test.ts`'te) — opak step-snapshot'lı bir durable agent'ın vermediği budur. Daha eski agent
framework'leri bazı yerlerde daha geniş ve daha olgun (ses ve görsel editör bizde bilinçli olarak kapsam dışı),
ama hiçbir özelliği bu garantilerle gelmiyor.
Bizim kozumuz **correctness**; ödeme/finans/transaksiyonel ve uzun-koşan/dağıtık iş yüklerinde belirleyici.

---

## Neden `WorkflowAgent` değil?

Yerinde bir soru, ve cevaplanması en önemli olanı: AI SDK ajanları için dayanıklılık artık SDK'da bir
boşluk değil. Vercel, `@ai-sdk/workflow` içinde
[`WorkflowAgent`](https://vercel.com/kb/guide/what-is-workflowagent) ve Workflow DevKit içinde
[`DurableAgent`](https://workflow-sdk.dev) sunuyor — aynı ajan döngüsü, ama her araç çağrısı
`'use step'` ile dayanıklı bir adıma dönüşüyor: hata alınca yeniden deniyor, süreç sınırından sağ
çıkıyor, `needsApproval` ile askıya alınıp günler sonra devam edebiliyor. Vercel üzerindeysen
yönetilen kalıcılık, gözlemlenebilirlik ve çoklu bölge işletmen gereken hiçbir depolama olmadan
geliyor. Bu gerçek bir ürün ve bu projenin yaptığının çoğuyla örtüşüyor.

**Fark tek eksende: yan etkinin iki kez olmamasından kim sorumlu.**

`WorkflowAgent` başarısız araç çağrısını otomatik yeniden deniyor — varsayılan üç deneme. Etkiyi
tekilleştirmiyor ve tekilleştirdiğini de iddia etmiyor: Vercel'in kendi yönlendirmesi, adımın
`stepId`'sini dış API'ye
[idempotency key](https://workflow-sdk.dev/cookbook/common-patterns/idempotency) olarak geçirmen —
böylece kopyayı *Stripe* birleştiriyor. Sağlam bir kalıp, ve sana üç şey bırakıyor:

- **API'nin idempotency key desteklemesi gerekir.** Stripe destekliyor. Kurum içi bir muhasebe
  servisi genelde desteklemiyor.
- **Her çağrı yerinde elle bağlanıyor.** Birini atlarsan gürültülü biçimde bozulmuyor; sadece bir gün
  iki kez çekiyor.
- **`stepId` konumsal.** Model *aynı iş eylemini* yeni bir araç çağrısı olarak yeniden planlarsa —
  belgelenmiş bir AI SDK kalıbı — adım farklı olur, dolayısıyla anahtar farklı olur, dolayısıyla etki
  tekrar gerçekleşir. [`idempotency: 'args'`](./packages/durable/README.md) tam bu durum için var.

gnl tekilleştirmeyi journal'a koyuyor: varsayılan olarak `toolCallId` ile, opt-in yaparsan argüman
hash'i veya mantıksal bir anahtarla, istersen koşular arası — ve sonuç gerçekten bilinemediğinde
(etki ile kaydı arasındaki çöküş) iki yönden birine tahmin yürütmek yerine **durup insana soruyor.** (Onay bu soruyu cevaplamaz.)
Doğruluk varsayılan, her çağrı yerinde ayrı bir yükümlülük değil. Diğer pratik fark: bu, zaten
işlettiğin depolamanın üstünde bir kütüphane (`node:sqlite`, Postgres, kendi adaptörün),
üzerine dağıtım yapacağın bir platform değil. Bu adaptör bir biçim değil, bir sözleşmedir:
`Storage` portları ve her birinin neyi garanti etmesi gerektiği — `MemoryStore.appendMessages`'ın
`seq`'i thread bazında ve atomik olarak kendisinin atması dahil —
[`packages/durable/src/storage.ts`](./packages/durable/src/storage.ts) içinde tanımlı ve
[kılavuz §5.2](./docs/GUIDE.tr.md#52-depolama-mimarisi-6-liman-port-6-adaptör)'de anlatılıyor.

**Workflow grafiği içinde ajanlar.** `@gnldev/workflow` grafiği zaten sunuyor — `then` / `branch` /
`parallel` / `foreach` / `dowhile`, artı `sleep`, `waitFor` ve askıya alma/devam — ve `Step` iki
alanlı bir arayüz olduğu için ajan yeni bir API'ye gerek kalmadan düğüm oluyor:

```ts
import { workflow, step, type StepCtx } from '@gnldev/workflow';
import { runDurable } from '@gnldev/durable';

const triage = step('triage', async (input: { ticket: string }, ctx: StepCtx) => {
  const res = await runDurable({
    runId: `${ctx.keyPrefix ?? ''}${ctx.runId}:triage`,   // ← adımdan türet, aşağıya bak
    journal: ctx.journal as never, model, tools, prompt: 'bu bileti sınıflandır',
  } as never);
  return { ...input, label: (res as { text: string }).text };
});

const refundFlow = step('refund', async (i: { label: string }) => i);
const closeTicket = step('close', async (i: { label: string }) => i);

workflow<{ ticket: string }>()
  .then(triage)
  .branch((i) => i.label === 'refund', refundFlow, closeTicket);
```

Taşıyıcı satır `runId`. Adımın kimliğinden türetilirse devam aynı ajan koşusunu replay eder; her
çağrıda uydurulursa yenisini başlatır — ve adımın *içinde*, araç çalıştıktan ama grafik hiçbir şey
kaydetmeden önce olan bir çöküş kartı iki kez çeker. Bu iddia değil, ölçüm:
`packages/durable/test/agent-as-workflow-step.test.ts` bu iç içe geçmeyi kapsıyor ve o tek satırı
bozmak çekim sayısını 1'den 2'ye çıkarıyor. Bilinmesi gereken bir asimetri: `.foreach` `Step` değil
fonksiyon aldığı için, fan-out içindeki ajan aynı yardımcıyı yeniden kullanmak yerine yerinde
çağrılıyor.

---

## Dokümantasyon

- **[docs/BUILD-AN-APP.tr.md](./docs/BUILD-AN-APP.tr.md)** — projeyi nasıl kullanırsın: hangi ihtiyaç
  için hangi parça, proje düzeni, doğru sırayla açmak ve kapatmak, sık yapılan hatalar ve
  geliştirme-üretim kontrol listesi ([English](./docs/BUILD-AN-APP.md)).
- **[docs/api/](./docs/api/README.md)** — API başvurusu: her paketin her export'u; imzası, varsayılanları
  ve ne zaman kullanılacağıyla.
- **[docs/QUICKSTART-PROTECTED.tr.md](./docs/QUICKSTART-PROTECTED.tr.md)** — beş dakika; izlediğin ve
  reddedilen bir tekrarla, neyin açık neyin kapalı olduğunu söyleyen bir matrisle biter
  ([English](./docs/QUICKSTART-PROTECTED.md)).
- **[docs/errors/](./docs/errors/README.md)** — tel üzerindeki her hata kodu için bir sayfa: ne oldu,
  framework neden reddetti ve çıkış yolları.
- **[docs/GUIDE.tr.md](./docs/GUIDE.tr.md)** — tam rehber: nedir, bir koşu nasıl işler, journal'ın
  anahtar şeması, depolama portları ve bunların ardındaki tasarım ödünleri. Motoru sadece çağırmak
  değil anlamak istiyorsanız buradan başlayın.
- **[docs/GUIDE.md](./docs/GUIDE.md)** — aynı rehberin İngilizcesi.
- **[examples/incident-proofs](./examples/incident-proofs)** — gerçek çift-yan-etki olaylarının
  yeniden üretimi ve bu çerçevenin her birinde ne yaptığı.
- **[examples/stripe-idempotency](./examples/stripe-idempotency)** — sahte Stripe'a karşı
  sağlayıcı-taraflı idempotency: journal'dan sağlayıcıya taşınan aynı anahtar.
- **[examples/mcp-server](./examples/mcp-server)** — gerçek HTTP üzerinden çok-müşterili MCP sunucusu:
  beş sorunun her biri onu sahiplenen katmanda, ve her biri iddia değil ölçüm.
- **[examples/showcase](./examples/showcase)** — API anahtarı gerektirmeden paketleri uçtan uca
  koşturan, kendini doğrulayan tek dosya: `pnpm --filter @gnldev/showcase demo`.
- **[CHANGELOG.md](./CHANGELOG.md)** — ne değişti; uyumu bozan her şey için geçiş notlarıyla birlikte.
- **[VERSIONING.md](./VERSIONING.md)** — paketler lockstep ilerler; proje 0.x'teyken bir minor
  yükseltmenin ne anlama geldiği ve neyin geriye dönük uyumu bozan (breaking) değişiklik sayıldığı.

## Katkı

Pull request'lere açığız. Önce **[CONTRIBUTING.md](./CONTRIBUTING.md)**'i okuyun — derleme, bir
değişikliğin geçmesi gereken kontroller ve tek satırlık **[CLA](./CLA.md)** kabulü orada. CLA,
projenin lisansının ileride her katkıcıyı tek tek bulmak zorunda kalmadan evrilebilmesini sağlıyor.

## Güvenlik

Bir açık için lütfen herkese açık issue açmayın. **[SECURITY.md](./SECURITY.md)** açığı GitHub
üzerinden özel olarak nasıl bildireceğinizi ve kapsamı anlatıyor — dayanıklılık, organizasyonlar
arası izolasyon ve onay kapıları önce saldırılmaya değer garantiler.

## İletişim

<karaca.gnldev@gmail.com> — bir issue'ya sığmayan her şey için: lisans soruları, ticari kullanım ya
da doğrudan geliştiriciye ulaşmak.

Açık bildirimi ve hata raporu için değil. Bir güvenlik açığı [SECURITY.md](./SECURITY.md)'deki özel
kanaldan gidiyor; o kanal geliştiriciye bir e-posta zinciri bırakmadan ulaşıyor. Bir hata ise herkese
açık issue'ya ait — aynı hataya çarpacak bir sonraki kişi onu orada bulabilsin.

## Lisans

[Apache-2.0](./LICENSE) — © 2026 Karaca Yılmaz.
