# GNL ile bir uygulama kur

[English](./BUILD-AN-APP.md) · **Türkçe**

Bu sayfa tek bir soruyu cevaplar: **bu projeyi nasıl kullanırım?** İhtiyacım için hangi parçayı alırım,
her dosya nereye gider, uygulama hangi sırayla açılır ve kapanır, ve yanlış kurulunca ne bozulur. Her
paketin tam çağrıları [API başvurusunda](./api/README.md).

Bir kez baştan sona oku. Sonra ihtiyacın olan parçayı bulmak için 1. bölümdeki tabloyu kullan.

## 0. Çalışan uygulamaya en kısa yol

```bash
npm create gnl@latest my-app     # tek kapı, en fazla dört soru; --yes her varsayılanı alır
cd my-app && pnpm install
pnpm dev                         # REST API + Studio, http://localhost:3000/studio
pnpm test                        # bir turda üç kez çağrılan araç tek kez ücret keser
```

Artık elinde sahte (mock) modelli bir uygulama var (API anahtarı yok), bir SQLite dosyası, `.env` içinde
bir kimlik doğrulama token'ı, yan etkili bir araç ve onun iki kez çalışmadığını kanıtlayan test. Aşağıdaki
her şey bu uygulamayı büyütür. Hiçbiri yeniden yazmanı istemez.

## 1. Hangi parça, ne zaman

İhtiyaçtan başla. Son sütun, ihtiyaca gelene kadar dışarıda bırakabileceklerini söyler.

| İhtiyacın | Kullan (paket, çağrı) | Ne zaman | Başta gerekmeyen |
|---|---|---|---|
| Ajan iki kez ücret kesmemeli (ya da aynı postayı iki kez göndermemeli) | `@gnldev/durable`: `gnlTool(tool, { sideEffect: true, idempotencyKey, idempotencyWindow, recover })` | Para oynatan, mesaj gönderen ya da başka yere yazan ilk araçta | `recover()` (sağlayıcı "bu oldu mu?" sorusunu cevaplayabildiğinde ekle), `preset: 'critical'` |
| Bir adımı bir insan onaylamalı | Ajanda `guard`, ya da araçta `confirm` / `approve`; `createGnl`'de `approvers: fourEyes()`. Cevap: Studio (Approvals) ya da `POST /agents/:name/resume`; kendi kodundan sonraki çağrıda `approvals` (`approve` sorusu için `caller: STAFF`; `confirm` sorusunu isteyen cevaplar) | Modelin tek başına atmaması gereken adım: büyük tutar, silme, müşteriye gönderme | `approvers` (varsayılan: personel onaylayabilir, isteyen onaylayamaz) |
| HTTP üzerinden cevap ver | `@gnldev/server`: `createRestApi(config, { auth })`; Express, Fastify, Koa, Nest için `@gnldev/server/node`'dan `toNodeHandler` | Kendi kodun olmayan ilk çağıran geldiğinde | İkinci sunucu, CORS (`cors`), `org`, `budgets` |
| React'te sohbet ekranı | `@gnldev/client/react`: `useChat`, `useGnlAgent`. AI SDK'nın kendi `useChat`'i ile: `@gnldev/chat-adapter`'dan `chatSurface()`, `createRestApi`'nin `surfaces`'ine verilir. CopilotKit ile: `@gnldev/agui`'den `aguiSurface()` | Bir tarayıcı ajanla konuşacaksa | İkinci bir arayüz paketi. Üçünden birini kullan |
| 03:00'te bir şey çalıştır | `@gnldev/scheduler`: `scheduleWorkflow(journal, { cron })` ve `createScheduler(journal, gnl).start()`. Adıyla bir **workflow** tetikler | Saate bağlı iş | Kuyruk, olaylar |
| 10.000 iş yap | `@gnldev/queue`: `enqueueMany(storage.work, jobs)`, kendi sürecinde `createWorker(storage, handlers, { concurrency }).start()` | Web isteğinin içinde koşmaması ya da yeniden denenmesi gereken iş | Birden çok worker süreci (biri yetmeyince ekle) |
| Bir olaya tepki ver | `@gnldev/events`: `emit(storage.work, topic, payload, { id })`, `createConsumer(storage.work, topic, handler, { name })` | Birkaç parçanın aynı olaya ayrı ayrı tepki vermesi ve hiçbirinin kaçırmaması gerekiyorsa | Kuyruk. Tüketici handler'ı iki kez çalışmaya dayanıklı olmalı |
| Sabit adımlar, yeniden denemeli | `@gnldev/workflow`: `workflow().then(step(...))`, `retry(step, { attempts })`, `.branch`, `.parallel`; bekleme için `sleep` ve `waitFor` | Adımların sırası modelin değil senin kararınsa | Adımların içinde ajan |
| Bir konuşmayı hatırla | `@gnldev/memory`: `AgentMemory`, config'de `memoryFactory` ile bağlanır; çağrıda `threadId` ve `resourceId` | İkinci mesajın birinciyi bilmesi gerekiyorsa | Recall (`embed`), working memory, observational memory. Düz bir thread bunların hiçbirini istemez |
| Dokümanlardan cevap ver | `@gnldev/rag`: `ingestDocuments(store, embed, docs)`, ajanın araçlarına `createRagTool({ store, embed })` | Cevap modelde değil, senin dosyalarında ise | `PostgresVectorStore` (arşiv büyüyünce), `GraphRag`, reranker |
| Tek kurulumda birkaç müşteri | `createRestApi(config, { org })` ve her çağrıda `resourceId`; kendi kodun için `withOrg` | Müşteriler birbirinin koşularını, thread'lerini, bütçesini görmemeli | Tek müşterin varsa hiçbiri: `subjects: 'internal'` iskelenin başlangıcıdır |
| Maliyeti sınırla | Config'de `limits: { maxCostUsd, maxTokens, maxToolCalls }` ve `timeouts: { modelStepMs, toolMs }`; `createRestApi`'de organizasyon başına `budgets`. `maxCostUsd` yalnız fiyatı olan modelleri sayar (`gnl pricing`) | Gerçek model bağlandığı gün | `budgets` (organizasyon başına) |
| Ajanın ne yaptığını gör | Studio (`createStudioApp`, ya da `gnl dev`), terminal (`gnl runs`, `gnl run <id>`, `gnl inspect <id> --step N`), `@gnldev/otel`: `exportRunToOtlp` | Her zaman; bedava, journal zaten orada | `@gnldev/otel` (yalnız zaten bir izleme aracı işletiyorsan) |
| Yeni bir prompt'u ya da modeli dene | Kayıtlı koşulara karşı `replayRun` / `regressionReport` (durable); `@gnldev/evals`: `evalDataset`, `compare`'li `createDatasetsManager`; CI kapısı için `gnl eval` | Üretimde bir prompt'u ya da modeli değiştirmeden önce | `@gnldev/lab`, `@gnldev/optimizer`, `@gnldev/experiment` ("neden böyle yaptı?" sorusu için deneysel araçlar) |
| MCP araçlarını bağla | `@gnldev/mcp`: kullandığın araçlar için `mcpTools({ transport })`; seninkileri sunmak için `createMcpServer({ tools })` | Bir araç zaten MCP sunucusu olarak varsa | Sunucu yarısı, başkaları seni çağırmıyorsa |
| Slack ya da Telegram | `@gnldev/channels`: `slackChannel`, `telegramChannel`, sunucuna bağlanır; bir queue worker ister | Kullanıcılar bir sohbet uygulamasındaysa | Web arayüzü |
| Bir kişinin verisini sil | `eraseSubject(storage, resourceId, { orgId })`; tek koşu için `purgeRun`; bir müşteri için `purgeOrganization` | Bir silme talebi geldiğinde, ya da kişisel veri tutmaya başlamadan önce | Retention süpürmeleri (ama planla: 5. bölüm) |

