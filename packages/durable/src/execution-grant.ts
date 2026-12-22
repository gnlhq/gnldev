import { ExecutionRevokedError } from './contract/execution-grant.js';
import type { RevokeWhy, ExecutionGrant, UnheededText } from './contract/execution-grant.js';
export { ExecutionRevokedError, revokedWhy, continuesElsewhere } from './contract/execution-grant.js';
export type { RevokeWhy, ExecutionGrant, UnheededText } from './contract/execution-grant.js';

const NEUTRAL: UnheededText = { body: 'the body', signal: 'its signal', lost: 'Work it does now may be repeated by the holder that took it over.', timeout: 'Work it does now may be repeated by the next attempt.' };

/** The warning for a body that kept running after its right ended and did not stop on its signal. */
function unheededWarning(unit: string, why: RevokeWhy, afterMs: number, text: UnheededText): string {
  const tail = `${text.signal} may not be observed — the framework cannot stop code that ignores it.`;
  return why === 'lease-lost'
    ? `${unit}: its lease was lost and the work moved to another holder, but ${text.body} is still running ${afterMs} ms later — ${tail} ${text.lost}`
    : `${unit}: its hold time (maxHoldMs) is up, but ${text.body} is still running ${afterMs} ms later — ${tail} ${text.timeout ?? NEUTRAL.timeout}`;
}

/**
 * A right to execute `unit`, ending at the latest after `maxHoldMs` (`timeout`; default: no limit).
 * `unheededAfterMs`: warn once if the body is still running that long after a `lease-lost` or `timeout`,
 * in the words of `unheeded` (the package's; neutral when omitted).
 * @internal — gnl plumbing between packages: queue, events and scheduler build its options, no host writes them
 * (a host's limit is the package's own option, e.g. the queue's `maxHoldMs`).
 */
export function executionGrant(unit: string, opts: { maxHoldMs?: number; unheededAfterMs?: number; unheeded?: UnheededText } = {}): ExecutionGrant {
  const ctrl = new AbortController();
  let why: RevokeWhy | undefined;
  const timers: Array<ReturnType<typeof setInterval>> = [];
  let inFlight: Promise<void> | undefined;
  const revoke = (w: RevokeWhy, message?: string) => {
    if (why) return;
    why = w;
    ctrl.abort(new ExecutionRevokedError(w, unit, message));
    const after = opts.unheededAfterMs;
    if (after !== undefined && (w === 'lease-lost' || w === 'timeout')) {
      // Cleared by dispose(): the body having stopped is what keeps this warning from being said.
      const t = setTimeout(() => console.warn(unheededWarning(unit, w, after, opts.unheeded ?? NEUTRAL)), after);
      (t as { unref?: () => void }).unref?.();
      timers.push(t as unknown as ReturnType<typeof setInterval>);
    }
  };
  const hold = opts.maxHoldMs;
  if (hold !== undefined && hold !== Infinity) {
    if (!(typeof hold === 'number' && hold > 0)) throw new TypeError(`maxHoldMs must be a positive number of milliseconds (or Infinity), got ${String(hold)}`);
    const t = setTimeout(() => revoke('timeout', `${unit}: held for ${hold} ms (maxHoldMs) — stopped`), hold);
    (t as { unref?: () => void }).unref?.();
    timers.push(t as unknown as ReturnType<typeof setInterval>);
  }
  return {
    signal: ctrl.signal,
    get revoked() { return why; },
    revoke,
    keep(renew, k) {
      const max = k.maxFailures ?? 3;
      let inARow = 0;
      const t = setInterval(() => {
        // The lease is kept after any other revocation: a body that has not stopped yet still holds its work.
        if (inFlight || why === 'lease-lost') return;
        inFlight = renew()
          .then((ok) => { if (!ok) revoke('lease-lost'); else inARow = 0; })
          .catch((err) => {
            inARow++;
            k.onTransient?.(err, inARow);
            if (inARow >= max) revoke('lease-lost', `${unit}: its lease could not be renewed ${inARow} times in a row — taken as lost (its TTL has run out)`);
          })
          .finally(() => { inFlight = undefined; });
      }, Math.max(1, Math.floor(k.everyMs)));
      (t as { unref?: () => void }).unref?.();
      timers.push(t);
    },
    async dispose() {
      for (const t of timers) { clearInterval(t); clearTimeout(t); }
      timers.length = 0;
      await inFlight;
    },
  };
}
