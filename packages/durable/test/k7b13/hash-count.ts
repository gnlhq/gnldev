// K-7b B83 — a counter that reads the same on the base and on the tip: every SHA-256 computation whose input carries a
// marker (a string unique to one start's content) counts once, wherever it is made (a fingerprint is a hash of the
// content; the base and the tip use different helpers, `argsHash` / `rawInputFingerprint` / `contentFingerprint`, but all
// end in `createHash('sha256')`). `node:crypto`'s `createHash` is wrapped and pushed to every ESM importer with
// `syncBuiltinESMExports`. Each counted computation is labelled by the function that asked for it (from the stack).
import { createRequire, syncBuiltinESMExports } from 'node:module';

const require = createRequire(import.meta.url);
const crypto = require('node:crypto') as typeof import('node:crypto');
const real = crypto.createHash;
const state = { marker: '', n: 0, by: {} as Record<string, number> };

function caller(): string {
  const lines = (new Error().stack ?? '').split('\n').slice(3);
  for (const l of lines) {
    const m = /at (?:async )?([\w$.<>]+) \(/.exec(l);
    if (m && !/createHash|Hash\.|wrapped/.test(m[1]!)) return m[1]!;
  }
  return '?';
}

export function installHashCounter(): () => void {
  (crypto as { createHash: unknown }).createHash = function wrapped(this: unknown, ...a: Parameters<typeof real>) {
    const h = real.apply(this, a); const label = caller(); let counted = false;
    const upd = h.update.bind(h);
    (h as { update: unknown }).update = (data: unknown, enc?: unknown) => {
      if (!counted && state.marker && typeof data === 'string' && data.includes(state.marker)) { counted = true; state.n++; state.by[label] = (state.by[label] ?? 0) + 1; }
      else if (!counted && state.marker && Buffer.isBuffer(data) && data.includes(state.marker)) { counted = true; state.n++; state.by[label] = (state.by[label] ?? 0) + 1; }
      upd(data as never, enc as never); return h;
    };
    return h;
  };
  syncBuiltinESMExports();
  return () => { (crypto as { createHash: unknown }).createHash = real; syncBuiltinESMExports(); };
}

/** Hash computations of `marker`-carrying content during `fn`, and who asked for them. */
export async function hashesOf(marker: string, fn: () => Promise<unknown>): Promise<{ n: number; by: Record<string, number> }> {
  state.marker = marker; state.n = 0; state.by = {};
  try { await fn(); } finally { state.marker = ''; }
  return { n: state.n, by: { ...state.by } };
}
