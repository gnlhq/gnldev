// A person's recorded answer and a call's record, read where they are kept: a call-mode call's in the store (its
// question's answer and a kept "no", `readAnswers`; its row, `readCallOf`), as the resume reads them (a kept "no" stands
// over the question's earlier answer).
import { scopeOf } from '../../src/store-scope.js';
import { readRecordAt } from '../../src/call-row.js';
import { runKeys } from '../../src/journal.js';

/** The decision a resume reads for `id` in `runId`; undefined: none recorded. */
export async function recordedDecision(journal: unknown, runId: string, id: string): Promise<boolean | undefined> {
  const st = await scopeOf(journal, 'test');
  const rows = (await st.store.toolCalls.readAnswers({ ...st.at, runId })).filter((a) => a.id === id);
  return rows.some((a) => a.from === 'denial') ? false : rows.find((a) => a.from === 'question')?.decision;
}

/** The call's record (today's shape) where it is kept: a call-mode call's row, a windowed call's journal mirror. */
export async function callRecord(journal: unknown, runId: string, toolCallId: string): Promise<{ status?: string } | undefined> {
  return (await readRecordAt(journal, runKeys.tool(runId, toolCallId))).rec as { status?: string } | undefined;
}
