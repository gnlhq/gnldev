// XID — kanallar-arası normalize İŞ KİMLİĞİ anahtarı (heyet v1 #3).
//
// Sorunun özü anahtar problemiydi, anlam problemi değil: 'TV-42' ile 'tv-42' aynı işin iki
// yazımıdır ve normalize edilince AYNI anahtara düşerler — arama yok, vektör yok, embedder yok;
// tek bir O(1) journal okuması. Böylece "bu iş kimliği daha önce, HERHANGİ BİR KANALDAN yapıldı
// mı?" sorusu sohbet/batch/API/cron ayrımı olmadan cevaplanır.
//
// HEYETİN MİMARİ HÜKMÜ (Hüküm B — tüm hücreleri bağlar): bu kayıt YALNIZ VERİ taşır (kim, hangi
// kanal, ne zaman, hangi runId). "Reddet/sor/atla" kararı buraya GÖMÜLMEZ — karar, okuyanın
// profil hücresinden gelir: aynı kayda headless çarpınca reddeder, assistant çarpınca "bu iş bu
// sabah 03:00 batch'inde yapılmış — yine de yapayım mı?" diye sorar.
//
// Kapsam RESOURCE (kullanıcı): kimliğin sahibi kişidir; kiracı öneki (withOrg) zaten üstünü örter.
// resourceId'siz koşularda XID yazılmaz (sahipsiz kimlik anahtarı, komşu kullanıcının işini
// gölgeleyebilir) — beyanlı araçta bir kez loud-warn edilir, sessiz-inert bırakılmaz.
// GDPR: kişi-silme yüzeyi `purgeResource(journal, resourceId)` — bu aileyi (ve HERMES kişisel
// derslerini) süpürür. purgeThread bu aileye DOKUNMAZ ve thread silinse bile XID işi hatırlar —
// bilinçli: 'başka kanaldan yapılmıştı' hafızasının ömrü konuşmanın değil KİŞİNİN kaydıdır.
//
// WHEN IT IS WRITTEN depends on what the reader's cell does with it. Where it is a DECISION (a
// duplicate policy that refuses or asks), it is claimed in flight before the effect and completed on
// success (`claimXidIn` over its side row, completed by the call's `endCall`): a process that dies after the effect still
// leaves "may have run" behind. Where it is only a warning ('warn', 'off', the args modes), it is
// written after success, best-effort — losing it loses one future warning.
import { argsHash } from './hash.js';
import { normalizeId, extractSemFields, type SemanticIdentity } from './semantic-dup.js';
import type { Journal } from './journal.js';
import { stampIsLive } from './liveness.js';
import type { PriorHolder } from './side-success.js';
import { procStampFor } from './process-liveness.js';
import { sameCall } from './call-identity.js';
import type { CallStanding } from './call-standing.js';
import type { XidRecord, XidCompletion } from './contract/store-shapes.js';
export type { XidRecord, XidCompletion } from './contract/store-shapes.js';



/** The id without a completion recorded beside it (K12-43): what its holder wrote. */
export function xidWithoutCompletion(rec: XidRecord): XidRecord {
  const { completedBy: _c, ...rest } = rec;
  return rest;
}

/** The completed twin recorded beside an in-flight id's holder (K12-43), unless it is `self`; `undefined`: none. */
export function besideXidOf(rec: XidRecord | undefined, self?: { runId: string; toolCallId: string }): XidCompletion | undefined {
  const c = rec?.inFlight === true ? rec.completedBy : undefined;
  if (!c || (self !== undefined && sameCall(c, self))) return undefined;
  return c;
}

/**
 * The in-flight id one call holds: its key and the value it last wrote (every later write is a CAS over it). `prior`: the id
 * this call took over from an owner its approval stood for (K12-39, attempt.ts `takeOverXid`) — what giving it back restores.
 */
export interface XidHeld { key: string; claimed: XidRecord; prior?: XidRecord }

/** Kimlik değerleri ':' içerebilir; anahtar sınırını bozmasın diye hash'lenir — düz metin kayıtta durur. */
export const xidKey = (resourceId: string, toolName: string, identity: Record<string, string>): string =>
  `xid:res:${resourceId}:${toolName}:${argsHash(identity)}`;

export interface XidPlan {
  resourceId: string;
  toolName: string;
  identity: Record<string, string>;
  amounts: Record<string, number>;
  channel?: string;
}

/** Araç beyanından plan kur — semanticIdentity.keys AYNEN yeniden kullanılır (yeni beyan yok):
 *  kimliği zaten beyan etmiş araç, kanallar-arası korumayı bedavaya alır. */
export function xidPlanOf(id: SemanticIdentity, toolName: string, args: unknown, resourceId: string, channel?: string): XidPlan {
  const fields = extractSemFields(id, args);
  const identity: Record<string, string> = {};
  for (const k of id.keys) identity[k] = normalizeId(fields.identity[k]);
  return { resourceId, toolName, identity, amounts: fields.amounts, channel };
}

/**
 * THE IN-FLIGHT FORM of a cross-channel id: the attempt of `runId`/`toolCallId` holds this work, dated `at`, judged by its
 * own TTL and by `stamp` (the process and the hold of that attempt). The one shape a claim writes (`claimXidIn`)
 * and the one a call answered "it did not run" is set back to while its run will attempt it again (durable-tool
 * `sideRecordsOfACallThatDidNotRun`).
 */
