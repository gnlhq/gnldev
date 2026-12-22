// FAZ-6 — semantik-farkındalıklı idempotency katmanı (anlamsal mükerrer-aday kapısı).
//
// WHAT THIS IS, stated with the discipline the heyet mandated: hash-based dedup is byte identity;
// This layer finds PAST side-effect work that looks similar IN MEANING ("create product ABC" said
// two different ways) and — only when the DETERMINISTIC field comparison also matches — surfaces it
// as an approval question. The embedding is a CANDIDATE FINDER, never a decider:
//
//   exact-hash layers (1-4)  →  hit: replay, this file never runs
//   toolName hard filter     →  a different tool is never a candidate (cross-tool negation gate)
//   cosine over the THREAD's own records  →  candidates (recall only)
//   discriminator fields     →  differ: candidate DROPS (intra-tool negation gate)
//   identity fields (normalized equality) + amount fields (exact equality)  →  the DECISION
//   __gnl_suspend            →  the ONLY exit: a human answers, shown the first result
//
// Score alone NEVER suspends. Nothing here is ever told to the model (a model that "knows it was
// done" may skip the call itself — indirect silent dedup; permanent rule). Numbers/amounts never
// enter the embedded text. The canonical sentence is built ONLY from validated tool args (never the
// thread's free text — the injection boundary). Data lives in the store under the thread (`call_claims` `sem` rows,
// `semantic_pairs`), so ONE purgeThread reclaims vectors, tombstones and verdicts together; records survive RUN
// retention on purpose (yesterday's work must outlive its run's log).
// Best-effort and fail-open end to end: an unreachable embedder degrades to today's behavior — it
// never blocks a tool result and never takes the layers below with it.
import type { Journal } from './journal.js';
import { assertThreadId } from './journal.js';
import { runRuleLadder, rulesConfigOf } from './semantic-rules.js';
import type { RuleTrace } from './semantic-rules.js';
import { validateJudgeConfig } from './semantic-judge.js';
import { readCallStanding } from './call-standing.js';
import { doubtFormOf } from './durable-tool.js';
import type { PriorHolder } from './side-success.js';

/** Run-level half of the double opt-in (`limits.sideEffectDuplicates.semantic`). */
export interface SemanticDupConfig {
  /** SAME signature as @gnldev/memory's observational `embed` — one closure can serve both. The
   *  Caller owns the provider, the API key and the bill (a local model behind this closure keeps
   *  Data on the machine entirely — see the README recipe). */
  embed: (texts: string[]) => Promise<number[][]>;
  /** REQUIRED stamp — vectors from different models are apples and oranges; a record whose stamp
   *  Differs is EXCLUDED from comparison (never silently compared) and reported once. */
  embedModelId: string;
  /** Candidate threshold (cosine), default 0.60 — deliberately generous: recall-side misses are the
   *  Safe direction (an unasked question), and the deterministic phase filters the rest. */
  minSimilarity?: number;
  /** How many best-scoring candidates enter the deterministic phase (default 3). */
  topK?: number;
  /**
   * FAZ-7 (v2) — the deterministic rule ladder for candidates whose identity fields are NOT equal.
   * `true` takes the defaults; an object tunes them. PURE DATA on purpose: it survives the
   * frozen-limits round-trip intact (unlike the closures beside it), so a resumed run's ladder is
   * the same ladder. Absent = the ladder does not run and every identity-MISS candidate is gray.
   *
   * OPT-IN by decision (heyet H4): the ladder can turn a case that v1 only counted into a question
   * an operator sees, and a new question source arriving in a minor upgrade is a surprise.
   */
  rules?: true | import('./semantic-rules.js').SemanticRulesConfig;
  /**
   * FAZ-7 (v2) — the judge for the gray residue. Requires a qualification certificate; see
   * semantic-judge.ts for why an unexamined judge is refused at config time rather than at runtime.
   * Absent = the residue stays unasked (v1 behavior) and is counted as `grayUnjudged`.
   */
  judge?: import('./semantic-judge.js').SemanticJudgeConfig;
}

/** Tool-level half of the double opt-in (`tool.semanticIdentity`). */
export interface SemanticIdentity {
  /** The business-identity arg fields (e.g. ['sku'], ['orderId']). REQUIRED and non-empty — the
   *  Quality of this declaration IS the quality of the protection (documented Achilles heel). */
  keys: string[];
  /** Canonical sentence override — THE PII redaction point: only this string ever reaches the
   *  Embedder. Default: `"<toolName>: <normalized key values>"`. Receives ONLY the args.
   *  Also the recall-quality lever: mixed-language term pairs ("Karanlık mod" vs "Dark mode") are a
   *  measured embedder blind spot, and a pair the recall gate drops never reaches rules or judge —
   *  normalize free-text identity terms to one canonical language here. No framework dictionary. */
  describe?: (args: unknown) => string;
  /** Magnitude gate: identity-equal candidates whose amounts differ suspend with an explicit
   *  "amounts differ" message instead of a plain duplicate question. Exact equality. */
  amountFields?: string[];
  /** Intra-tool negation gate (cancel/direction/type booleans+enums): a candidate whose
   *  Discriminator differs is DROPPED deterministically — no vector is asked about negation. */
  discriminatorFields?: string[];
}

