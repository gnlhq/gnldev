// CONNECTION BUDGET (Postgres, MySQL/MariaDB). Measured failure, not a hypothetical: two 8-worker app groups against
// one Postgres asked for 16 x 10 = 160 connections against `max_connections = 100`, and 513 of 600 requests came back
// as 500s carrying nothing but the server's own `sorry, too many clients already`. Nothing in gnl chose that 10 — it
// is the driver's default pool size — and nothing anywhere told the operator the arithmetic that had just broken.
//
// gnl cannot see how many processes a deployment runs, so it cannot check the product. What it CAN do is state its
// own share once, when the store opens, and name the arithmetic when the server refuses a connection.

/** The pool's size and the server's `max_connections`, read when the store opens. */
export interface ConnectionBudget { readonly poolMax: number; readonly serverMax: number }

/** Postgres keeps about 20 slots for autovacuum and superuser sessions; MySQL about 10. */
const HEADROOM = { postgres: 20, mysql: 10 } as const;

export function connectionAdvice(server: 'postgres' | 'mysql', b: ConnectionBudget): string {
  const room = b.serverMax - HEADROOM[server];
  const safe = Math.max(1, Math.floor(room / Math.max(1, b.poolMax)));
  return server === 'postgres'
    ? `@gnldev/durable: this process reserves up to ${b.poolMax} Postgres connections and the server allows `
      + `${b.serverMax}. Keep (processes x pool size) under ${room} -- roughly ${safe} process(es) at this `
      + 'pool size, leaving headroom for autovacuum and superuser sessions. Set a smaller pool via '
      + 'new PostgresStorage({ pool }) if you run more.'
    : `@gnldev/durable: this process reserves up to ${b.poolMax} MySQL connections and the server allows ${b.serverMax}. `
      + `Keep (processes x pool size) under ${room} -- roughly ${safe} process(es) at this pool size. `
      + 'Pass a smaller pool via new MysqlStorage({ pool }) if you run more.';
}

/** Warned once at open, only when the margin is thin, so a single-process deployment stays silent. */
export function warnThinBudget(server: 'postgres' | 'mysql', b: ConnectionBudget, warn: (m: string) => void = console.warn): void {
  if (Number.isFinite(b.serverMax) && b.poolMax * 4 > b.serverMax - HEADROOM[server]) warn(connectionAdvice(server, b));
}

/** The server's "no connection slot left": Postgres 53300, MySQL/MariaDB 1040. Its own message names no remedy. */
function isTooMany(server: 'postgres' | 'mysql', e: unknown): boolean {
  const err = e as { code?: unknown; errno?: unknown; message?: unknown } | null;
  if (server === 'postgres') return err?.code === '53300' || /too many clients/i.test(String(err?.message ?? ''));
  return err?.errno === 1040 || err?.code === 'ER_CON_COUNT_ERROR';
}

/**
 * A connection refusal, with the arithmetic that caused it; the driver's error is kept as `cause`, and its code on the
 * new error. Every other error is returned as it was.
 */
export function explainRefusal(server: 'postgres' | 'mysql', budget: ConnectionBudget | undefined, e: unknown): unknown {
  if (!budget || !isTooMany(server, e)) return e;
  const err = new Error(`${String((e as Error)?.message ?? e)} -- ${connectionAdvice(server, budget)}`, { cause: e });
  const src = e as { code?: unknown; errno?: unknown };
  if (src.code !== undefined) (err as { code?: unknown }).code = src.code;
  if (src.errno !== undefined) (err as { errno?: unknown }).errno = src.errno;
  return err;
}
