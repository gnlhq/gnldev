// THE KEY (design §7d, P7-2, P7-17, P7-19, P7-20).
//
// K is the operator's key, `GNL_HMAC_KEY`, given through configuration and never stored by the engine; it
// must be at least 32 bytes, and the store refuses to open with a shorter one. When no key is configured, the
// store generates one at its first start and keeps it in `store_facts` (the fact `hmac_key:<key_id>`, the fact
// `hmac_key_current` naming the key in use), both first-wins, and says so in a warning at every start.
// A KEY ID is hex(HMAC-SHA256(K, 'key-id')) cut to 16 characters: it names a key without revealing it.
// Rotation: a new key is configured and the previous ones stay configured beside it (`previousHmacKeys`).
//
// THE CLAIM KEY is derived ONCE, HMAC-SHA256(K_first, 'claim-digest'), from the first key the store had; that
// key's id is recorded first-wins in the fact `claim_key_id`, and every process derives the claim key from the
// key with that id, so a rotation never moves a claim digest. Only the id is stored (the derived key would be
// the operator's secret in the database). A process that does not have the key with the recorded id is
// refused at open (StoreKeyMissingError), with the one-line exit of configuring that key again.
import { createHmac, randomBytes } from 'node:crypto';
import { StoreKeyMissingError, StoreKeyTooShortError } from './errors.js';
import type { Fact, FactValue } from './schema/types.js';

export const KEY_MIN_BYTES = 32;

/** A key's bytes: a string is its UTF-8 bytes. Refused when shorter than 32 bytes. */
export function keyBytes(key: string | Uint8Array, option: string): Buffer {
  const b = typeof key === 'string' ? Buffer.from(key, 'utf8') : Buffer.from(key.buffer, key.byteOffset, key.byteLength);
  if (b.length < KEY_MIN_BYTES) throw new StoreKeyTooShortError(b.length, option);
  return b;
}

export const keyIdOf = (k: Uint8Array): string => createHmac('sha256', k).update('key-id').digest('hex').slice(0, 16);

/** What the key ring needs of `store_facts`, on every store. */
export interface FactsIO {
  readPrefix(prefix: string): Promise<Fact[]>;
  tx<T>(fn: (io: { insert(key: string, v: FactValue): Promise<'inserted' | 'existed'>; read(key: string): Promise<Fact | undefined> }) => Promise<T>): Promise<T>;
}

export interface KeyRing {
  /** The id of the key new digests are made with. */
  readonly currentKeyId: string;
  /** Whether that key is one the store generated and keeps (no GNL_HMAC_KEY configured). */
  readonly generated: boolean;
  /** The recorded id of the claim key's source key. */
  readonly claimKeyId: string;
  /** Every key id this process can compute a digest under (configured, previous, stored). */
  readonly knownKeyIds: readonly string[];
  /** HMAC-SHA256(K, tag || 0x00 || org_id || 0x00 || id) under the current key, as raw bytes, with its key id. */
  digest(tag: string, orgId: string, id: string): { readonly keyId: string; readonly digest: Buffer };
  /** The same digest under every known key (a lookup's IN list). */
  digestsUnderEveryKey(tag: string, orgId: string, id: string): Array<{ readonly keyId: string; readonly digest: Buffer }>;
  /** A claim's key digest: HMAC-SHA256(claim key, d), raw bytes. */
  claimDigest(d: string | Uint8Array): Buffer;
}

export const GENERATED_KEY_WARNING = '@gnldev/durable: no GNL_HMAC_KEY is configured, so this store uses a key it generated and keeps in its own table (store_facts). '
  + 'The digests that outlive an erasure are then pseudonymous, not anonymous: against a leaked database backup they protect only with your own key. '
  + 'Set GNL_HMAC_KEY to a secret of at least 32 bytes (the generated key stays known while rows still name it).';

const CURRENT = 'hmac_key_current';
const STORED = 'hmac_key:';
const CLAIM_KEY_ID = 'claim_key_id';

