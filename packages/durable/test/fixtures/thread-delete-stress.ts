// Child process for a-thread-deleted-under-an-append-keeps-no-row.test.ts: one Sqlite file, several
// processes. `append` appends batches to thread T; `delete` deletes T over and over and, after each
// deletion, counts the rows of T that no batch marker names (rows a retract can never take back).
//   argv: <append|delete> <db file> <deletions wanted>
// Order, not time: the child prints `ready` once its store is open and its first query has run, then waits for a `go` line on
// stdin. `append` appends until stdin closes. `delete` stops after the wanted number of deletions that were made with an append
// already in the thread and did not fail (a busy one is not counted); it gives up after 30 s and then reports what it made.
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { toJournal } from '../../src/storage.js';
import { scopeOf } from '../../src/store-scope.js';
import { engineOf } from '../../src/store/port.js';

const [role, file, wanted] = process.argv.slice(2) as [string, string, string];
const s: any = new SqliteStorage(file);
const msg = (t: string) => ({ role: 'user', text: t, ts: Date.now(), message: { role: 'user', content: t } });
// The messages of T that no turn batch of the store names (a batch names the seqs seq_from..seq_to, both included).
const engine: any = engineOf((await scopeOf(toJournal(s.runs), 'thread-delete-stress')).store);
const unnamed = async (): Promise<number> => Number((await engine.query(`SELECT count(*) AS n FROM gnl_messages m WHERE m.thread_id = 'T' AND NOT EXISTS
  (SELECT 1 FROM gnl_message_batches b WHERE b.org_id = m.org_id AND b.thread_id = m.thread_id AND b.kind = 'turn' AND m.seq >= b.seq_from AND m.seq <= b.seq_to)`)).rows[0].n);
const found = async (): Promise<boolean> => (await s.memory.getMessages('T', { limit: 1 })).items.length > 0;
await found().catch(() => false); await unnamed().catch(() => 0); // warm: the schema is made on first use
let stdinOpen = true;
let go: () => void = () => undefined;
const started = new Promise<void>((r) => { go = r; });
let buf = '';
process.stdin.on('data', (d) => { buf += String(d); if (buf.includes('go\n')) go(); });
process.stdin.on('end', () => { stdinOpen = false; go(); });
process.stdout.write('ready\n');
await started;
let n = 0;
let unnamedSeen = 0;
const giveUp = Date.now() + 30_000;
while (role === 'append' ? stdinOpen : n < Number(wanted) && Date.now() < giveUp) {
  if (role === 'append') {
    try { await s.memory.appendMessagesOnce('T', [msg(`q${n}`), msg(`a${n}`)], `mem-appended:${process.pid}-${n}`); } catch { /* busy: the next one */ }
    n++;
  } else if (await found().catch(() => false)) {
    let done = true;
    try { await s.memory.deleteThread('T'); } catch { done = false; /* busy: not a deletion */ }
    if (done) { n++; if ((await unnamed()) > 0) unnamedSeen++; }
  }
  await new Promise((r) => setImmediate(r));
}
if (role === 'delete') process.stdout.write(JSON.stringify({ deletions: n, unnamedSeen }) + '\n');
process.exit(0);