Başta hiçbir zaman gerekmeyenler: Postgres (SQLite tek makinede gerçek bir depodur), kuyruk,
zamanlayıcı, olaylar, birden çok süreç, organizasyonlar, RAG, MCP, ücretli katman. 0. bölümdeki
uygulama bunların hiçbiri olmadan çalışır.

## 2. Proje düzeni

### 2.1 `gnl init` ne yazar

```
my-app/
  gnl.config.ts          depo, ajanlar, araçlar ve korumaların birbirine bağlandığı tek yer
  .env                   GNL_ADMIN_TOKEN, init'te yazılır ve git'e girmez
  package.json           script'ler: dev, studio, test
  tsconfig.json  vitest.config.ts  .gitignore  README.md
  src/
    agents/assistant.ts        ajan düz bir nesnedir: model, talimat, döngüsünün sınırları
    agents/charge-demo.ts      sahte modeli aşağıdaki aracı çağıran ikinci ajan
    tools/charge-order.ts      yan etkili, öyle olduğu beyan edilmiş bir araç
  test/proof.test.ts           yinelenen araç çağrısının iki kez çalışmadığının kanıtı
```

Başlangıç bu kadar. Diğer hepsini bilen tek dosya `gnl.config.ts`. `gnl dev` onu okur ve API ile
Studio'yu tek porttan sunar. Klasörler ihtiyaç olunca çıkar; hiçbiri boş yaratılmaz.

### 2.2 Aynı proje nasıl büyür

Her `gnl add` dosyayı yazar ve `gnl.config.ts`'e bağlar. Elle de yazabilirsin.

```
my-app/
  gnl.config.ts
  .env                         sırlar, asla commit edilmez
  src/
    models/openai.ts           gnl add model openai      modeli adlandıran tek yer
    agents/                    assistant.ts, support.ts   ajan başına bir dosya
    tools/charge-order.ts      araç başına bir dosya
    memory.ts                  gnl add memory            memoryFactory
    workflows/checkout.ts      gnl add workflow          sabit adımlar
    app.ts                     gnl add host <framework>  REST API + Studio. Sunucu bağlı değil
    server.ts                                            WEB süreci: app.ts'i sunar
    jobs/index.ts              gnl add job               WORKER süreci
    schedules/index.ts         gnl add schedule          ZAMANLAYICI süreci
  test/
```

Her şey nereye gider:

| Şey | Nerede | Neden orada |
|---|---|---|
| Depo (store) | `gnl.config.ts`, `storage:` | Tek nesne, bir kez kurulur, sürecin her giriş noktası onu içe aktarır |
| Model | `src/models/<provider>.ts` | Sağlayıcıyı değiştirmek tek dosya |
| Araçlar | `src/tools/<name>.ts`, ajana `gnl.config.ts`'te bağlanır | Aracın dayanıklılık beyanı kodunun yanında kalır |
| Guard'lar | Ajanda (`guard`) ya da araçta (`confirm`, `approve`) | Çağrıyı durduran kural çağrının tanımlandığı yerde durur |
| Ajanlar | `src/agents/<name>.ts` | Bir dosya, bir ajan |
| Sunucu | `src/app.ts` (yüzey) ve `src/server.ts` (süreç) | `app.ts`'in içinde sunucu yok; o yüzden Workers, Deno ya da Bun'da da çalışır |
| Worker | `src/jobs/index.ts` | Kendi süreci, kendi açılış ve kapanışı |
| Zamanlayıcı | `src/schedules/index.ts` | Kendi süreci |
| Studio | `src/app.ts`'te bağlanır | API ile aynı kimlik doğrulama |
| Testler | `test/` | `InMemoryJournal` ve `@gnldev/durable/mock`'taki sahte modeller: veritabanı yok, anahtar yok |

**Tek depo nesnesi, herkesin ortak kullandığı.** Depoyu `gnl.config.ts`'te bir kez kur, config'i her
yerde içe aktar. Aynı sürecin ikinci bir dosyasında `new PostgresStorage(...)` yazma: her depo nesnesi
kendi bağlantı havuzunu ve veritabanında kendi oturumunu açar.

**Üretimde web ve worker ayrı süreçlerdir.** Bellek paylaşmazlar; veritabanını paylaşırlar. Her süreç
aynı `gnl.config.ts`'i içe aktarır, yani her biri aynı veritabanı üstünde kendi depo nesnesini kurar.
Tek makinede SQLite bunu yapar (iki süreç tek dosyayı kullanabilir). Birden çok makinede Postgres,
MySQL/MariaDB ya da MongoDB kullan.