/** Journal value at `xthr:<threadId>:sem-<toolName>-<argsHash>`. */
export interface SemDupRecord {
  v: 1;
  toolName: string;
  argsHash: string;
  embedModelId: string;
  templateVersion: string;
  /** The exact sentence that was embedded — kept so a future model swap CAN re-embed (v1 doesn't). */
  canonical: string;
  /** Float32Array → base64. Absent when the embedder failed at write time (fields still wrote —
   *  The deterministic half of the protection survives an embedder outage). */
  vecB64?: string;
  identity: Record<string, string>;
  amounts: Record<string, number>;
  discriminators: Record<string, string>;
  firstToolCallId: string;
  /** The run and the record of the call that wrote it (X4: the call's record is the truth, this record an index of it). */
  firstRunId?: string;
  callKey?: string;
  /**
   * PROVISIONAL (K-12): written when the call's attempt starts, while its outcome is open ("in progress, outcome not
   * known"); the success write replaces it with the final record (no flag, `at` = the success time). Whether the
   * call is unfinished or succeeded is never read from this flag — it is read from the call's own record, as for
   * every side record (call-standing.ts); the flag only says which `at` the record holds and that a success
   * must replace it, not keep it first-wins.
   */
  provisional?: true;
  /** Set on a provisional record whose call has passed the race check and is on its way to its body (K12-20). */
  committed?: true;
  at: number;
  /**
   * THE HOLDER A SUCCESS DISPLACED (K12-44): this final record is a success written over another call's provisional record
   * (side-success.ts). The success is the record, and that call is kept here: its own effect may have happened too. A later
   * answer that it did not run takes off only this.
   */
  priorHolder?: PriorHolder;
}

export const SEM_TEMPLATE_VERSION = '1';

export const semKey = (threadId: string, toolName: string, argsHash: string): string =>
  (assertThreadId(threadId), `xthr:${threadId}:sem-${toolName}-${argsHash}`);

/** Normalized equality for identity values: trim + NFKC + case-fold — 'ABC-1' vs 'abc-1' class
 *  Differences close deterministically instead of leaning on the probabilistic side.
 *
 *  A Date is converted BEFORE String(), because `String(date)` renders in the host's local zone and
 *  an identity that depends on where the worker runs is not an identity. Measured on the same
 *  instant with the same code:
 *
 *    TZ=Europe/Istanbul  →  'thu jan 01 2026 03:00:00 gmt+0300 (gmt+03:00)'
 *    TZ=UTC              →  'thu jan 01 2026 00:00:00 gmt+0000 (coordinated universal time)'
 *
 *  Two workers in two zones therefore read the same job as two different jobs and the protection
 *  disappears silently. A model-generated argument cannot reach here as a Date — JSON turns it into
 *  an ISO string on the way in — so the exposure is programmatic callers, which is exactly the shape
 *  of a database row whose timestamp column arrives as a Date object.
 *
 *  An Invalid Date normalizes to '' (carries no identity) rather than to the text 'invalid date',
 *  which would have made every unparseable date collide as though they were one job.
 *
 *  KEYS CHANGE FOR DATES ONLY. The identity is hashed into the journal key itself, so there is no
 *  record to upgrade in place — records written before this are reached by their old key and no
 *  longer matched. Strings and numbers hash exactly as before; the only keys that move are the ones
 *  that were already zone-dependent, i.e. the ones that were already wrong. */
export const normalizeId = (v: unknown): string => {
  // A scalar keeps its historical text, byte for byte — the identity is hashed into journal keys, so
  // any change here would orphan every record written before (pinned by the scalar tests).
  if (v === null || typeof v !== 'object' || v instanceof Date) return normalizeScalarId(v);
  // An array / object identity (d25/20: an order's `items`, a `shipTo`) is its CANONICAL form, and
  // that form is owned HERE and nowhere else: XID, the confirm decoration and the semantic gate all
  // read identity through this function, so they cannot disagree on what "the same job" is.
  //   - TYPE-PRESERVING: `[1,2]` and `['1','2']` are different jobs (strings are quoted, numbers are
  //     not), which `String()` flattened to the same '1,2'.
  //   - UNORDERED: `[A,B]` and `[B,A]` are the same order — an array is read as a MULTISET (sorted
  //     canonical elements; a repeated element still counts, `[A,A,B]` != `[A,B,B]`), and an object's
  //     fields are sorted by name. The safe side of the ambiguity: a re-ordered duplicate order is
  //     caught instead of slipping through; the price is a question on a tool whose list order is
  //     meaningful (a route) — such a tool declares the leaf fields, or `describe`, instead.
  //   - leaves normalize as scalars always did (trim, NFKC, case-fold; Date → ISO instant).
  // An empty collection carries no identity, exactly like an absent field ('').
  const c = canonicalNested(v, new WeakSet());
  return c === '[]' || c === '{}' ? '' : c;
};

const normalizeScalarId = (v: unknown): string =>
  String((v instanceof Date ? (Number.isNaN(v.getTime()) ? '' : v.toISOString()) : v) ?? '')
    .trim().normalize('NFKC').toLowerCase();

/** JSON-shaped canonical text of a nested identity value (see normalizeId). Strings are quoted, so
 *  they never collide with a number/boolean leaf. Cycles end in a marker rather than a throw — the
 *  call-time check (identityUnusableReason) is what reports them. */
