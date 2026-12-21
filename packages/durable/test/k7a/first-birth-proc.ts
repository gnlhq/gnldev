// One OS process = one process of the framework on a store: it opens the store, then gives birth to a run (the one
// birth function, `claimRunOwner`) and says what it cost and how it ended. A FRESH process is exactly what the upgrade
// gate's cache does not help: it decides "is this store current?" once per process, at the first birth.
//   STORE=sqlite|pg, URL=<file or postgres url>
//   MODE=once  : one birth, then exit.
//   MODE=loop  : reads lines on stdin: `birth <id>` births that id and answers; `quit` ends. The SAME process (and so the
//                same cache) answers every line — what a process that was refusing does when the step runs elsewhere.
// Cost = the number of statements the store was sent DURING the birth (every statement: the gate's reads included),
// counted at the driver: node:sqlite prepared statements / `pg.Client.prototype.query`.
// Answers: `RESULT {"id":..,"statements":n,"error":null|"<message>"}`.
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { PostgresStorage } from '../../src/postgres-storage.js';
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { claimRunOwner, toJournal, user } from '../../src/index.js';

const env = process.env;
const req = createRequire(import.meta.url);
// Opening the store (and asking it anything before a birth) may itself be where this version refuses: that is an answer,
// not a crash — the caller needs to see what was said, wherever in the process's start it was said.
let storage: any; let journal: any; let openError: string | null = null;
try {
  storage = env.STORE === 'sqlite' ? new SqliteStorage(env.URL!) : new PostgresStorage({ connectionString: env.URL! });
  journal = toJournal(storage.runs);
  await storage.init?.();
} catch (e: any) { openError = String(e?.message ?? e); }

let counting = false;
let statements = 0;
if (env.STORE === 'sqlite') {
  const { DatabaseSync } = req('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const stmt = Object.getPrototypeOf(db.prepare('select 1'));
  for (const m of ['run', 'get', 'all', 'iterate']) {
    const orig = stmt[m];
    stmt[m] = function (this: unknown, ...a: unknown[]) { if (counting) statements++; return orig.apply(this, a); };
  }
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (this: unknown, sql: string) { if (counting && !/^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(sql)) statements++; return exec.call(this, sql); };
} else {
  const pg = req(req.resolve('pg'));
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: unknown, ...args: unknown[]) {
    const first = args[0];
    const text = typeof first === 'string' ? first : (first as { text?: string })?.text ?? '';
    if (counting && !/^\s*(BEGIN|COMMIT|ROLLBACK)/i.test(text)) statements++;
    return original.apply(this, args);
  };
}

async function birth(id: string): Promise<void> {
  statements = 0; counting = true;
  // A failed open is not memoised: a birth asks the store to open again (the upgrade may have run since).
  if (openError && storage) try { await storage.init?.(); openError = null; } catch (e: any) { openError = String(e?.message ?? e); }
  let error: string | null = openError;
  if (!error) try { await claimRunOwner(journal as never, id, user('probe')); } catch (e: any) { error = String(e?.message ?? e); }
  counting = false;
  console.log('RESULT ' + JSON.stringify({ id, statements, error }));
}

if (env.MODE === 'loop') {
  const rl = createInterface({ input: process.stdin });
  for await (const line of rl) {
    const [cmd, id] = line.trim().split(/\s+/);
    if (cmd === 'birth' && id) await birth(id);
    else if (cmd === 'quit') break;
  }
} else {
  await birth(env.ID ?? `probe-${Date.now().toString(36)}`);
}
await storage?.close?.().catch(() => undefined);