Büyümüş uygulamanın üç dosyası aşağıda. Diğerlerini (`gnl add ...` yazar) aynı biçimi izler. Kardeş
dosyayı içe aktaran bloklar (`../gnl.config.js`) dokümantasyon denetiminde derlenmez, çünkü orada o
kardeş dosya yok. Onlar bir proje olarak bir arada, `tsc --strict` ile derlendi.

**`src/tools/charge-order.ts`.** Yan etkili bir araç.

```ts
import { gnlTool } from '@gnldev/durable';
import { tool } from 'ai';
import { z } from 'zod';

// Senin ödeme istemcin. İdempotency anahtarı alan ve bir ücreti o anahtarla bulabilen herhangi bir sağlayıcı.
declare const payments: {
  charge(input: { orderId: string; amount: number }, idempotencyKey: string): Promise<{ receipt: string }>;
  find(idempotencyKey: string): Promise<{ receipt: string } | undefined>;
};

export const chargeOrder = gnlTool(
  tool({
    description: 'Charge a customer order. Moves real money.',
    inputSchema: z.object({ orderId: z.string(), amount: z.number() }),
    // GNL her araç çağrısının options'ına `idempotencyKey` ekler. Sağlayıcıya ilet,
    // böylece sağlayıcı da tekrarı reddeder.
    execute: async ({ orderId, amount }, options) =>
      payments.charge({ orderId, amount }, (options as unknown as { idempotencyKey: string }).idempotencyKey),
  }),
  {
    sideEffect: true,                                   // para oynuyor: tahminle asla yeniden çalışmaz
    idempotencyKey: (input: { orderId: string }) => input.orderId, // iş anahtarı: sipariş başına bir ücret
    idempotencyWindow: 'cross-run',                     // ...yalnız bu koşuda değil, her koşuda
    // Çökmeden sonra GNL, bir insana sormadan önce sağlayıcıya "bu oldu mu?" diye sorar.
    recover: async (_input, { idempotencyKey }) => {
      const found = await payments.find(idempotencyKey);
      return found ? { done: true, output: found } : { done: false };
    },
  },
);
```

**`gnl.config.ts`.** Bütün uygulama, tek nesnede.

<!-- doccheck: skip -->
```ts
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { PostgresStorage } from '@gnldev/durable/postgres';
import { assistant } from './src/agents/assistant.js';
import { support } from './src/agents/support.js';
import { chargeOrder } from './src/tools/charge-order.js';
import { memoryFactory } from './src/memory.js';
import { checkout } from './src/workflows/checkout.js';

export default {
  // TEK depo. Burada, bir kez kurulur. Bir sürecin her giriş noktası bu nesneyi içe aktarır;
  // süreç veritabanında tek bağlantı havuzu ve tek liveness oturumu tutar.
  storage: process.env.DATABASE_URL
    ? new PostgresStorage({ connectionString: process.env.DATABASE_URL })
    : new SqliteStorage('runs.db'),

  agents: {
    assistant,
    support: { ...support, tools: { chargeOrder } },
  },
  workflows: { checkout },
  memoryFactory,

  // Tekrarlanan yan etki ne yapar. `assistant`: ekranda bir insan var, tekrar bir soruya dönüşür.
  preset: 'assistant',
  // Bu uygulamanın her koşusu için maliyet ve süre sınırları.
  limits: { maxCostUsd: 0.5, maxToolCalls: 20 },
  timeouts: { modelStepMs: 60_000, toolMs: 30_000 },

  subjects: 'internal',
  port: 3000,
  studio: true,
} satisfies import('@gnldev/cli').GnlDevConfig;
```

`port`, `studio`, `subjects`, `auth` ve `surfaces` adlarını `gnl dev` okur. `createGnl` bunları kabul
eder ve yok sayar. İki listede de olmayan bir ad reddedilir: `storge` gibi bir yazım hatası, depo
olmadan çalışmak yerine hata fırlatır.

**`src/agents/support.ts`.** Guard'lı bir ajan.

<!-- doccheck: skip -->
```ts
import type { AgentConfig } from '@gnldev/durable';
import { model } from '../models/openai.js';

export const support: AgentConfig = {
  model,
  system: 'You handle order payments. Charge an order once, and only when the customer asked for it.',
  maxSteps: 6,
  // Guard her araç çağrısını çalışmadan önce görür ve karar verir: allow, deny, confirm ya da approve.
  // `approve`, onay hakkı olan biri evet diyene kadar koşuyu durdurur.
  guard: ({ toolName, args }) =>
    toolName === 'chargeOrder' && ((args as { amount?: number }).amount ?? 0) > 500
      ? { action: 'approve', reason: 'charges over 500 need a person' }
      : { action: 'allow' },
};
```

**`src/app.ts`.** API ve Studio, sunucu bağlı olmadan.

<!-- doccheck: skip -->
```ts
import { createGnl, toJournal } from '@gnldev/durable';
import type { CreateGnlConfig } from '@gnldev/durable';
import { roleAuth } from '@gnldev/auth';
import { createRestApi } from '@gnldev/server';
import { createStudioApp, createStudioRunner } from '@gnldev/studio';
import { aiToolSchema } from '@gnldev/studio/ai';
import raw from '../gnl.config.js';

const config: CreateGnlConfig = raw;

// Kim çağırabilir. Her sınıf token'ını ortamdan okur. Hiç token yoksa
// createRestApi kurulmayı reddeder (OpenAccessNotChosenError): açık varsayılan yok.
const token = (name: string) => (process.env[name] ? { token: process.env[name]! } : undefined);
const auth = roleAuth({
  ...(token('GNL_ADMIN_TOKEN') ? { admin: token('GNL_ADMIN_TOKEN')! } : {}),
  ...(token('GNL_VIEWER_TOKEN') ? { viewer: token('GNL_VIEWER_TOKEN')! } : {}),
  ...(token('GNL_CLIENT_TOKEN') ? { client: token('GNL_CLIENT_TOKEN')! } : {}),
});

/** REST API: /agents/:name/run, /stream, /resume, /runs, /workflows, /openapi.json, /health, /ready. */
export const api = createRestApi(config, { title: 'my-app', auth });

/** Studio: zaman çizelgesi, onaylar, zamanda yolculuk, playground. Aynı auth. Olmaması gereken dağıtımdan çıkar. */
export const studio = createStudioApp({
  reader: toJournal(raw.storage.runs),
  apiBase: '/studio',
  gnl: createStudioRunner(createGnl(config), config, { toJsonSchema: aiToolSchema }),
  auth,
});
```