function canonicalNested(v: unknown, seen: WeakSet<object>): string {
  if (v === null || v === undefined) return 'null';
  if (v instanceof Date) return JSON.stringify(normalizeScalarId(v));
  if (typeof v === 'string') return JSON.stringify(normalizeScalarId(v));
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'bigint') return `${v}n`;
  if (typeof v !== 'object') return JSON.stringify(normalizeScalarId(v)); // symbol/function: carries no identity, never reaches here past the call-time check
  if (seen.has(v)) return '"~cycle"';
  seen.add(v);
  try {
    if (Array.isArray(v)) return `[${v.map((e) => canonicalNested(e, seen)).sort().join(',')}]`;
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalNested(o[k], seen)}`).join(',')}}`;
  } finally {
    seen.delete(v);
  }
}

/** The first leaf inside an identity value that carries no identity (a function, an Invalid Date, a
 *  cycle), with its path — `undefined` when every leaf does. */
function unusableLeaf(v: unknown, path: string, seen: WeakSet<object>): string | undefined {
  if (typeof v === 'function' || typeof v === 'symbol') return `${path} holds a ${typeof v}, which carries no identity (every call would compare equal)`;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? `${path} holds an Invalid Date — every unparseable date normalizes to the same text, so every call would compare equal` : undefined;
  if (v === null || typeof v !== 'object') return undefined;
  if (seen.has(v)) return `${path} is a circular reference, which has no finite identity`;
  seen.add(v);
  try {
    for (const [k, e] of Array.isArray(v) ? v.map((e, i) => [String(i), e] as const) : Object.entries(v)) {
      const why = unusableLeaf(e, `${path}[${k}]`, seen);
      if (why) return why;
    }
    return undefined;
  } finally {
    seen.delete(v);
  }
}

export interface SemFields {
  identity: Record<string, string>;
  amounts: Record<string, number>;
  discriminators: Record<string, string>;
}

export function extractSemFields(id: SemanticIdentity, args: unknown): SemFields {
  const a = (args ?? {}) as Record<string, unknown>;
  const identity: Record<string, string> = {};
  for (const k of id.keys) identity[k] = normalizeId(a[k]);
  const amounts: Record<string, number> = {};
  for (const k of id.amountFields ?? []) {
    const n = Number(a[k]);
    // NaN is never stored: NaN !== NaN would flag two identically-amount-less calls as "amounts
    // differ", and JSON backends silently turn NaN into null (store-dependent behavior). Absent on
    // both sides = equal; absent on one side = differ — stated by construction.
    if (Number.isFinite(n)) amounts[k] = n;
  }
  const discriminators: Record<string, string> = {};
  for (const k of id.discriminatorFields ?? []) discriminators[k] = normalizeId(a[k]);
  return { identity, amounts, discriminators };
}

/** The embedded sentence. Default deliberately excludes amounts and discriminators (they are the
 *  DECISION layer's job) and everything not declared (nothing undeclared leaks to the provider). */
export function canonicalTextOf(id: SemanticIdentity, toolName: string, args: unknown, fields: SemFields): string {
  if (typeof id.describe === 'function') return String(id.describe(args));
  return `${toolName}: ${id.keys.map((k) => fields.identity[k]).join(' ')}`;
}

// ── config-time validation (THROW, not warn — a static contradiction must be impossible to ship) ──

export function validateSemanticConfig(raw: unknown): void {
  const cfg = raw as { action?: unknown; scope?: unknown; semantic?: Partial<SemanticDupConfig>; byClass?: Record<string, { action?: unknown; scope?: unknown }>; default?: { action?: unknown; scope?: unknown } } | null | undefined;
  const sem = cfg && typeof cfg === 'object' ? cfg.semantic : undefined;
  if (!sem) return;
  // SINIF-BAZLI form (K29): action/scope tek alan değil hücrelerdedir. Semantik yalnız SUSPEND
  // hücrelerine uygulanır (dupConfigOf) — o hücrelerin (ve default'un, suspend ise) scope'u 'thread'
  // olmalı; hiç suspend hücresi yoksa semantik ölü ağırlıktır ve LOUD reddedilir (sessiz-inert yasağı).
  if (cfg && typeof cfg === 'object' && 'byClass' in cfg && cfg.byClass) {
    const cells = [...Object.values(cfg.byClass), ...(cfg.default ? [cfg.default] : [])];
    const suspendCells = cells.filter((c) => c && c.action === 'suspend');
    if (suspendCells.length === 0) {
      throw new Error("@gnldev/durable: sideEffectDuplicates.semantic with byClass form requires at least one 'suspend' cell — the semantic gate's only exit is the human question; without a suspend cell it would be silently inert.");
    }
    for (const c of suspendCells) {
      if (c!.scope !== 'thread') {
        throw new Error("@gnldev/durable: byClass form — every 'suspend' cell that the semantic gate can apply to must declare scope: 'thread' (the layer answers \"was this done earlier IN THIS CONVERSATION\").");
      }
    }
    // embed/embedModelId kontrolleri aşağıda ortak yoldan devam eder.
  } else if (cfg!.action !== 'suspend') {
    throw new Error(
      "@gnldev/durable: sideEffectDuplicates.semantic requires action: 'suspend' — the ONLY exit of the semantic gate is the approval question; any other action would make it a silent (or blocking) decider.",
    );
  }
  const isByClass = !!(cfg && typeof cfg === 'object' && 'byClass' in cfg && cfg.byClass);
  if (!isByClass && cfg!.scope !== 'thread') {
    // Düz formun scope kontrolü — byClass formunda scope hücre hücre yukarıda doğrulandı.
    throw new Error(
      "@gnldev/durable: sideEffectDuplicates.semantic requires scope: 'thread' — the layer answers \"was this done earlier IN THIS CONVERSATION\"; no other scope is defined.",
    );
  }
  if ((sem as { embedStripped?: boolean }).embedStripped === true) return; // the frozen-limits round-trip: declaratively present, functionally inactive (see run.ts serializableLimits)
  if (typeof sem.embed !== 'function') {
    throw new Error('@gnldev/durable: sideEffectDuplicates.semantic.embed must be a (texts: string[]) => Promise<number[][]> closure.');
  }
  if (typeof sem.embedModelId !== 'string' || sem.embedModelId.length === 0) {
    throw new Error(
      '@gnldev/durable: sideEffectDuplicates.semantic.embedModelId is required — vectors from different models must never be compared, and the stamp is how records from a swapped model are excluded.',
    );
  }
  // FAZ-7 (v2): the judge's config-time gate. Deliberately BEHIND the embedStripped early return
  // above — a resumed run carries a stripped, closure-less block and must not be re-validated as if
  // the caller had just written it.
  const j = (sem as SemanticDupConfig).judge;
  if (j) {
    for (const w of validateJudgeConfig(j).warnings) console.warn(w);
    if ((sem as SemanticDupConfig).rules === undefined) {
      // NOT a throw (heyet H5): a judge without the ladder is expensive, not contradictory — the
      // throws in this file are reserved for configurations that are installed and inert. Without
      // rules EVERY identity-MISS candidate is gray, so the judge is fully used, just unfiltered.
      console.warn(
        "@gnldev/durable: sideEffectDuplicates.semantic.judge is configured without `rules` — every candidate whose identity fields differ will be sent to the judge. The rule ladder settles a third of them deterministically and drops a third of the look-alikes for free; consider `rules: true`.",
      );
    }
  }
}