export async function resolveKeyRing(io: FactsIO, o: { configured?: Buffer; previous: readonly Buffer[]; warn: (m: string) => void }): Promise<KeyRing> {
  const keys = new Map<string, Buffer>();
  const add = (k: Buffer) => { const id = keyIdOf(k); if (!keys.has(id)) keys.set(id, k); };
  if (o.configured) add(o.configured);
  for (const k of o.previous) add(k);
  const addStored = async () => { for (const f of await io.readPrefix(STORED)) if (f.value) add(Buffer.from(f.value, 'base64')); };
  // THE ORDER OF THESE TWO READS is what lets openers of a fresh store start together: the claim key's id is read
  // FIRST, the stored keys AFTER. A generated key's row (`hmac_key:<id>`) is committed before any opener records
  // that id as `claim_key_id` (the claim is written in a later transaction, by an opener that already read or
  // wrote the key), so a reader that sees the recorded id sees the key's row too. Read the other way round, an
  // opener could list the stored keys before another opener's key was committed, then see that opener's claim
  // id, and be refused for a key the store holds (measured: StoreKeyMissingError on a fresh store's open).
  // Plain reads, no write transaction: opening a store whose facts are written writes nothing and waits on no writer
  // (on SQLite a transaction here is BEGIN IMMEDIATE, which queues behind another connection's write lock).
  const readFact = async (k: string) => (await io.readPrefix(k)).find((f) => f.key === k);
  const recorded = (await readFact(CLAIM_KEY_ID))?.value;
  await addStored();
  // A store whose claim key's source is not among the keys is refused before anything is written (no key generated).
  if (recorded != null && !keys.has(recorded)) throw new StoreKeyMissingError(recorded, 'claim key (store_facts claim_key_id)');

  let current: Buffer;
  let generated = false;
  if (o.configured) {
    current = o.configured;
  } else {
    const curId = (await readFact(CURRENT))?.value;
    const kept = curId ? (await readFact(`${STORED}${curId}`))?.value : undefined;
    current = kept ? Buffer.from(kept, 'base64') : await io.tx(async (t) => {
      let cur = await t.read(CURRENT);
      if (!cur) {
        const fresh = randomBytes(32);
        const id = keyIdOf(fresh);
        if (await t.insert(CURRENT, { value: id }) === 'inserted') {
          await t.insert(`${STORED}${id}`, { value: fresh.toString('base64') });
          return fresh;
        }
        cur = await t.read(CURRENT);
      }
      const stored = await t.read(`${STORED}${cur!.value}`);
      if (!stored?.value) throw new StoreKeyMissingError(String(cur!.value), 'current generated key (store_facts hmac_key_current)');
      return Buffer.from(stored.value, 'base64');
    });
    add(current);
    generated = true;
    o.warn(GENERATED_KEY_WARNING);
  }
  const currentKeyId = keyIdOf(current);
  // Recorded already: first wins, so the insert would change nothing — it is not written.
  const claimKeyId = recorded != null ? String(recorded) : await io.tx(async (t) => {
    await t.insert(CLAIM_KEY_ID, { value: currentKeyId });
    return String((await t.read(CLAIM_KEY_ID))!.value);
  });
  if (!keys.has(claimKeyId)) await addStored(); // another opener recorded first, with the key it generated
  const claimSource = keys.get(claimKeyId);
  if (!claimSource) throw new StoreKeyMissingError(claimKeyId, 'claim key (store_facts claim_key_id)');
  const claimKey = createHmac('sha256', claimSource).update('claim-digest').digest();
  const digestUnder = (k: Buffer, tag: string, orgId: string, id: string) => createHmac('sha256', k).update(`${tag}\u0000${orgId}\u0000${id}`, 'utf8').digest();
  return Object.freeze({
    currentKeyId,
    generated,
    claimKeyId,
    knownKeyIds: Object.freeze([...keys.keys()]),
    digest: (tag: string, orgId: string, id: string) => ({ keyId: currentKeyId, digest: digestUnder(current, tag, orgId, id) }),
    digestsUnderEveryKey: (tag: string, orgId: string, id: string) => [...keys].map(([keyId, k]) => ({ keyId, digest: digestUnder(k, tag, orgId, id) })),
    claimDigest: (d: string | Uint8Array) => createHmac('sha256', claimKey).update(d).digest(),
  });
}