`createRestApi`, `createGnl`'in döndürdüğü kayıt nesnesini değil **config'i** alır ve aynı depo üstünde
kendi kaydını kurar.

**`src/server.ts`.** Web süreci.

<!-- doccheck: skip -->
```ts
import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { drainOnSignal } from '@gnldev/durable';
import config from '../gnl.config.js';

// Uygulamayı, başlamayı reddetme durumunu (kimlik bilgisi yok) tek net satıra çevirecek şekilde içe aktar.
const { api, studio } = await import('./app.js').catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});

const server = new Hono();
server.mount('/studio', studio); // önce özel yol: '/' üzerindeki her şeyi yakalayan bağ, sonrakileri yutar
server.mount('/', api);

const http = serve({
  fetch: server.fetch,
  port: Number(process.env.PORT ?? 3000),
  hostname: process.env.HOST ?? '127.0.0.1', // konteynerin içinde HOST=0.0.0.0
});

// SIGTERM ya da SIGINT: yeni isteklere 503, çalışan iş biter (en çok 25 sn), sonra bu çalışır, sonra süreç çıkar.
drainOnSignal({
  onDrained: async () => {
    http.close();
    await config.storage.close?.();
  },
});
```

**`src/jobs/index.ts`.** Worker süreci.

<!-- doccheck: skip -->
```ts
import { createGnl, drainOnSignal } from '@gnldev/durable';
import { createWorker, type JobCtx } from '@gnldev/queue';
import config from '../../gnl.config.js';

const storage = config.storage;
const gnl = createGnl(config);

// İş türü başına bir giriş. Bir iş dayanıklı bir koşudur: `ctx.runId` aynı işin yeniden denemelerinde sabittir.
const worker = createWorker(storage, {
  summarize: async (payload: { text: string }, ctx: JobCtx) =>
    gnl.run('assistant', { runId: ctx.runId, caller: ctx.caller, prompt: `Summarize in one sentence: ${payload.text}` }),
}, { concurrency: 4 });

worker.start();
console.log('worker: draining the queue');

// SIGTERM: yeni iş alma, çalışanın bitmesini bekle, depoyu kapat ve çık.
drainOnSignal({ onDrained: async () => { await worker.close(); await storage.close?.(); } });
```

**`src/schedules/index.ts`.** Zamanlayıcı süreci. Config'e kayıtlı bir workflow'u tetikler.

<!-- doccheck: skip -->
```ts
import { createGnl, drainOnSignal } from '@gnldev/durable';
import { scheduleWorkflow, createScheduler } from '@gnldev/scheduler';
import config from '../../gnl.config.js';

const gnl = createGnl(config);
const journal = config.storage.runs;

// Her dağıtımda çalıştırmak güvenli: aynı tanımla aynı id bir şey yapmaz.
await scheduleWorkflow(journal, {
  id: 'nightly-checkout',
  cron: '0 3 * * *',   // 5 alan, UTC, dakika çözünürlüğü
  name: 'checkout',    // gnl.config.ts'e kayıtlı bir workflow
  input: { orderId: 'nightly' },
  ifExists: 'replace', // değişen cron ya da ad, sonraki dağıtımda devreye girer
});

const scheduler = createScheduler(journal, gnl, { pollMs: 30_000 });
scheduler.start();
console.log('scheduler: polling every 30 s');

drainOnSignal({ onDrained: async () => { scheduler.stop(); await config.storage.close?.(); } });
```

**`src/workflows/checkout.ts`.** Sabit adımlar. Dış dünyayı değiştiren adım bunu söylemeli.

<!-- doccheck: skip -->
```ts
import { workflow, step } from '@gnldev/workflow';

// Senin stok sistemin. Adım yalnız onu çağırır.
declare const stock: { reserve(orderId: string, idempotencyKey: string): Promise<void> };

// Her adımın sonucu journal'a yazılır; çökme, son biten adımdan sonra devam eder.
export const checkout = workflow<{ orderId: string }>()
  .then(step(
    'reserve',
    async (i) => { await stock.reserve(i.orderId, `reserve:${i.orderId}`); return { ...i, reserved: true }; },
    // İşaretsiz bir adım, içinde çökme olursa iki kez çalışabilir.
    { sideEffect: true },
  ))
  .then(step('confirm', async (i: { orderId: string; reserved: boolean }) => ({ ...i, ok: true })));
```

Üç süreç için `package.json` script'leri:

```json
{
  "scripts": {
    "dev": "gnl dev",
    "start": "tsx --env-file-if-exists=.env src/server.ts",
    "worker": "tsx --env-file-if-exists=.env src/jobs/index.ts",
    "schedules": "tsx --env-file-if-exists=.env src/schedules/index.ts"
  }
}
```

`gnl add job` ve `gnl add schedule`'ın yazdığı `worker` ve `schedules` script'leri `.env` yüklemez.
Geliştirmede yukarıdaki gibi `--env-file-if-exists=.env` ekle. Üretimde değişkenleri sunucu ortamı verir.

Testler: iskelenin `test/proof.test.ts`'ini tut ve sonraki testi aynı biçimde yaz. `runDurable`'ı
`new InMemoryJournal()` ve `@gnldev/durable/mock`'taki sahte bir modelle çalıştırır; veritabanı da
anahtar da gerekmez. `toolCallingModel({ calls: 3 })` modelin aynı aracı bir turda, her biri yeni bir
`toolCallId` ile üç kez çağırmasını sağlar; aracın `idempotencyKey`'inin sönümlemesi gereken durum budur.

## 3. Sıra: aç, sun, kapat

Aynı sıra her süreç için geçerli (web, worker, zamanlayıcı).

