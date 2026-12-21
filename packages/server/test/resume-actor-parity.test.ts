// AYNI ÇAĞIRAN, AYNI runId: `/run` REDDEDİYOR, `/resume` SERVİS EDİYORDU.
//
// Ölçüm (bu dosya yazılmadan önce, canlı kurulumla): 'u-ayse' adına açılmış HAM bir runId'ye
// mallory (kendi adını taşıyan bir kimlik: basic auth, `principal.id = 'mallory'`) uzanıyor.
//
//   POST /agents/a/run     beyan yok → 409 run_actor_mismatch   (motorun actor kilidi ateşliyor)
//   POST /agents/a/run     resourceId=u-ayse (kurbanın adı) → 409 (kenar tatmin oldu, MOTOR yakaladı)
//   POST /agents/a/resume  beyan yok → 200 + "AYSE-SECRET"      ← iki kapıdan da kaçtı
//
// NEDEN KAÇIYOR, ikisi ayrı sebep:
//   • Kenar (`ownershipDenied`) yalnız BEYAN EDİLENİ sorar. Hiçbir şey beyan etmeyen istek sessizce
//     geçer — bu rotanın kendi yorumunun yazdığı gibi, "Unstated stays permitted".
//   • Motorun actor kilidi (`RunActorMismatchError`) burada YAPISAL OLARAK ateşleyemez: resume
//     kendi kendine yeten bir çağrı olduğu için özneyi DONMUŞ `:input`'tan okuyup mühürlüyor
//     (`resourceId: input.resourceId`), damga da o mühürden basılıyor. Yani motor her seferinde
//     ayse'yi ayse ile karşılaştırıyor. Kilit orada, ama karşılaştırdığı iki değer aynı kaynaktan
//     geliyor.
//
// Rotanın kendi yorumu bu senaryoyu zaten yasaklamış: "the body carries `approvals`, so a caller who
// is denied /run could otherwise resume a run someone else started and approve the exact tool call
// the human gate had stopped". Ölçüm o cümlenin harfiyen gerçekleştiğini gösteriyor — mallory /run'da
// reddediliyor, /resume'da hem ayse'nin metnini okuyor hem `approvals` gönderebiliyor.
//
// DÜZELTMENİN SINIRI, bilerek dar: bu kapı yalnız /resume'da ve yalnız MOTORUN SORACAĞI soruyu sorar
// — "adını taşıyan çağıranın kimliği, koşumun doğuşta basılan damgasıyla aynı mı". Adı olmayan
// kimlikler (operatör bearer'ı, `client` uygulama kimliği) motorda olduğu gibi burada da muaf, ve
// damgasız eski koşumlar da öyle: /run'ın bugün reddetmediğini /resume da reddetmez.
import { describe, it, expect, vi } from 'vitest';
import { InMemoryJournal, runOwnerOf } from '@gnldev/durable';
import { frozenRequestOf } from '../../durable/src/run-identity.js';
import { roleAuth } from '@gnldev/auth';
import { createRestApi } from '../src/index.js';
import { asEndUsers } from './end-users.js';
import { call } from './call.js';
import { served018 } from '../../durable/test/store/upgrade/fixture.js';
import { legacy018 } from '../../durable/test/legacy-018.js';

// ONE copy of durable: the 0.18 world this file upgrades and serves is the source copy's, so `@gnldev/durable` is the source
// copy for the whole module graph of this file.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

function mkModel(text: string): any {
  return {
    specificationVersion: 'v2', provider: 'mock', modelId: 'm', supportedUrls: {},
    doGenerate: async () => ({
      content: [{ type: 'text', text }],
      finishReason: 'stop',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      warnings: [],
    }),
  };
}

/** Kendi adını TAŞIYAN kimlik — bağlamanın (ve motordaki damganın) ısırdığı tek sınıf. */
const MALLORY = 'Basic ' + Buffer.from('mallory:p').toString('base64');
const SECRET = 'AYSE-SECRET';

