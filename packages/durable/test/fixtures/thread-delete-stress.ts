// Child process for a-thread-deleted-under-an-append-keeps-no-row.test.ts: one Sqlite file, several
// processes. `append` appends batches to thread T; `delete` deletes T over and over and, after each
// deletion, counts the rows of T that no batch marker names (rows a retract can never take back).
//   argv: <append|delete> <db file> <ms>
import { SqliteStorage } from '../../src/sqlite-storage.js';
import { toJournal } from '../../src/storage.js';
import { scopeOf } from '../../src/store-scope.js';
import { engineOf } from '../../src/store/port.js';

const [role, file, ms] = process.argv.slice(2) as [string, string, string];
const s: any = new SqliteStorage(file);
const end = Date.now() + Number(ms);
const msg = (t: string) => ({ role: 'user', text: t, ts: Date.now(), message: { role: 'user', content: t } });
// The messages of T that no turn batch of the store names (a batch names the seqs seq_from..seq_to, both included).
const engine: any = engineOf((await scopeOf(toJournal(s.runs), 'thread-delete-stress')).store);
const unnamed = async (): Promise<number> => Number((await engine.query(`SELECT count(*) AS n FROM gnl_messages m WHERE m.thread_id = 'T' AND NOT EXISTS
  (SELECT 1 FROM gnl_message_batches b WHERE b.org_id = m.org_id AND b.thread_id = m.thread_id AND b.kind = 'turn' AND m.seq >= b.seq_from AND m.seq <= b.seq_to)`)).rows[0].n);
let n = 0;
let unnamedSeen = 0;
while (Date.now() < end) {
  if (role === 'append') {
    try { await s.memory.appendMessagesOnce('T', [msg(`q${n}`), msg(`a${n}`)], `mem-appended:${process.pid}-${n}`); } catch { /* busy: the next one */ }
  } else {
    try { await s.memory.deleteThread('T'); } catch { /* busy: the next one */ }
    if ((await unnamed()) > 0) unnamedSeen++;
  }
  n++;
  if (n % 20 === 0) await new Promise((r) => setImmediate(r));
}
if (role === 'delete') process.stdout.write(JSON.stringify({ deletions: n, unnamedSeen }));
