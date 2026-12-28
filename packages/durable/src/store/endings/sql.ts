// The endings domain's ONE shared SQL implementation (Postgres, MySQL/MariaDB, SQLite): plan A5b's "complete" and THE
// EXECUTOR'S RECORD after an ending.
//
// THE LOCK ORDER OF "complete" (R13; §8 "complete", THE ENDING PACKAGE; §3b P2): the caller's lock row (deleted,
// level 1's first row), the run's row FOR UPDATE (HOLDER STATE: refused whole when stale), `threads` FOR UPDATE and the
// turn's `message_batches` and `messages`, the thread's update; then the outcome write (R5) and THE ENDING PACKAGE at
// its final level (`questions`, `tool_calls`, `call_claims`, `request_totals`, `request_slots`, `run_waits`), and its
// tail: the executor's record, the `counted_*` marks, `org_usage`, `daily_stats` in ascending `(agent, day, shard)`,
// `org_run_counts`, and the feed's `run_changes` LAST. The `threads` lock is held to the commit (MB17, CM3).
//
// THE EXECUTOR'S RECORD AFTER AN ENDING (§8 "deliver a run's completion notice"): the holder clears it by its own hold
// (THE CLEAR (g)), or gives the ending back; the pass takes over only a row whose holder is not alive (the caller's
// liveness judged it), SKIP LOCKED on Postgres and MySQL. Writes AFTER the ending never move `last_activity_at`
// (PL63a); the delivered mark alone writes no feed row (PL55c), THE CLEAR and the takeover do (they change the holder
// and `exec_status`).
import type { SqlEngine, SqlTx } from '../sql-dialect/dialect.js';
import { later } from '../sql-dialect/dialect.js';
import { displayMillis } from '../time.js';
import { FinalEventTakenError, appendRunEventIn } from '../sql-helpers.js';
import { noExecutor, recordRunChangeIn } from '../admission/sql.js';
import { endedAs, canceledRow } from '../admission/rules.js';
import { endingLevel1In, leaveCallIn, stepRunIn, workflowEndedIn, writeOutcomeIn } from '../steps/sql.js';
import { advanceThreadIn, appendHalfIn, lockLiveThreadIn } from '../messages/sql.js';
import type { KeyRing } from '../keys.js';
import { endingTailIn, finalEndingIn } from './package-sql.js';
import { endedCallIn, erasedClaimIn, erasedClaimsRead } from './outcome-sql.js';
import type { CompletePlan, EndingsImpl, TakeOverEndingPlan } from './ops.js';
import type { CompleteRunAnswer, CompletionRow, OwedEnding, TakeOverEndingAnswer } from './types.js';

class Rollback<T> { constructor(readonly answer: T) {} }