function makeApi() {
  const journal = new InMemoryJournal();
  const api = createRestApi(
    { journal, agents: { a: { model: mkModel(SECRET) } } } as never,
    {
      auth: asEndUsers(roleAuth({
        client: { token: 'C' },
        superAdmin: { token: 'A' }, // staff: names nobody, exempt
        admin: { user: 'mallory', pass: 'p' }, // an END USER, see asEndUsers
      }), ['mallory']),
    } as never,
  );
  return { api: api as never, journal };
}

const post = (api: never, path: string, authorization: string, body: unknown) =>
  call(api, path, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

/** Ayşe'nin koşumu, uygulama kimliğiyle onun adına açılır — damga (`actor`) doğuşta basılır. */
async function seeded() {
  const { api, journal } = makeApi();
  const r = await post(api, '/agents/a/run', 'Bearer C', { runId: 'raw-ayse', prompt: 'hi', resourceId: 'u-ayse' });
  expect(r.status).toBe(200);
  expect(await frozenRequestOf(journal, 'raw-ayse')).toMatchObject({ actor: 'u-ayse', hasInput: true });
  const owner = await runOwnerOf(journal, 'raw-ayse');
  expect(owner.state === 'owned' && owner.owner.kind === 'user' ? owner.owner.id : owner.state).toBe('u-ayse');
  return { api, journal };
}

// Refusals below are 404: to a caller who is not staff, someone else's run answers as one that does
// not exist (see foreign-write-is-missing.test.ts).
describe('POST /agents/:name/resume — damga eşitliği (/run neyi reddediyorsa o da reddeder)', () => {
  it('ANCHOR: the same caller on /run is refused at the edge (404, as an absent run) and learns no owner', async () => {
    const { api } = await seeded();
    const res = await post(api, '/agents/a/run', MALLORY, { runId: 'raw-ayse', prompt: 'zzz' });
    // An end user is bound to itself by default now, so `ownershipDenied` answers before the engine's
    // actor lock can. That lock's 409 said "run 'raw-ayse' belongs to actor 'u-ayse'" — the sentence
    // `FOREIGN_PARTY_DETAIL_FIELDS` could not redact. An end user no longer reaches it on this path.
    // 404 `run_not_found`, the answer `/resume` gives: someone else's run reads as one that is not there.
    expect(res.status).toBe(404);
    expect(await res.text(), 'the refusal named the owner').not.toContain('u-ayse');
  });

  it('KIRMIZI: beyan etmeyen yabancı kimlik, başkasının koşumunu resume edemez', async () => {
    const { api } = await seeded();
    const res = await post(api, '/agents/a/resume', MALLORY, { runId: 'raw-ayse' });
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain(SECRET);
  });

  it('KIRMIZI: kurbanın adını beyan etmek kapıyı GÖLGELEYEMEZ (kenar tatmin olsa da)', async () => {
    // `ownershipDenied`'ın beklentisi query > gövde sırasıyla kuruluyor, yani saldırgan kurbanın
    // adını yazarak o kapıyı memnun edebilir — /run'da bunu motor yakalıyor (409). Burada motor
    // ateşleyemediği için kapının çağıranın KENDİ kimliğine bakması, beyanına değil, şart.
    const { api } = await seeded();
    for (const claim of ['?resourceId=u-ayse', '']) {
      const res = await call(api, `/agents/a/resume${claim}`, {
        method: 'POST',
        headers: { authorization: MALLORY, 'content-type': 'application/json' },
        body: JSON.stringify({ runId: 'raw-ayse', resourceId: 'u-ayse', approvals: { charge: true } }),
      });
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain(SECRET);
    }
  });

  it('koşum mallory’nin kendisininse resume çalışır — kapı sahibi durdurmaz', async () => {
    const { api } = makeApi();
    const start = await post(api, '/agents/a/run', MALLORY, { runId: 'raw-mallory', prompt: 'hi' });
    expect(start.status).toBe(200);
    const res = await post(api, '/agents/a/resume', MALLORY, { runId: 'raw-mallory' });
    expect(res.status).toBe(200);
  });

  it('operatör (adı olmayan bearer) ve uygulama kimliği muaf kalır — motordaki muafiyetin aynısı', async () => {
    const { api } = await seeded();
    // Operatör: cred'de `user` yok → principal.id yok → motorda da damga basılmaz, kapı da susar.
    expect((await post(api, '/agents/a/resume', 'Bearer A', { runId: 'raw-ayse' })).status).toBe(200);
    // Uygulama kimliği, kendi kullanıcısı adına: `client`ın işi zaten öznesini beyan etmek.
    expect((await post(api, '/agents/a/resume', 'Bearer C', { runId: 'raw-ayse', resourceId: 'u-ayse' })).status).toBe(200);
  });

  /**
   * A 0.18 run of Ayşe's, written by the published 0.18.0 (a record shape today's door does not write), whose `:input` is then
   * changed by `edit`; the store is upgraded and served, and the api runs over it. The run must exist and not be Mallory's.
   */
  async function legacySeeded(edit: (rec: Record<string, unknown>) => Record<string, unknown>) {
    const old = await legacy018();
    const model = { specificationVersion: 'v4', provider: 'm', modelId: 'm', supportedUrls: {}, doGenerate: async () => ({ content: [{ type: 'text', text: SECRET }], finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } }, warnings: [] }) };
    const w = await served018(async (j) => {
      await old.durable.runDurable({ runId: 'raw-ayse', journal: j, model, prompt: 'hi', resourceId: 'u-ayse' });
      const rec = (await j.get('raw-ayse:input')) as Record<string, unknown>;
      await j.put('raw-ayse:input', edit({ ...rec, actor: 'u-ayse' }));
    });
    const api = createRestApi({ storage: w.storage, agents: { a: { model: mkModel(SECRET) } } } as never, {
      auth: asEndUsers(roleAuth({ client: { token: 'C' }, superAdmin: { token: 'A' }, admin: { user: 'mallory', pass: 'p' } }), ['mallory']),
    } as never) as never;
    const owner = await runOwnerOf(w.journal, 'raw-ayse');
    expect(owner.state, 'the upgraded run exists').toBe('owned');
    expect(owner.state === 'owned' && owner.owner.kind === 'user' && owner.owner.id === 'mallory', 'it is not Mallory\'s').toBe(false);
    return { api, w };
  }

  it('a run stamped with an actor but no recorded subject: only the actor says whose it is', async () => {
    // A host that writes its own route passes `actor` without sealing a subject, so the record carries
    // an actor and no `resourceId`. The subject gate has nothing to compare; the actor is the only
    // owner on file, and an end user is still held to it.
    const { api, w } = await legacySeeded(({ resourceId: _drop, ...actorOnly }) => actorOnly);
    try {
      expect(await frozenRequestOf(w.journal, 'raw-ayse'), 'the actor stamp is on file').toMatchObject({ actor: 'u-ayse' });
      const res = await post(api, '/agents/a/resume', MALLORY, { runId: 'raw-ayse' });
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain(SECRET);
    } finally { await w.close(); }
  });

  it('an unstamped (older) run: /run and /resume still answer the same — both refuse', async () => {
    // A record born before 71ae8269: an owner, no actor stamp. The engine's lock is silent on it, but
    // the owner is recorded, and an end user is held to its own.
    const { api, w } = await legacySeeded(({ actor: _drop, ...withoutActor }) => withoutActor);
    try {
      expect((await frozenRequestOf(w.journal, 'raw-ayse'))?.actor, 'no actor stamp is on file').toBeUndefined();
      expect((await post(api, '/agents/a/run', MALLORY, { runId: 'raw-ayse', prompt: 'hi' })).status).toBe(404);
      expect((await post(api, '/agents/a/resume', MALLORY, { runId: 'raw-ayse' })).status).toBe(404);
    } finally { await w.close(); }
  });
});