/**
 * THE CALL-TIME HALF of the identity declaration's validation, and the mirror image of the throw
 * below. `assertSemanticIdentity` catches a gate that is INSTALLED BUT INERT (`keys: []`); this
 * catches one that is installed and FIRES AT EVERYTHING — the direction the design panel assumed
 * could not happen. Its conscious-risk list predicted that a bad `keys` declaration would quietly
 * DISABLE the layer and surface as a "no strong candidates" anomaly. Measured, it does the opposite:
 *
 *   keys:['payload'] where payload is an object → every call's identity is '[object object]'
 *   keys:['userID']  where the arg is 'userId'  → every call's identity is ''
 *   keys:['items']   with [1,2] vs ['1','2']    → both stringify to '1,2'
 *
 * In all three the canonical sentences come out byte-identical too, so cosine is 1.0 and the
 * deterministic phase reports "identity equal": EVERY call after the first becomes an approval
 * question, forever (a tombstone settles only the pair it was born for, and the next call brings a
 * new hash). The predicted telemetry stays at zero because nothing is being DROPPED — everything is
 * matching. So the operator gets a question storm with no counter that explains it, and a question
 * storm is how an operator learns to approve without reading, which is how a REAL duplicate gets
 * approved too.
 *
 * Runtime rather than config time on purpose: the keys are static but the VALUES arrive with the
 * call, which puts this on the `warnThreadScopeFallback` side of the panel's own line — a call-time
 * condition stands the layer down FOR THAT CALL (today's behavior, the safe direction) instead of
 * throwing a running job.
 *
 * Checked regardless of `describe`: a custom canonical sentence fixes what the EMBEDDER sees, but
 * the identity comparison still reads these same fields, and that comparison is the decision.
 *
 * @returns why the declaration cannot identify THIS call, or undefined when it can.
 */
