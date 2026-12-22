// Test helper: a run's recorded answers as the STORE holds them (`readAnswers`), for tests of a door that answers a question.
// The engine keeps a question and its answer only on the store; `<run>:approval:<id>` is the 0.18 shape (read only by `gnl upgrade`).
// `scopeOf` is the engine's own (the build of @gnldev/durable these sources import): the same module as the one the door uses.
import { withOrg } from '@gnldev/durable';
import { scopeOf } from '../../durable/dist/store-scope.js';

export interface RecordedAnswer { id: string; decision: boolean; grants: 'confirm' | 'approve' | null; actor: string | null; from: 'question' | 'denial' }

export async function answersOf(journal: object, runId: string): Promise<RecordedAnswer[]> {
  const s = await scopeOf(journal, 'test');
  return (await s.store.toolCalls.readAnswers({ ...s.at, runId })) as RecordedAnswer[];
}
/** Every recorded answer for the provider's `toolCallId`, in every run the journal lists (the id's GNL form `<id>.gnl-...` or a sub-agent's `<delegation>/<child>`: matched by the provider's id). */
export async function answersForCall(journal: { listRuns(): Promise<{ items: Array<{ runId: string }> } | Array<{ runId: string }>> }, providerId: string, idOf: (id: string) => string): Promise<RecordedAnswer[]> {
  const out: RecordedAnswer[] = [];
  const listed = await journal.listRuns();
  for (const r of Array.isArray(listed) ? listed : listed.items) {
    // An organization's run is listed as `org:<org>:<run>`: its answers are read through that organization's view.
    const m = /^org:([^:]+):(.+)$/.exec(r.runId);
    for (const a of await answersOf(m ? withOrg(journal as never, m[1]!) : journal, m ? m[2]! : r.runId)) if (idOf(a.id.slice(a.id.lastIndexOf('/') + 1)) === providerId) out.push(a);
  }
  return out;
}
