// K-7b round 2 test helper (copy of k7b/capture.ts; the "differs" test also accepts payload / arguments / content,
// the words B13 gives the queue and MCP places). K-7b test helper — where a "same run id, different input" warning is looked for, and what its text must say.
//
// WHERE THE WARNING GOES IS NOT DECIDED (question 1 in k7b-testler.md). This helper therefore listens on every
// channel a Node process has for a developer-facing message: console.warn / console.error / console.info /
// console.log / console.debug, `process.emitWarning`, and direct writes to stderr/stdout. Whichever of these
// the implementation picks, the tests see it. If the architect picks a channel outside this list (a run event,
// a field on the result, a logger hook in the config), THIS FILE is the one place to extend — the tests call
// `captureWarnings()` / `k7bWarnings()` and nothing else.
//
// ONE WARNING = ONE CALL. A warning printed as several console calls (one line each) would be counted as
// several; the tests assume one call per warning, which is how every warning in the repo is written today.
// (No vitest import here: the child process of the restart test uses this file outside vitest.)

export interface Captured {
  /** Every message seen on any channel since `captureWarnings()`, in order. */
  readonly all: string[];
  /** The messages that are a K-7b warning about `runId` (see `isK7bWarning`). */
  about(runId: string): string[];
  /** Every K-7b warning, whatever run it names. */
  k7b(): string[];
  /** The messages seen on console.warn only (B1: the channel the warning must use). */
  readonly warned: string[];
  /** Forget what was seen so far (the spies stay on). */
  clear(): void;
  /** Put every channel back. */
  restore(): void;
}

const text = (args: unknown[]): string => args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(' ');

/**
 * A K-7b warning about `runId`: names the run, and says the input differs. Deliberately loose on wording:
 * "different input", "input differs", "input is different", "input that differs" all count.
 */
export function isK7bWarning(message: string, runId?: string): boolean {
  if (runId !== undefined && !message.includes(runId)) return false;
  return /\b(input|payload|arguments?|args|content)\b[\s\S]{0,40}\bdiffer|\bdiffer\w*\b[\s\S]{0,40}\b(input|payload|arguments?|args|content)\b/i.test(message);
}

export function captureWarnings(): Captured {
  const all: string[] = [];
  const warned: string[] = [];
  const restores: Array<() => void> = [];
  const con = console as unknown as Record<string, (...a: unknown[]) => void>;
  for (const name of ['warn', 'error', 'info', 'log', 'debug']) {
    const original = con[name]!;
    con[name] = (...args: unknown[]) => { const t = text(args); all.push(t); if (name === 'warn') warned.push(t); };
    restores.push(() => { con[name] = original; });
  }
  const originalEmit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const extra = rest.map((r) => (typeof r === 'string' ? r : typeof r === 'object' && r !== null ? JSON.stringify(r) : '')).join(' ');
    all.push(`${typeof warning === 'string' ? warning : `${warning.name}: ${warning.message}`} ${extra}`.trim());
  }) as typeof process.emitWarning;
  restores.push(() => { process.emitWarning = originalEmit; });
  for (const stream of [process.stderr, process.stdout]) {
    const originalWrite = stream.write.bind(stream);
    (stream as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]) => {
      // vitest's own reporter writes here too; only keep what looks like ours.
      const s = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : '';
      if (isK7bWarning(s)) all.push(s);
      return (originalWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
    };
    restores.push(() => { (stream as { write: unknown }).write = originalWrite; });
  }
  return {
    all,
    warned,
    about: (runId) => all.filter((m) => isK7bWarning(m, runId)),
    k7b: () => all.filter((m) => isK7bWarning(m)),
    clear: () => { all.length = 0; warned.length = 0; },
    restore: () => { for (const r of restores.splice(0).reverse()) r(); },
  };
}