export function identityUnusableReason(id: SemanticIdentity, args: unknown): string | undefined {
  const a = (args ?? {}) as Record<string, unknown>;
  // Both loops below read through this, not through `a[k]` — see the prototype note in the first one.
  // Applying it in one place and not the other is how the first version of this fix still let
  // `keys: ['constructor']` through: the type checks saw `undefined` and passed it on, then the
  // all-empty test reached Object via the prototype, found a non-empty string, and called the
  // declaration sound.
  const own = (k: string): unknown => (Object.prototype.hasOwnProperty.call(a, k) ? a[k] : undefined);
  for (const k of id.keys) {
    // OWN property only. Read through the prototype and this check misses its own target: `keys:
    // ['constructor']` resolves to Object and `['toString']` to a function — both are truthy
    // non-primitives that sail past a bare `typeof` test, and both then normalize to ONE constant
    // string for every call, which is exactly the "every call compares equal" failure named below.
    // Measured before this line existed: both returned undefined, i.e. "declaration is fine".
    const v = own(k);
    if (typeof v === 'function') {
      return `identity key '${k}' holds a function, which carries no identity (every call would compare equal) — declare the leaf field instead`;
    }
    // A DATE is deliberately not in this class: `String(d)` varies per call, so it identifies. Saying
    // otherwise would stand the layer down on a declaration that works — a protection switched off by
    // an upgrade, silently, which is worse than the imprecision it was meant to prevent.
    //
    // An INVALID one is the exception, and it is the exception this guard exists for: every
    // unparseable date stringifies to the SAME 'Invalid Date', so `new Date('garbage')` and
    // `new Date('other-garbage')` compare equal — the literal "every call compares equal" failure,
    // arriving through the one type that was waved through. `z.coerce.date()` on a malformed string
    // produces exactly this, silently, which is how it would reach here in practice.
    if (v instanceof Date) {
      if (Number.isNaN(v.getTime())) {
        return `identity key '${k}' holds an Invalid Date — every unparseable date normalizes to the same text, so every call would compare equal; validate the field or declare the raw value instead`;
      }
      continue;
    }
    // An ARRAY or OBJECT identifies (d25/20): normalizeId reads it as a type-preserving, unordered
    // canonical form. What still cannot identify is a LEAF inside it — a function, an Invalid Date, a
    // cycle — and that is reported with its path, by the same rule as a top-level leaf.
    if (v !== null && typeof v === 'object') {
      const why = unusableLeaf(v, `identity key '${k}'`, new WeakSet());
      if (why) return `${why} — declare the leaf field instead`;
    }
  }
  // EVERY key empty means the declaration matched nothing at all: a misspelled key, or a tool whose
  // schema moved under it. Deliberately NOT "any key empty" — a declaration like ['sku','warehouse']
  // with an optional warehouse absent on both sides is a legitimate, correctly-matching identity, and
  // refusing it would take away a question this layer exists to ask. (Both shapes are pinned.)
  if (id.keys.every((k) => normalizeId(own(k)) === '')) {
    return `none of the declared identity keys (${id.keys.join(', ')}) is present in the arguments — every call would compare equal to every other`;
  }
  return undefined;
}

export function assertSemanticIdentity(toolName: string, id: SemanticIdentity): void {
  if (!Array.isArray(id.keys) || id.keys.length === 0) {
    throw new Error(
      `@gnldev/durable: tool '${toolName}' declares semanticIdentity with EMPTY keys — the identity declaration IS the protection; an installed-but-inert gate is the false confidence this throw exists to prevent.`,
    );
  }
}

// ── vector plumbing ──

export function encodeVec(vec: number[]): string {
  return Buffer.from(new Float32Array(vec).buffer).toString('base64');
}
export function decodeVec(b64: string): Float32Array {
  const buf = Buffer.from(b64, 'base64');
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
}
export function cosine(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < n; i++) { dot += a[i]! * b[i]!; na += a[i]! * a[i]!; nb += b[i]! * b[i]!; }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

// Process-local embed cache: pure COST saving, never correctness — decisions read the journal, and a
// restart losing this Map costs exactly one extra provider call. Keyed by model+hash so a model swap
// can't serve stale vectors. LRU via Map insertion order, capped.
const EMBED_CACHE_MAX = 500;
const embedCache = new Map<string, Float32Array>();

// Embedder outage visibility: N consecutive failures → ONE operational incident per streak (a warn
// log per call is how a protection stays silently absent for weeks).
const OUTAGE_STREAK = 3;
const embedFailStreaks = new Map<string, number>(); // per embedModelId — a healthy embedder's success must not reset a broken one's streak

export interface EmbedOutcome {
  vec?: Float32Array;
  failed: boolean;
  /** True exactly once per failure streak, at the OUTAGE_STREAK'th consecutive failure. */
  outage: boolean;
}

export async function embedCached(cfg: SemanticDupConfig, text: string): Promise<EmbedOutcome> {
  // K20: the cache key must identify the STORED CONTENT ITSELF — an args-derived hash collides
  // across tools (createProduct/deleteProduct with the same args) and would serve one tool's
  // canonical vector into the OTHER tool's permanent record. The canonical text is short; itself is the key.
  const k = `${cfg.embedModelId}:${SEM_TEMPLATE_VERSION}:${text}`;
  const hit = embedCache.get(k);
  if (hit) return { vec: hit, failed: false, outage: false };
  try {
    const [raw] = await cfg.embed([text]);
    if (!raw || raw.length === 0) throw new Error('embed returned an empty vector');
    const vec = new Float32Array(raw);
    embedCache.set(k, vec);
    if (embedCache.size > EMBED_CACHE_MAX) embedCache.delete(embedCache.keys().next().value!);
    embedFailStreaks.set(cfg.embedModelId, 0);
    return { vec, failed: false, outage: false };
  } catch {
    const streak = (embedFailStreaks.get(cfg.embedModelId) ?? 0) + 1;
    embedFailStreaks.set(cfg.embedModelId, streak);
    return { vec: undefined, failed: true, outage: streak === OUTAGE_STREAK };
  }
}

// ── write side ──

export interface SemPlan {
  cfg: SemanticDupConfig;
  id: SemanticIdentity;
  threadId: string;
  toolName: string;
  argsHash: string;
  fields: SemFields;
  canonical: string;
}

/**
 * A call's semantic record before it has a first call and a time: what its success writes, PLANNED when the
 * call is claimed and kept on the attempt's record (durable-tool `PlannedSideRecords`), so whoever settles the
 * call writes it — the engine, or a person's answer in gnl pending, which has no embedder. Plain data.
 * `vecB64` is the canonical sentence's vector when the embedder gave one at the claim.
 */
export interface SemDraft {
  threadId: string;
  toolName: string;
  argsHash: string;
  embedModelId: string;
  canonical: string;
  identity: Record<string, string>;
  amounts: Record<string, number>;
  discriminators: Record<string, string>;
  vecB64?: string;
}