1. **Depoyu kur.** `new SqliteStorage('runs.db')` ya da `new PostgresStorage({ connectionString })`.
   Yapıcı bağlanmaz. Depo, ilk kullanıldığında açılır ve tablolarını yaratır; `init()`'i kendin
   çağırmazsın, çünkü depo kayda verilince bunu kayıt yapar. Eski bir sürümün yazdığı depo, `gnl upgrade`
   çalışana kadar açılışta reddedilir.
2. **Kaydı kur.** `createGnl(config)` senkrondur. Seçenek adlarını, depoyu, araçların beyanlarını ve
   preset'leri denetler; hata varsa fırlatır. Oturum açmaz, zamanlayıcı başlatmaz.
3. **Kendiliğinden çalışanı başlat.** Worker sürecinde: `worker.start()`. Zamanlayıcı sürecinde: bir kez
   `scheduleWorkflow(...)`, sonra `scheduler.start()`. Web sürecinde: hiçbir şey, API bir handler'dır.
4. **Sun.** `serve({ fetch })`, ya da kendi Express, Fastify veya Koa sunucunun içinde `toNodeHandler(api)`;
   herhangi bir body parser'dan **önce** bağlanır.
5. **Kapanışı bir kez kur.** `drainOnSignal({ onDrained })`, süreç başına tek çağrı.
6. **SIGTERM ya da SIGINT gelince** süreç boşalır (drain):
   - yeni isteklere `503` (`draining`) döner;
   - çalışan bir koşunun çalışan aracı biter ve kaydedilir, yeni model adımı ya da araç başlamaz, koşu
     serbest bırakılır ve başka bir süreç onu sürdürür;
   - kuyruk yeni iş almaz, zamanlayıcı tetik ateşlemez; elindeki iş biter;
   - elde hiçbir şey kalmayınca ya da 25 saniye sonra (`DRAIN_DEADLINE_MS`) `onDrained` çalışır (HTTP
     sunucusunu, worker'ı, depoyu kapat) ve süreç çıkar: her şey bittiyse `0`, süre dolduysa `1`. İkinci
     sinyal hemen çıkarır.
7. **Süreç yöneticisine drain'den uzun süre ver.** pm2 `kill_timeout: 30000`, Kubernetes
   `terminationGracePeriodSeconds: 30`. pm2'nin varsayılanı 1,6 saniye; yarım kalan bir drain'i öldürür.

Süreç bunun yerine ölürse (çökme, `kill -9`): hiçbir şey kaybolmaz ama drain'i de kimse bitirmez. Her
deponun bir süreç liveness'ı var ve başka bir süreç, ölü sürecin koşularını, sürecin gittiğini görünce
devralır. Donmuş bir süreç asla devralınmaz.

Bilinmesi gereken bir şey: ölü sürecin koşularını devralan executor, bir sürecin ele aldığı ilk koşu,
stream, follow ya da cancel ile başlar. Yeni açılmış ve henüz hiçbir şeye bakmamış bir süreç henüz hiçbir
şey devralmaz. Ölü sürecin tuttuğu koşu, herhangi bir canlı sürece ulaşan ilk isteği ya da
`gnl resume <runId>`'yi bekler.

## 4. Sık yapılan hatalar

Her biri: ne ters gider (sözle) ve onun yerine ne yazılır.

### 4.1 Her yeniden denemede yeni `runId` ya da `workKey`

**Yanlış:** kimlik her çağrıda uydurulur (`crypto.randomUUID()`, zaman damgası) ya da hiç verilmez ve
istemci üretir (`runId` da `workKey` de vermezsen `GnlClient` üretir). Zaman aşımından sonraki yeniden
deneme yeni bir koşu olur: yeni model çağrısı, yeni ücret. Tekrarı tanıyacak bir şey yoktur.

**Doğru:** işi, kendi verinden, ne olduğuna göre adlandır. Yeniden denemede aynı ad, aynı iştir.

```ts
declare const order: { id: string; customerId: string };

const r = await gnl.run('support', {
  workKey: `charge-${order.id}`,     // işe senin verdiğin ad: her yeniden denemede aynı
  resourceId: order.customerId,      // işin kimin olduğu; ad bunun içinde benzersizdir
  prompt: `Charge order ${order.id}`,
});
```

Konuşma kimliği bir iş adı değildir. Bir `workKey`'i yeniden kullanmak "bu aynı iş" demektir, "bir tur
ekle" değil. Sohbet turu `threadId`'dir.

### 4.2 Başka içerikle aynı `workKey`, ya da `resourceId` yok

**Yanlış:** bir `workKey` başka bir prompt için yeniden kullanılır ([`409 run_input_mismatch`](./errors/run_input_mismatch.md), çünkü bir
anahtar bir iştir), ya da ajanın `workScope`'u varsayılan `'resource'` iken `resourceId` olmadan
`workKey` verilir: çağrı reddedilir, çünkü motor işin kimin olduğunu bilemez.

**Doğru:** yeni iş, yeni anahtar. Kuruluma ait bir iş (gece toplu işi) ajanda `workScope: 'org'`
bildirir.

```ts
declare const model: import('@gnldev/durable').ModelInput;

const gnl2 = createGnl({
  storage,
  agents: { reconcile: { model, workScope: 'org' } }, // kişi başına değil, kurulum başına benzersiz
});
await gnl2.run('reconcile', { workKey: 'reconcile-2027-01-01', prompt: 'Reconcile yesterday' });
```

### 4.3 Yan etkisi olan, bunu söylemeyen ya da yanlış söyleyen araç

**Yanlış, üç biçimde:**

- Beyansız bir araç yan etkili sayılır: içinde çökme olunca ya da gövdesi fırlatınca, koşu onu yeniden
  çalıştırmak yerine bir insana "oldu mu?" diye sorar. Güvenli, ama her aksaklık bir insana ulaşır.
  Yalnız okuyan bir araç `sideEffect: false` demeli; böylece hataları modele ulaşır.
- Olmayan bir araca `idempotent: true`: fırlatmadan sonra motor onu aynı adımda yeniden çalıştırır.
- Yeni bir `toolCallId` altındaki aynı eylem (model onu yeniden planlar) aynı çağrı değildir. Anahtar
  yoksa tekrar durdurulur ve sorulur; birleştirilmez.

**Doğru:** her aracı ne ise öyle bildir.

```ts
import { gnlTool } from '@gnldev/durable';
import { tool } from 'ai';
import { z } from 'zod';

// Yalnız okur. Hataları modele gider; model kendini düzeltebilir.
const lookupOrder = gnlTool(
  tool({
    description: 'Look up an order',
    inputSchema: z.object({ orderId: z.string() }),
    execute: async ({ orderId }) => ({ orderId, status: 'shipped' }),
  }),
  { sideEffect: false },
);

// Yazar. Her koşuda iş anahtarı başına bir eylem.
const sendReceipt = gnlTool(
  tool({
    description: 'Email a receipt',
    inputSchema: z.object({ orderId: z.string(), to: z.string() }),
    execute: async ({ orderId, to }) => ({ sent: true, orderId, to }),
  }),
  { sideEffect: true, idempotencyKey: (a: { orderId: string }) => a.orderId, idempotencyWindow: 'cross-run' },
);
```

`idempotencyWindow` olmadan `idempotencyKey`, araç bildirilirken hata fırlatır: anahtarın ne kadar
geçerli olduğunu söyle (`'run'`, `'thread'` ya da `'cross-run'`).

### 4.4 Üretimde bellek içi depo

**Yanlış:** testler dışında `InMemoryStorage` ya da `InMemoryJournal`. Kayıt sürecin içinde yaşar:
yeniden başlatma her koşuyu ve bekleyen her onayı kaybeder; ikinci bir süreç (worker) birincinin hiçbir
şeyini görmez. Hiçbir şey dayanıklı değildir; oysa tam da bunun için geldin.

**Doğru:** tek makine için SQLite, birkaç makine için sunucu veritabanı. Geçiş tek satırdır, tek yerde.

```ts
import { PostgresStorage } from '@gnldev/durable/postgres';

const store = new PostgresStorage({ connectionString: process.env.DATABASE_URL });
```

SQLite gerçek bir depodur ve **tek makinedeki** birkaç süreç için çalışır. Serverless ya da edge
çalışma zamanlarında çalışmaz (`node:sqlite` yoktur); ağ üzerinden bir depo kullan.

### 4.5 Kimlik doğrulama yok, ya da seçmediğin kimlik doğrulama

**Yanlış:** `auth` olmadan `createRestApi(config)`. Her ortamda başlamayı reddeder
(`OpenAccessNotChosenError`); `NODE_ENV` bir şey değiştirmez. Çıkış yolu `allowOpenAccess: true`,
kimliği olmayan her çağıranı sunar: porta ulaşan herkes model bütçeni harcar.

**Doğru:** bir sağlayıcı ver; açık erişimi kapalı bir yerel makineye sakla.

```ts
import { roleAuth } from '@gnldev/auth';
import { createRestApi } from '@gnldev/server';

const api = createRestApi(config, {
  auth: roleAuth({
    admin: { token: process.env.GNL_ADMIN_TOKEN! },   // personel ve Studio
    client: { token: process.env.GNL_CLIENT_TOKEN! }, // kendi sunucun, adını verdiği son kullanıcılar adına
  }),
});
```

Admin ya da client token'ını asla tarayıcıya koyma. Tarayıcı tek bir kullanıcı için bir token alır:
sunucun `signSubjectToken({ sub: userId }, secret)` ile üretir, API onu
`roleAuth({ endUsers: { secret } })` ile kabul eder.

### 4.6 Worker başlatılmadı, ya da kendi sürecinde değil

**Yanlış:** web sürecinden `enqueue(storage.work, ...)` ve `createWorker(...).start()` çalıştıran hiçbir
süreç yok. İş bekler. 10 saniye sonra (`NO_WORKER_NOTICE_MS`) kuyruk iş türü başına bir uyarı basar ve
yalnız bunu yapar.

**Doğru:** kendi worker dosyası, kendi süreci olarak başlatılır (`pnpm worker`) ve kararlı bir `id` ile
enqueue; böylece tekrarlanan istek tek iş olur.

```ts
import { enqueue, createWorker } from '@gnldev/queue';

await enqueue(storage.work!, 'summarize', { text: 'hello' }, { id: 'summary:doc-42' });

const worker = createWorker(storage, {
  summarize: async (payload: { text: string }, ctx) =>
    gnl.run('assistant', { runId: ctx.runId, caller: ctx.caller, prompt: payload.text }),
});
worker.start();
```

`createQueue(storage, handlers)` ikisini tek süreçte yapar; işlerini web sunucusunun yanında
çalıştırabilecek kadar küçük uygulamalar için. Yalnız `await sendEmail()` yapan handler en-az-bir-kez
(at-least-once) çalışır; işi işin koşusundan geçir (`ctx.runId` ile `gnl.run`, ya da `ctx.run`) ve
tekrarlanmaz.

### 4.7 Hiç kapatmamak, hiç boşaltmamak

**Yanlış:** `drainOnSignal` yok. Bir dağıtım SIGTERM yollar ve süreç bir model adımının ya da aracın
ortasında ölür. Hiçbir şey kaybolmaz, çünkü çökme yolu kapsanmıştır; ama koşu, başka bir süreç birincinin
gittiğini fark edene kadar bekler ve çalışmakta olan bir araç "oldu mu?" sorusuna düşer.

**Doğru:** süreç başına bir `drainOnSignal` ve drain'den uzun bekleyen bir süreç yöneticisi.

```ts
import { drainOnSignal } from '@gnldev/durable';

drainOnSignal({
  deadlineMs: 25_000,
  onDrained: async () => { await storage.close?.(); },
});
```

İkinci kez başka seçeneklerle çağırmak hata fırlatır: bir sürecin bir kapanışı olur.

### 4.8 GNL handler'ından önce body parser

**Yanlış:** Express, Fastify ya da Koa'da GNL'den önce bağlanmış global bir `express.json()` (ya da
framework'ün parser'ı). Parser istek gövdesini tüketir ve her `POST`, [`500 body_consumed_upstream`](./errors/body_consumed_upstream.md) ile
başarısız olurken her `GET` çalışır.

**Doğru:** önce GNL'i bağla. Kendi route'ların parser'ını korur.

```ts
import { toNodeHandler } from '@gnldev/server/node';

declare const yourApp: { use(path: string, ...handlers: unknown[]): void };
declare const yourRouter: unknown;

yourApp.use('/gnl', toNodeHandler(api));   // önce
// yourApp.use(express.json());            // sonra, ya da yalnız kendi route'larında
yourApp.use('/app', yourRouter);
```

Express, handler çalışmadan önce bağlama önekini URL'den çıkarır. Geri ekleme.

### 4.9 Bellek yokken `threadId`

**Yanlış:** hiçbir bellek yapılandırılmamışken çağrıda `threadId`. Koşu çalışır; yalnız hatırlamaz. Süreç
bir uyarı basar ("threadId was accepted and then ignored") ve ikinci mesaj sıfırdan başlar.

**Doğru:** belleği bağla, ya da onsuz gitmek istediğini söyle.

```ts
import { createGnl } from '@gnldev/durable';
import { AgentMemory } from '@gnldev/memory';
import type { Storage } from '@gnldev/durable';

const withMemory = createGnl({
  storage,
  agents,
  memoryFactory: (s) => new AgentMemory({ storage: s as Storage }),
});
await withMemory.run('assistant', { workKey: 'chat-1-turn-1', resourceId: 'u-1', threadId: 'chat-1', prompt: 'My name is Ali' });
```

### 4.10 Tarayıcının `approvals`'ını motora iletmek

**Yanlış:** sunucun `approvals`'ı tarayıcının istek gövdesinden okur ve `gnl.run`'a geçirir. Sunucun
onaylamaya yetkilidir; o yüzden ilettiği her şey personelden gelmiş bir evet sayılır: bir kullanıcı,
başkası için tasarlanmış bir çağrıyı onaylayabilir.

**Doğru:** bir insan onay sorusunu kim olduğunu denetleyen route üzerinden cevaplar (Studio, ya da
onaylayabilen bir kimlik bilgisiyle `POST /agents/:name/resume`); kendi kodun `approvals`'ı yalnız
kendi verdiği bir karardan geçirir. İşi başlatan kişinin onaylayan olmaması gerekiyorsa
`approvers: fourEyes()` kullan.

```ts
import { createGnl, fourEyes } from '@gnldev/durable';

const governed = createGnl({ storage, agents, approvers: fourEyes() });
```

### 4.11 Retention yok

**Yanlış:** koşular, bir şey onları süpürene kadar durur ve bir koşu, aldığı prompt'u tutar. Burada hiçbir
şey bunu zamanlamaz. İki maliyet: veritabanı büyür ve kişisel veri içinde kalır. Bir `workKey` ayrıca
yalnız koşu kaydı yaşadığı sürece tanınır; istemcilerinin en uzun yeniden denemesinden kısa bir süpürme,
geç gelen bir yeniden denemenin işi yeniden başlatmasına izin verir (süpürülmüş koşu bir mezar taşı
bırakır ve geç deneme onun yerine [`409 run_swept`](./errors/run_swept.md) ile reddedilir).

**Doğru:** kendi zamanlamanla süpür; istemcilerinin yapabileceği en uzun yeniden denemeden uzun tut.

```ts
import { createRetentionSweeper, toJournal } from '@gnldev/durable';

const sweeper = createRetentionSweeper(toJournal(storage.runs), {
  sweep: { olderThanMs: 30 * 24 * 60 * 60 * 1000 },
  intervalMs: 60 * 60 * 1000,
});
sweeper.start();
```

Ya da cron'dan: `gnl sweep --older-than 30d` (`--yes` ekleyene kadar deneme sürüşü). Bir kişinin verisi,
süpürmeyi beklemekle değil `eraseSubject` ile silinir.

### 4.12 Fiyatı olmayan modelde maliyet limiti

**Yanlış:** fiyat tablosunun tanımadığı bir modelle (yeni bir model, kendi barındırdığın, bir mock)
`limits: { maxCostUsd: 0.5 }`. Adımları $0 sayılır; limit hiç tetiklenmez. Süreç bir uyarı basar ve koşu
sürer. Token kullanımı bildirmeyen bir sağlayıcı, `maxTokens` ve `maxCostUsd`'ye aynısını yapar. Limit
ayrıca koşuyu yalnız bir adımdan **sonra** durdurur; yani tek bir adım limitin üstüne çıkabilir.

**Doğru:** modele bir fiyat ver (`gnl pricing set <model> --input <usd> --output <usd>`, ya da Studio'nun
Pricing sayfası) ve limiti `strict` ile sesli yap.

```ts
const limited = createGnl({
  storage,
  agents,
  limits: { maxCostUsd: 0.5, strict: true }, // fiyatı olmayan modelde uyarı yerine hata fırlatır
});
```

### 4.13 Dış dünyayı değiştiren ama işaretlenmemiş workflow adımı

**Yanlış:** ücret kesen bir fonksiyon için `step('charge', fn)`. İşaretsiz bir adım, içinde çökme olursa
iki kez çalışabilir: journal bir adımın bittiğini yalnız sonucu yazıldıktan sonra bilir.

**Doğru:** `{ sideEffect: true }` ve sağlayıcı olup olmadığını söyleyebiliyorsa bir `recover`. 2. bölümdeki
workflow dosyası bunu gösterir.

### 4.14 Daha küçükler; her birinin adını koyan bir mesajı var

- **Seçenekte yazım hatası** (`storge`, `maxStep`): `createGnl` hata fırlatır ve bildiği adları sıralar.
  Seçeneği yok saymaz.
- **`@hono/node-server@2`:** 1. sürümü kur. CLI, server ve Studio 1.x'e karşı derlenir ve test edilir;
  sürümsüz kurulum 2.x'i çözer ve npm onu `@gnldev/cli`'nin yanında reddeder (`ERESOLVE`).
- **İşlem modlu havuz (transaction-mode pooler) arkasında Postgres** (PgBouncer `pool_mode=transaction`):
  deponun liveness'ı gerçek bir oturum ister ve açılmayı reddeder (`TransactionPoolerError`). Liveness'a
  doğrudan URL'yi ver: `new PostgresStorage({ connectionString: POOLED_URL, liveness: await postgresLiveness({ connectionString: DIRECT_URL }) })`.
- **`GNL_HMAC_KEY`'de 32 bayttan kısa sır:** depo açılmayı reddeder.
- **32 bayttan kısa son kullanıcı sırrı:** `signSubjectToken` hata fırlatır.
- **`approve`'u isteyen kişinin cevaplaması:** [`403 approval_not_permitted`](./errors/approval_not_permitted.md) ile reddedilir. `confirm`
  isteyenin cevaplayabileceği sorudur; `approve` başkası içindir.

## 5. Geliştirme ve üretim

| | Geliştirme | Üretim |
|---|---|---|
| Başlat | `pnpm dev` (`gnl dev`): API ve Studio, tek port, loopback | `pnpm start`, `pnpm worker`, `pnpm schedules`: her biri ayrı süreç |
| Depo | SQLite dosyası (`runs.db`), testlerde bellek içi | Birkaç makine için Postgres, MySQL/MariaDB ya da MongoDB; tek makine için SQLite |
| Model | Sahte model, anahtar yok | Gerçek model; anahtar sunucunun sırlarında, depoda asla |
| Auth | `gnl init`'in `.env`'e yazdığı token | Sunucudan gelen kendi `GNL_ADMIN_TOKEN`'ın (gerekirse viewer, client, son kullanıcı sırrı) |
| Studio | Açık | Aynı auth'un arkasında, ya da bağlı değil |
| Günlük | Başlangıçta basılan koruma matrisi | Bir kez oku: `gnl doctor` onu yüklenen config'ten yeniden basar |
| Limitler | Yok | `limits`, `timeouts`, `budgets`: gerçek model bağlanmadan kur |
| Retention | Yok | Zamanlanmış süpürme (4.11) |
| Kapanış | Ctrl-C | `drainOnSignal` ve 25 sn'nin üstünde kill zaman aşımı |

Üretim kontrol listesi:

1. Sunucu veritabanı, ya da tek dosyalı tek makinede SQLite. Bellek değil.
2. `GNL_HMAC_KEY`, en az 32 baytlık bir sır olarak ayarlı. Yoksa depo kendi anahtarını üretir ve uyarı
   basar; silmeden sonra kalan özetler o zaman yalnız veritabanı yedeği kadar güvenlidir.
3. Kimlik bilgileri ortamda, hiçbiri kodda değil. Süreç biri olmadan başlamayı reddeder.
4. Web, worker ve zamanlayıcı başlatılmış; her biri `drainOnSignal`'li kendi süreci.
5. Bağlantı bütçesi sayılmış: süreç sayısı x havuz boyutu, sunucunun `max_connections`'ından 20 eksiğin
   altında (bkz. [rehber, bölüm 7.9b](./GUIDE.tr.md#79b-kapasite-tek-bir-postgres-neyi-taşır-makine-eklemek-ne-yapar)).
6. `/ready` hazırlık probu (depo cevap vermezse `503`); `/health` canlılık probu.
7. `limits`, `timeouts` ve birkaç müşteri varsa `budgets`. Modelinin `gnl pricing`'de bir fiyatı var, yoksa `maxCostUsd` onu $0 sayar.
8. Zamanlanmış retention, istemcilerinin en uzun yeniden denemesinden uzun.
9. Veritabanı yedeği. Replikasyonda senkron bir standby: tam-bir-kez sözü, veritabanının onayladığı bir
   yazmanın yük devrinde kaybolmadığını varsayar.
10. Yayından önce gerçek deponla bir test, yalnız bellek içiyle değil.

### Ortam değişkenleri

| Değişken | Okuyan | Anlamı |
|---|---|---|
| `GNL_ADMIN_TOKEN` | `gnl dev`, `gnl add host`'un yazdığı `src/app.ts` | Personel ve Studio için bearer token. Hiç kimlik bilgisi yoksa süreç başlamayı reddeder |
| `GNL_VIEWER_TOKEN` | aynı | Salt-okur personel token'ı |
| `GNL_CLIENT_TOKEN` | aynı | Uygulama token'ı: kendi sunucun, `resourceId` ile adını verdiği son kullanıcılar adına |
| `GNL_END_USER_SECRET` | aynı | Uygulamanın `signSubjectToken` ile imzaladığı token'lar için HS256 sırrı (32 bayt ya da fazla) |
| `GNL_HMAC_KEY` | depo | Deponun silmeden sonra tuttuğu özetleri anahtarlayan, 32 bayt ya da daha uzun sır |
| `GNL_ALLOWED_HOSTS` | `@gnldev/auth` | Kimliği olmayan isteklere API'nin cevap verdiği ek host adları (virgülle ayrılmış, ya da `*`) |
| `DATABASE_URL` | `gnl init --store pg`'nin yazdığı config | Sunucu veritabanının bağlantı dizesi |
| `PORT`, `HOST` | `src/server.ts` | Port ve bağlanma adresi (varsayılan `127.0.0.1`; konteynerde `0.0.0.0`) |
| `APP_ORIGIN` | `src/app.ts` | API'yi doğrudan çağırabilen tek tarayıcı origin'i (CORS) |

İlk satırlardaki adlar iskeleninkidir; `createRestApi`'nin kendisi `auth`'u argüman olarak alır ve
token değişkenlerinin hiçbirini okumaz. Sağlayıcı anahtarları (`OPENAI_API_KEY` gibi) sağlayıcının
kendisinindir.

## 6. Sonra nereye

- [API başvurusu](./api/README.md): her export, imzası, varsayılanları ve ne zaman kullanılacağıyla.
- [Rehber](./GUIDE.tr.md): bir koşu nasıl işler, journal neyi tutar, tasarım ödünleri.
- [Çekirdekten tam framework'e](./CORE-TO-FRAMEWORK.tr.md): elindeki bir ajana adım adım ekleme.
- [Hata sayfaları](./errors/README.md): istemciye ulaşan her hata kodu için bir sayfa.
- [Korumalı hızlı başlangıç](./QUICKSTART-PROTECTED.tr.md): beş dakika, reddedilen bir tekrarı izleyerek biter.