export function inFlightXid(
  plan: Pick<XidPlan, 'toolName' | 'identity' | 'amounts' | 'channel'>, runId: string, toolCallId: string, at: number, ttlMs: number,
  stamp: { proc?: string; hold?: string },
): XidRecord {
  return {
    v: 1, toolName: plan.toolName, identity: plan.identity, amounts: plan.amounts,
    first: { runId, toolCallId, at, ...(plan.channel ? { channel: plan.channel } : {}) },
    inFlight: true, ttlMs, ...(stamp.proc !== undefined ? { proc: stamp.proc } : {}), ...(stamp.hold !== undefined ? { hold: stamp.hold } : {}),
  };
}

/**
 * WHERE A CROSS-CHANNEL ID IS KEPT (attempt.ts `DupCell`, the same split): its journal key (a windowed call's, until S4),
 * or the store's side row of a call-mode call (side-rows.ts). `asItsCallSays` answers `standing: 'not-run'` with no
 * `stored` when it gave the id back (read it again); with `stored`, the id as read is free to take over (`rec` released).
 */
export interface XidCell {
  readonly key: string;
  get(): Promise<XidRecord | undefined>;
  insert(claimed: XidRecord): Promise<boolean>;
  replace(from: XidRecord, claimed: XidRecord, takeOver?: boolean): Promise<boolean>;
  asItsCallSays(raw: XidRecord): Promise<{ rec: XidRecord | undefined; standing?: CallStanding; stored?: XidRecord }>;
}

/** The in-flight claim of a cross-channel id over its side row (`XidCell`). */
export async function claimXidIn(
  cell: XidCell, journal: Journal, plan: XidPlan, runId: string, toolCallId: string, staleTtlMs: number, windowTtlMs?: number, hold?: string,
): Promise<{ won: true; held: XidHeld } | { won: false; cur: XidRecord; stored: XidRecord }> {
  const { key } = cell;
  const now = journal.now ? await journal.now() : Date.now();
  const claimed = inFlightXid(plan, runId, toolCallId, now, staleTtlMs, { ...procStampFor(journal), ...(hold ? { hold } : {}) });
  // A lost write is read again and judged again, never answered with "nothing there": two calls taking
  // the same released slot over at once must not both come away free to run. Bounded: a row that reads
  // as absent yet refuses an insert (a `put(key, undefined)` leftover) fails the call before its effect,
  // loudly, rather than spinning or running unguarded.
  for (let round = 0; round < 16; round++) {
    const stored = await cell.get();
    if (stored === undefined) {
      if (await cell.insert(claimed)) return { won: true, held: { key, claimed } };
      continue;
    }
    // Read through its call's record (X4); a stale one is given back, and the slot is read again.
    const read = await cell.asItsCallSays(stored);
    if (read.standing === 'not-run' && read.stored === undefined) continue;
    const raw = read.stored ?? stored; // what the read left in the store (completed over a success, repaired)
    const cur = read.rec!;
    const at = cur.first?.at ?? 0;
    // A COMPLETED id read as in flight is judged by its call's record; one stored in flight by its own stamp (the record
    // may be a later attempt of the same call — this claim's own).
    const readAsInFlight = raw.inFlight !== true && cur.inFlight === true;
    const stale = readAsInFlight ? read.standing === 'open'
      : cur.inFlight === true && !(await stampIsLive(at, cur.ttlMs ?? staleTtlMs, now, cur, journal));
    const windowExpired = windowTtlMs !== undefined && cur.released !== true && (cur.inFlight !== true || stale) && now - at > windowTtlMs;
    const own = cur.first !== undefined && sameCall(cur.first, { runId, toolCallId });
    // A CALL IS NEVER A DUPLICATE OF ITSELF (AC1): a completed id that names the claiming call is its own index entry.
    const takeable = cur.released === true || windowExpired || (stale && own) || (readAsInFlight && own);
    // `stored`: the value in the store as read (what a takeover's compare-and-set must match, attempt.ts `takeOverXid`).
    if (!takeable) return { won: false, cur, stored: raw };
    if (await cell.replace(raw, claimed)) return { won: true, held: { key, claimed } };
  }
  throw new Error(`@gnldev/durable: the cross-channel id ${key} kept changing under this call and could not be claimed — the call did not run`);
}

/** Kanallar-arası tutar kıyası — confirm süslemesi ve batch preflight'ı AYNI mantığı kullanır
 *  (kopya = drift; denetçi uygulama listesi). Sayısal olmayan/eksik taraf 'farklı' sayılmaz. */
export function amountsDifferOf(rec: XidRecord, args: unknown): string[] {
  return Object.keys(rec.amounts).filter((k) => {
    const mine = Number((args as Record<string, unknown> | null | undefined)?.[k]);
    return Number.isFinite(mine) && rec.amounts[k] !== mine;
  });
}

/** Soru/rapor metinleri için insan-okur özet: "5 dk önce, sohbetten". */
export function xidWhen(rec: XidRecord, nowMs: number): string {
  const age = agoText(nowMs - rec.first.at);
  return rec.first.channel ? `${age}, via ${rec.first.channel}` : age;
}

/** "5 min ago" for an age in ms — one wording for every question that says when something happened. */
export function agoText(ageMs: number): string {
  const mins = Math.round(Math.max(0, ageMs) / 60_000);
  return mins < 1 ? 'just now' : mins < 60 ? `${mins} min ago` : mins < 1440 ? `${Math.round(mins / 60)} h ago` : `${Math.round(mins / 1440)} d ago`;
}