/** The draft of a call's semantic record: the deterministic half, and the vector (fail-open: an embed failure drops it, never the record). */
export async function semDraftOf(plan: SemPlan): Promise<{ draft: SemDraft; embedded: EmbedOutcome }> {
  const embedded = await embedCached(plan.cfg, plan.canonical);
  return {
    draft: {
      threadId: plan.threadId, toolName: plan.toolName, argsHash: plan.argsHash, embedModelId: plan.cfg.embedModelId,
      canonical: plan.canonical, identity: plan.fields.identity, amounts: plan.fields.amounts, discriminators: plan.fields.discriminators,
      ...(embedded.vec ? { vecB64: encodeVec(Array.from(embedded.vec)) } : {}),
    },
    embedded,
  };
}

// ── read side ──

/** A candidate the deterministic half could not settle — the judge's input, carried whole so the
 *  caller can ask about it without re-scanning. */
export interface GrayCandidate {
  rec: SemDupRecord;
  score: number;
  trace: RuleTrace[];
  /** The earlier work finished (`completed`), or its attempt has not finished and may have run (`in-flight`, K-12). */
  state: 'completed' | 'in-flight';
}

export type SemVerdict =
  | {
      kind: 'none';
      embedFailed?: boolean;
      outage?: boolean;
      noListKeys?: boolean;
      /** Identity mismatch with no ladder configured (v1's only signal, still counted). */
      droppedIdentity?: number;
      droppedStamp?: number;
      /** FAZ-7: negation gate drops — counted now, because a silent drop is still a decision (H18). */
      droppedDiscriminator?: number;
      /** FAZ-7: ladder said 'separate' — a deterministic, explainable drop. */
      droppedByRule?: number;
      /** FAZ-7: the residue, best-scoring first. Empty/absent when nothing reached gray. */
      gray?: GrayCandidate[];
      /** The race check (`me`): a later attempt still at its own check would be the twin — read again once it ends (ScanScope). */
      undecided?: true;
    }
  | {
      kind: 'suspend';
      score: number;
      firstToolCallId: string;
      /** The run and the record of the call the earlier record names (read again where an approval answers the question, K-12). */
      firstRunId?: string;
      callKey?: string;
      priorHash: string;
      priorCanonical: string;
      amountsDiffer: string[];
      /** The earlier work finished, or its attempt has not finished and may have run (K-12): the words differ, the question is the same. */
      state: 'completed' | 'in-flight';
      /** 'identity' = v1's deterministic field equality; 'rule' = the ladder normalized both sides
       *  into equality. Both are deterministic; the distinction drives the message and telemetry. */
      origin: 'identity' | 'rule';
      trace?: RuleTrace[];
    };

/**
 * `me`: the scan is made by a call whose own provisional record is already written (the race check, durable-tool): of two
 * calls that started together and passed the gate both, the one that started later — by the date of its record, then
 * its arguments' digest — is the one asked. Finished work is a candidate whenever it started.
 *
 * AN ATTEMPT STILL AT ITS OWN CHECK that started after `me` (a provisional record not yet `committed`, its holder live) is
 * not asked about now: it is the one to be asked, but only if its own check reads `me`'s record — and that is not known
 * here. Its check may have read the thread before `me`'s record was written (the order of the dates is not the order in
 * which the records became readable: two writes in one millisecond, or on Postgres a write that becomes readable after a
 * later-dated one), and then it found nothing and goes on to its body. So such a record is reported `undecided`, and the
 * caller reads again once that check has ended: committed — it goes on to its body, and `me` is asked; removed — it was
 * asked, and `me` goes on. `undecided: 'ask'` (the wait is over): it is a candidate like any other. One whose attempt is
 * over without passing its check (asked, given back) has no body on its way: no candidate. One whose holder is not live
 * never ends its check: a candidate (its call may yet be taken over past every gate).
 */
export interface ScanScope {
  me?: { at: number; argsHash: string };
  /** A later attempt still at its own check: reported as `undecided` ('wait', the default) or a candidate ('ask'). */
  undecided?: 'wait' | 'ask';
  /** Records that are not candidates for this scan (the twin a question already named: an approval looks for any other, K12-28). */
  except?: (rec: SemDupRecord) => boolean;
}

/** The candidate scan. Everything probabilistic ends at "candidate"; everything that decides is
 *  Deterministic field equality. Returns 'none' loudly-typed rather than throwing — fail-open. */
export async function findSemanticCandidate(journal: Journal, plan: SemPlan, ttlMs: number | undefined, opts: ScanScope | undefined, source: SemSource): Promise<SemVerdict> {
  // FAIL-OPEN AS A MECHANICAL BOUND, not a promise: every journal read below lives inside this one
  // try — a single flaky get/now must degrade to 'none', never throw the TOOL CALL itself into
  // 'failed' (that would be a regression from today's behavior, the opposite of best-effort).
  try {
    return await scanCandidates(journal, plan, ttlMs, opts, source);
  } catch {
    return { kind: 'none' };
  }
}

/**
 * WHERE A THREAD'S SEMANTIC RECORDS ARE KEPT: the store's `sem` side rows (side-rows.ts `semRowSource`), and the pairs a
 * person ruled different work (`semantic_pairs` `kind = 'tomb'`). Each record is named by its journal-form key, the name
 * every reader compares (AG3, call-standing.ts).
 */