export function sqlEndings(engine: SqlEngine, keys: KeyRing): EndingsImpl {
  const d = engine.dialect;
  const t = (s: string) => d.table(s);
  const tx = <T>(label: string, fn: (tx: SqlTx) => Promise<T>) => engine.transaction(fn, { label }).catch((e: unknown) => { if (e instanceof Rollback) return e.answer as T; throw e; });
  const ms = (v: unknown) => { const x = d.readTime(v); return x ? displayMillis(x) : null; };
  return {
    endedCall: (orgId, i) => tx(i.mode === 'answer' ? 'endings.answerEndedOutcome' : 'endings.recoverEndedCall', (q) => endedCallIn(q, keys, orgId, i)),
    erasedClaim: (orgId, i) => tx('endings.recoverErasedClaim', (q) => erasedClaimIn(q, orgId, i)),
    erasedClaims: (orgId) => erasedClaimsRead(engine, orgId),
    complete: (orgId, p: CompletePlan) => tx('endings.completeRun', async (q): Promise<CompleteRunAnswer> => {
      await endingLevel1In(q, orgId, p.runId, p.lockToken);
      const run = await stepRunIn(q, orgId, p.runId, 'exclusive');
      if (!run) throw new Rollback({ outcome: 'no-run' as const });
      // HOLDER STATE, refused whole when stale (measurement 4 gap 4): a fenced attempt writes no message (F13).
      if (run.epoch !== p.attemptEpoch) throw new Rollback({ outcome: 'stale' as const });
      // A canceled run has its FINAL ENDING (BL3): no completion over it.
      if (run.canceled) throw new Rollback({ outcome: 'ended' as const });
      let messages: Extract<CompleteRunAnswer, { outcome: 'completed' }>['messages'];
      if (p.thread) {
        const th = p.thread;
        let n = await lockLiveThreadIn(q, orgId, th.threadId);
        // A thread in `deleting` (or not `live`) rolls the WHOLE completion back; the attempt stops as fenced (C3).
        if (n === undefined) throw new Rollback({ outcome: 'thread-not-live' as const });
        const start = n;
        let user: { stored: boolean; seqFrom: number; seqTo: number } | undefined;
        if (th.user) { user = await appendHalfIn(q, orgId, th.threadId, p.runId, th.user, n); if (user.stored) n += th.user.messages.length; }
        const produced = await appendHalfIn(q, orgId, th.threadId, p.runId, th.produced, n);
        if (produced.stored) n += th.produced.messages.length;
        if (n !== start || user?.stored || produced.stored) await advanceThreadIn(q, orgId, th.threadId, n, th.taintHashes !== undefined ? { taintHashes: th.taintHashes } : {});
        messages = { ...(user ? { user } : {}), produced };
      }
      // A COMPLETED RUN'S ANSWER IS NEVER WRITTEN AGAIN: a call that asks a completed run again, with other output processors, or the
      // second of two calls that reached its end, is answered `completed` and changes nothing of its row, its output, its counts.
      if (run.outcome === 'completed') {
        // (A call that finds its run ended by another's answer is over all the same: it is taken off the row it is on.)
        if (p.by && run.holdId === p.by.holdId) await leaveCallIn(q, orgId, p.runId, p.by.holdId);
        const ending = { voidedQuestions: 0, canceledCalls: [], releasedClaims: [], canceledWaits: 0, suspended: run.suspended, appliedOutcomes: [], reaskedOutcomes: [] };
        return { outcome: 'completed', owed: run.execStatus === 'ending', ending, ...(messages ? { messages } : {}) };
      }
      const wrote = await writeOutcomeIn(q, orgId, p.runId, { status: 'completed', ...(p.by ? { by: p.by } : {}), ...(p.attemptStart ? { attemptStart: p.attemptStart } : {}) }, () => `, ended_at = ${d.storeNow}`);
      if (!wrote) return { outcome: 'yielded' };
      // THE RUN'S OUTPUT (I:27): the run's own child row, after the run's row and before the package's claims.
      if (p.output) {
        await later(q, q.query(`UPDATE ${t('run_details')} SET output = $1 WHERE org_id = $2 AND run_id = $3${p.output.processed ? '' : ' AND output IS NOT NULL'}`, [p.output.text, orgId, p.runId]), { rows: p.output.processed ? 1 : 'any' });
      }
      const from = await workflowEndedIn(q, orgId, p.runId, run, 'completed');
      const ending = await finalEndingIn(q, keys, orgId, p.runId, p.sides);
      const tail = await endingTailIn(q, orgId, p.runId, 'completed', from);
      return { outcome: 'completed', owed: tail.owed, ending, ...(messages ? { messages } : {}) };
    }),

    async readCompletion(orgId, runId) {
      const r = await engine.query(
        `SELECT exec_status, holder_process_id, holder_hold_id, attempt_epoch, outcome, canceled_at, ${d.exactTimeRead('completion_owed_at')} AS owed, ${d.exactTimeRead('completion_delivered_at')} AS delivered, ${d.exactTimeRead('ended_at')} AS ended_at, `
        + `events_from_seq, parked_reason, awaits_call_id, awaits_person, awaits_woken, awaits_asks, ${d.exactTimeRead('awaits_next_at')} AS awaits_next_at, exec_last_holder, entity_name, started_by `
        + `FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`,
        [orgId, runId],
      );
      const x = r.rows[0];
      if (!x) return undefined;
      return {
        execStatus: d.readText(x.exec_status) as CompletionRow['execStatus'], holderProcessId: d.readText(x.holder_process_id), holderHoldId: d.readText(x.holder_hold_id),
        attemptEpoch: d.readInt(x.attempt_epoch)!, outcome: d.readText(x.outcome), canceled: canceledRow(x.canceled_at, d.readText(x.outcome)), owedAtMs: ms(x.owed), deliveredAtMs: ms(x.delivered), endedAt: d.readTime(x.ended_at) ?? null,
        eventsFromSeq: d.readInt(x.events_from_seq), parkedReason: d.readText(x.parked_reason), awaitsCallId: d.readText(x.awaits_call_id),
        awaitsPerson: d.readBool(x.awaits_person) === true, awaitsWoken: d.readBool(x.awaits_woken) === true, awaitsAsks: d.readInt(x.awaits_asks), awaitsNextAtMs: ms(x.awaits_next_at),
        lastHolder: d.readText(x.exec_last_holder), entityName: d.readText(x.entity_name), startedBy: d.readText(x.started_by),
      };
    },

    finish: (orgId, runId, holdId, delivered, final, endedAt) => tx('endings.finishEnding', async (q) => {
      if (!(await stepRunIn(q, orgId, runId, 'exclusive'))) return 'no-run' as const;
      // (3a) Only when delivered here, a FACT about ONE ENDING, whoever holds its record now (a pass may have taken it over):
      // the mark lands while the row still holds the ending that was delivered. A run started again since has another
      // ending to tell, and this mark would leave it untold.
      if (delivered) {
        const same = endedAt ? `ended_at = ${d.exactTimeBind('$3')}` : `(outcome IS NULL OR outcome <> 'running')`;
        await q.query(`UPDATE ${t('runs')} SET completion_delivered_at = ${d.storeNow} WHERE org_id = $1 AND run_id = $2 AND ${same}`, [orgId, runId, ...(endedAt ? [d.bindTime(endedAt)] : [])]);
      }
      // (3b) THE CLEAR (g), by the holder's own hold: the record's columns back to "no executor record".
      const u = await q.query(
        `UPDATE ${t('runs')} SET ${noExecutor(d, '$4')} WHERE org_id = $1 AND run_id = $2 AND exec_status = 'ending' AND holder_hold_id = $3`,
        [orgId, runId, holdId, d.bindBool(false)],
      );
      if (u.rowCount !== 1) return 'not-holder' as const;
      // THE FINAL EVENT, in the clear's transaction: a follower that reads the record gone finds it (FinalEventInput).
      if (final && (await appendRunEventIn(q, orgId, runId, final.seq, final.payload)) !== 'inserted') throw new FinalEventTakenError(runId, final.seq);
      await recordRunChangeIn(q, orgId, runId);
      return 'cleared' as const;
    }),

    giveBack: (orgId, runId, holdId, delivered) => tx('endings.giveBackEnding', async (q) => {
      if (!(await stepRunIn(q, orgId, runId, 'exclusive'))) return 'no-run' as const;
      // (4) THE GIVE-BACK: holder columns NULL; `ending` and `completion_owed_at` kept, so the pass takes it at once. A
      // notice delivered here is marked with it (3a), so the next close does not deliver it again.
      const mark = delivered ? `, completion_delivered_at = ${d.storeNow}` : '';
      const u = await q.query(`UPDATE ${t('runs')} SET holder_process_id = NULL, holder_hold_id = NULL${mark} WHERE org_id = $1 AND run_id = $2 AND exec_status = 'ending' AND holder_hold_id = $3`, [orgId, runId, holdId]);
      if (u.rowCount !== 1) return 'not-holder' as const;
      await recordRunChangeIn(q, orgId, runId);
      return 'given-back' as const;
    }),

    park: (orgId, runId, holdId, reason) => tx('endings.parkEnding', async (q) => {
      if (!(await stepRunIn(q, orgId, runId, 'exclusive'))) return 'no-run' as const;
      // THE PARK OF AN ENDING refused for good: `ending` -> `parked` by the holder's own hold, nothing owed any more. A
      // write after the ending: `last_activity_at` is not moved (PL63a).
      const u = await q.query(
        `UPDATE ${t('runs')} SET exec_last_holder = holder_process_id, holder_process_id = NULL, holder_hold_id = NULL, completion_owed_at = NULL, exec_status = 'parked', parked_reason = $4, exec_at = ${d.storeNow} `
        + `WHERE org_id = $1 AND run_id = $2 AND exec_status = 'ending' AND holder_hold_id = $3`,
        [orgId, runId, holdId, reason],
      );
      if (u.rowCount !== 1) return 'not-holder' as const;
      await recordRunChangeIn(q, orgId, runId);
      return 'parked' as const;
    }),

    async pickOwed(orgs, limit) {
      const inList = orgs.map((_, n) => `$${n + 1}`).join(', ');
      const r = await engine.query(
        `SELECT org_id, run_id, attempt_epoch, holder_process_id, ${d.exactTimeRead('completion_owed_at')} AS owed FROM ${t('runs')} `
        + `WHERE org_id IN (${inList}) AND completion_owed_at IS NOT NULL AND exec_status = 'ending' ORDER BY completion_owed_at, org_id, run_id LIMIT ${Number(limit)}`,
        [...orgs],
      );
      return r.rows.map((x): OwedEnding => ({ orgId: d.readText(x.org_id)!, runId: d.readText(x.run_id)!, attemptEpoch: d.readInt(x.attempt_epoch)!, holderProcessId: d.readText(x.holder_process_id), owedAtMs: ms(x.owed)! }));
    },

    takeOver: (orgId, p: TakeOverEndingPlan) => tx('endings.takeOverEnding', async (q): Promise<TakeOverEndingAnswer> => {
      q.locks.note('runs', [orgId, p.runId], 'exclusive');
      const skip = d.name === 'sqlite' ? '' : `${d.lockSuffix('exclusive')} SKIP LOCKED`;
      const got = await q.query(`SELECT outcome, ${d.exactTimeRead('ended_at')} AS ended_at FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2${skip}`, [orgId, p.runId]);
      if (!got.rows[0]) {
        const there = await q.query(`SELECT 1 AS x FROM ${t('runs')} WHERE org_id = $1 AND run_id = $2`, [orgId, p.runId]);
        return { outcome: there.rows[0] ? 'skipped' : 'lost' };
      }
      const ended = endedAs(d.readText(got.rows[0].outcome));
      const gone = (place: string) => (p.dead === null ? 'holder_hold_id IS NULL AND holder_process_id IS NULL' : `holder_process_id = ${place}`);
      const dead = p.dead === null ? [] : [p.dead];
      if (!ended) {
        // IT RUNS AGAIN: no ending is owed (TakeOverEndingInput). `running` under its gone holder, or THE CLEAR's columns.
        const back = p.dead !== null
          ? await q.query(`UPDATE ${t('runs')} SET exec_status = 'running', completion_owed_at = NULL WHERE org_id = $1 AND run_id = $2 AND attempt_epoch = $3 AND exec_status = 'ending' AND ${gone('$4')}`, [orgId, p.runId, d.bindInt(p.seenEpoch), p.dead])
          : await q.query(`UPDATE ${t('runs')} SET ${noExecutor(d, '$4')} WHERE org_id = $1 AND run_id = $2 AND attempt_epoch = $3 AND exec_status = 'ending' AND ${gone('')}`, [orgId, p.runId, d.bindInt(p.seenEpoch), d.bindBool(false)]);
        if (back.rowCount !== 1) return { outcome: 'lost' };
        await recordRunChangeIn(q, orgId, p.runId);
        return { outcome: p.dead !== null ? 'reopened' : 'cleared' };
      }
      // ONE conditional update: the taker as holder, a new attempt, `exec_status` stays `ending`; no `last_activity_at` (PL63a).
      const u = await q.query(
        `UPDATE ${t('runs')} SET holder_process_id = $3, holder_hold_id = $4, attempt_epoch = attempt_epoch + 1, exec_at = ${d.storeNow} WHERE org_id = $1 AND run_id = $2 AND attempt_epoch = $5 AND exec_status = 'ending' AND ${gone('$6')}`,
        [orgId, p.runId, p.holder.processId, p.holder.holdId, d.bindInt(p.seenEpoch), ...dead],
      );
      if (u.rowCount !== 1) return { outcome: 'lost' };
      await recordRunChangeIn(q, orgId, p.runId);
      return { outcome: 'taken', attemptEpoch: p.seenEpoch + 1, ended, endedAt: d.readTime(got.rows[0].ended_at) ?? null };
    }),
  };
}
