// Minimal zero-dependency arg parsing — the same flag()/positional() convention cli.ts always used,
// factored out so every command module can share it (kept intentionally tiny: no new runtime dep).

/** `--name value` anywhere in argv. */
export function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** `--name` present anywhere in argv (boolean switch). */
export function flagBool(argv: string[], name: string): boolean {
  return argv.includes(`--${name}`);
}

/** The i-th positional (non-flag) argument. Only argv[i] is checked — flags are expected AFTER positionals. */
export function positional(argv: string[], i: number): string | undefined {
  const v = argv[i];
  return v && !v.startsWith('--') ? v : undefined;
}

/**
 * Every positional, with the VALUES of `--name value` flags excluded.
 *
 * `positional()` above only works when flags come last, which is the convention but not something a
 * user knows. The obvious alternative — `argv.filter((a) => !a.startsWith('-'))` — silently counts a
 * flag's value as a positional, so `gnl pricing set --input 5 --output 10 my-model` read its model
 * name as "5" and wrote a price for a model called 5. No error: the command reported success, the
 * table gained a junk row, and the model the user meant to price stayed unpriced — which for a
 * pricing table means maxCostUsd goes on not capping the model they just tried to fix.
 *
 * `valueFlags` names the flags that consume the following token. Boolean switches must NOT be listed,
 * or the token after them is eaten.
 */
export function positionals(argv: string[], valueFlags: readonly string[] = []): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('-')) { out.push(a); continue; }
    // `--name=value` carries its value inline, so the next token is a positional.
    if (!a.includes('=') && valueFlags.includes(a.replace(/^--?/, ''))) i++;
  }
  return out;
}

/** Edit distance, for naming the flag a person most likely meant. */
function editDistance(a: string, b: string): number {
  const dp: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 0; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i]![j] = a[i - 1] === b[j - 1] ? dp[i - 1]![j - 1]! : 1 + Math.min(dp[i - 1]![j]!, dp[i]![j - 1]!, dp[i - 1]![j - 1]!);
    }
  }
  return dp[a.length]![b.length]!;
}

/**
 * Reads a command's `--` flags strictly. `--name=value` is the same as `--name value` for a flag that takes a value;
 * a flag the command does not know — a misspelling, another command's flag, a form that is not a flag at all — is
 * REFUSED with a sentence naming the nearest known one, never silently ignored (a command that ignores what it was told
 * answers something the person did not ask). Returns argv with every `--name=value` split in two, up to a bare `--` (what follows is not read).
 */
export function strictFlags(command: string, argv: string[], known: { value: readonly string[]; bool: readonly string[] }): string[] {
  const all = [...known.value, ...known.bool];
  const out: string[] = [];
  for (const a of argv) {
    if (a === '--') break; // nothing after a bare `--` is a flag (AS5): it is not read at all
    if (!a.startsWith('--')) { out.push(a); continue; }
    const eq = a.indexOf('=');
    const name = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    if (known.value.includes(name)) { if (eq >= 0) out.push(`--${name}`, a.slice(eq + 1)); else out.push(a); continue; }
    if (known.bool.includes(name)) {
      if (eq >= 0) throw new Error(`gnl ${command}: --${name} takes no value. Write --${name} alone.`);
      out.push(a); continue;
    }
    const score = (k: string) => (k.includes(name) || name.includes(k) ? 1 : editDistance(name, k));
    const nearest = all.reduce((best, k) => (score(k) < score(best) ? k : best), all[0]!);
    throw new Error(`gnl ${command}: unknown option --${name}. The nearest is --${nearest}. Nothing was read or written.`);
  }
  return out;
}