export interface SemSource {
  /** The keys of the thread's records of the plan's tool. */
  list(plan: Pick<SemPlan, 'threadId' | 'toolName'>): Promise<string[]>;
  get(key: string): Promise<SemDupRecord | undefined>;
  /** A record whose call did not run and never will again: removed. */
  drop(key: string, rec: SemDupRecord): Promise<void>;
  /** A record left completed over a call answered "it did not run" whose run attempts it again: set to its attempt's form (AD3). */
  afterNotRun(key: string, rec: SemDupRecord, reading: import('./call-standing.js').CallReading, ref: import('./call-standing.js').CallRef): Promise<void>;
  /** Whether a person ruled the pair of these two argument digests different work (either order). */
  ruledDifferent(plan: Pick<SemPlan, 'threadId' | 'toolName'>, a: string, b: string): Promise<boolean>;
}

async function scanCandidates(journal: Journal, plan: SemPlan, ttlMs: number | undefined, opts: ScanScope | undefined, source: SemSource): Promise<SemVerdict> {
  // Every record is read, whatever an earlier scan of the same call saw: a record is judged by what it says at this read
  // (the record at a key can be another attempt's since, K12-20; a read that failed judged nothing).
  const keys = (await source.list(plan).catch(() => [] as string[]))
    .filter((k) => k !== semKey(plan.threadId, plan.toolName, plan.argsHash));
  if (keys.length === 0) return { kind: 'none' };

  const nowMs = journal.now ? await journal.now() : Date.now();
  let droppedStamp = 0;
  const candidates: Array<{ rec: SemDupRecord; state: 'completed' | 'in-flight'; undecided?: true }> = [];
  for (const k of keys) {
    const rec = await source.get(k);
    if (!rec || rec.v !== 1) continue;
    // The cross-tool AND cross-thread gates are DECISIONS, so they are enforced against the record's
    // own ADDRESS — a raw prefix cannot carry either, on any backend (measured identically on
    // InMemory, SQLite and Postgres). `xthr:<threadId>:sem-<toolName>-<argsHash>` is built
    // from separators that both threadIds and tool names may themselves contain, so the single
    // prefix `xthr:a:sem-order-` matches BOTH tool 'order-cancel' in thread 'a' AND tool 'order' in
    // a thread literally named 'a:sem-order-x'. The first leak quotes another TOOL's work into the
    // question (the cross-tool negation gate this layer exists to provide); the second quotes
    // another THREAD's — its canonical sentence and its firstToolCallId — across the boundary that
    // is also the tenancy and PII boundary.
    // TWO checks, because neither implies the other. The first is the cross-TOOL gate, compared
    // against the scan's tool. The second is the cross-THREAD gate: rebuilt from THIS scan's
    // threadId plus the record's OWN fields, so it is self-consistent by construction for a record
    // that really lives here and fails for one reached through an ambiguous prefix. (The foreign
    // thread's record passes the first check — same tool name — and only the address catches it.)
    if (rec.toolName !== plan.toolName) continue;
    if (opts?.except?.(rec)) continue;
    if (k !== semKey(plan.threadId, rec.toolName, rec.argsHash)) continue;
    if (ttlMs !== undefined && nowMs - rec.at > ttlMs) continue; // aged out of the window
    if (rec.embedModelId !== plan.cfg.embedModelId || rec.templateVersion !== SEM_TEMPLATE_VERSION || !rec.vecB64) {
      droppedStamp++; // never compared silently across models/templates — excluded and counted
      continue;
    }
    // A human already ruled this pair "different work" — never re-asked, whichever of the two calls starts later
    // (the ruling is about the PAIR, read in either order). A read that fails is not swallowed here: the whole scan
    // answers 'none' (findSemanticCandidate's fail-open), never a question over a pair a person may have ruled on.
    if (await source.ruledDifferent(plan, rec.argsHash, plan.argsHash)) continue;
    // AN INDEX OF ITS CALL (X4): read through the call's own record. The record exists exactly while the call's outcome
    // is open (K-12), and what the call's record says decides how it is met: succeeded — the earlier work, as ever;
    // unfinished (an attempt in its body, one that died there, a body that threw, unanswered) — an attempt that has not
    // finished and may have run: a candidate like any other, in other words; settled as not run (answered "it did not
    // run", a plain failure, a claim given back) — no candidate; one that did not run and never will again leaves a
    // stale record: removed. A record that names no run speaks as before. Only through a record of the same work (AG3,
    // call-standing.ts).
    const ref = { ...(rec.callKey ? { key: rec.callKey } : {}), ...(rec.firstRunId ? { runId: rec.firstRunId } : {}), toolCallId: rec.firstToolCallId, work: { kind: 'sem' as const, key: k, toolName: rec.toolName, argsHash: rec.argsHash } };
    const reading = await readCallStanding(journal, ref);
    const { standing } = reading;
    if (standing === 'not-run') { await source.drop(k, rec); continue; }
    if (standing === 'open' || standing === 'live') {
      // Answered "it did not run" and its run attempts it again: removed (it has no in-flight form) — the new attempt writes it again (AD3, AB2, K-12 A2).
      if (reading.answeredNotRun) { await source.afterNotRun(k, rec, reading, ref); continue; }
      // A plain failure (a body that said it did not run): settled, nobody is asked — not a candidate. Its own attempt removed the record when it failed.
      if (reading.rec?.status === 'failed' && doubtFormOf(reading.rec) === undefined) continue;
      // An attempt that has passed its own check (`committed`) is on its way to its body: it is asked about whatever its date.
      // One dated after `me` that has not passed its check is the one to be asked if its check reads `me` (ScanScope): its
      // attempt over without passing it (asked, given back) is no body on its way — no candidate; still at it, undecided until
      // its check ends; its holder not live, a candidate.
      const later = opts?.me !== undefined && !(rec.at < opts.me.at || (rec.at === opts.me.at && rec.argsHash < opts.me.argsHash));
      if (later && rec.provisional === true && rec.committed !== true) {
        if (reading.rec?.status !== 'running') continue;
        if (standing === 'live' && opts?.undecided !== 'ask') { candidates.push({ rec, state: 'in-flight', undecided: true }); continue; }
      }
      candidates.push({ rec, state: 'in-flight' });
      continue;
    }
    // A provisional record whose call's record is gone (erased with its run) stands for nothing.
    if (rec.provisional === true && standing === 'unknown') continue;
    candidates.push({ rec, state: 'completed' });
  }
  if (candidates.length === 0) return { kind: 'none', ...(droppedStamp ? { droppedStamp } : {}) };

  const embedded = await embedCached(plan.cfg, plan.canonical);
  if (!embedded.vec) return { kind: 'none', embedFailed: true, outage: embedded.outage, ...(droppedStamp ? { droppedStamp } : {}) };

  const minSim = plan.cfg.minSimilarity ?? 0.6;
  const topK = plan.cfg.topK ?? 3;
  const scored = candidates
    .map(({ rec, state, undecided }) => ({ rec, state, undecided, score: cosine(embedded.vec!, decodeVec(rec.vecB64!)) }))
    .filter((c) => c.score >= minSim)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  // MONOTONICITY (heyet H17, the property this loop shape exists to protect): v2 must never take
  // away a question v1 would have asked. The candidates are walked in score order and ANY identity
  // (or ladder) match returns immediately; gray candidates are only COLLECTED, never returned early.
  // Reversing that — returning the first gray for judging — would let a high-scoring gray outrank a
  // lower-scoring but identity-equal candidate behind it, and the certain question would be lost to
  // a probabilistic one.
  const rules = rulesConfigOf(plan.cfg.rules);
  let droppedIdentity = 0;
  let droppedDiscriminator = 0;
  let droppedByRule = 0;
  const gray: GrayCandidate[] = [];
  // A later attempt still at its own check that would be the question's twin: `me` is asked only if a finished check says so.
  let undecided = false;
  for (const { rec, state, score, undecided: atItsCheck } of scored) {
    const discKeys = plan.id.discriminatorFields ?? [];
    if (discKeys.some((k) => (rec.discriminators[k] ?? '') !== (plan.fields.discriminators[k] ?? ''))) {
      // Negation gate — deterministic and final: a declared discriminator difference is the tool
      // author saying "these are opposite actions". It never reaches the ladder or the judge.
      droppedDiscriminator++;
      continue;
    }
    const idEqual = plan.id.keys.every((k) => (rec.identity[k] ?? '') === (plan.fields.identity[k] ?? ''));
    if (idEqual && atItsCheck) { undecided = true; continue; }
    if (idEqual) {
      const amountsDiffer = (plan.id.amountFields ?? []).filter((k) => rec.amounts[k] !== plan.fields.amounts[k]);
      return { kind: 'suspend', score, firstToolCallId: rec.firstToolCallId, ...(rec.firstRunId ? { firstRunId: rec.firstRunId } : {}), ...(rec.callKey ? { callKey: rec.callKey } : {}), priorHash: rec.argsHash, priorCanonical: rec.canonical, amountsDiffer, origin: 'identity', state };
    }
    // Score alone still never suspends. What follows is deterministic structure, not similarity.
    if (!rules) { droppedIdentity++; if (!atItsCheck) gray.push({ rec, score, trace: [], state }); continue; }
    const ladder = runRuleLadder(plan.id.keys, rec.identity, plan.fields.identity, rules);
    if (ladder.kind === 'separate') { droppedByRule++; continue; }
    if (ladder.kind === 'match' && atItsCheck) { undecided = true; continue; }
    if (ladder.kind === 'match') {
      const amountsDiffer = (plan.id.amountFields ?? []).filter((k) => rec.amounts[k] !== plan.fields.amounts[k]);
      return {
        kind: 'suspend', score, firstToolCallId: rec.firstToolCallId, ...(rec.firstRunId ? { firstRunId: rec.firstRunId } : {}), ...(rec.callKey ? { callKey: rec.callKey } : {}), priorHash: rec.argsHash,
        priorCanonical: rec.canonical, amountsDiffer, origin: 'rule', trace: ladder.trace, state,
      };
    }
    droppedIdentity++;
    if (!atItsCheck) gray.push({ rec, score, trace: ladder.trace, state });
  }
  return {
    kind: 'none',
    ...(undecided ? { undecided } : {}),
    ...(droppedIdentity ? { droppedIdentity } : {}),
    ...(droppedStamp ? { droppedStamp } : {}),
    ...(droppedDiscriminator ? { droppedDiscriminator } : {}),
    ...(droppedByRule ? { droppedByRule } : {}),
    ...(gray.length ? { gray } : {}),
  };
}
