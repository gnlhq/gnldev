// The endings domain's MongoDB implementation (plan A5b; the same rules as sql.ts, the same lock record). There is no
// SKIP LOCKED: a takeover that meets a concurrent writer of the row meets a write conflict, and the transaction helper
// runs it again. Every filter ANDs each condition as its own clause.
import { mongoTime, readMongoTime, readMongoWhole, mongoLong, literal, type MongoEngine, type MongoTx } from '../mongo-engine.js';
import { displayMillis } from '../time.js';
import { FinalEventTakenError, appendRunEventInMongo } from '../sql-helpers.js';
import { NO_EXECUTOR, recordRunChangeInMongo } from '../admission/mongo.js';
import { endedAs, canceledRow } from '../admission/rules.js';
import { endingLevel1InMongo, leaveCallInMongo, stepRunIn, workflowEndedInMongo, writeOutcomeInMongo } from '../steps/mongo.js';
import { advanceThreadInMongo, appendHalfInMongo, lockLiveThreadInMongo } from '../messages/mongo.js';
import type { KeyRing } from '../keys.js';
import { endingTailInMongo, finalEndingInMongo } from './package-mongo.js';
import { endedCallInMongo, erasedClaimInMongo, erasedClaimsReadMongo } from './outcome-mongo.js';
import type { CompletePlan, EndingsImpl, TakeOverEndingPlan } from './ops.js';
import type { CompleteRunAnswer, OwedEnding, TakeOverEndingAnswer } from './types.js';

type Doc = Record<string, any>;
const lng = (n: number | bigint) => mongoLong('value', n);
const ses = (tx: MongoTx) => ({ session: tx.session });
class Rollback<T> { constructor(readonly answer: T) {} }
const ms = (v: unknown): number | null => { const t = readMongoTime(v); return t ? displayMillis(t) : null; };

export function mongoEndings(engine: MongoEngine, keys: KeyRing): EndingsImpl {
  const c = (s: string) => engine.coll(s);
  const tx = <T>(label: string, fn: (tx: MongoTx) => Promise<T>) => engine.transaction(fn, { label }).catch((e: unknown) => { if (e instanceof Rollback) return e.answer as T; throw e; });
  return {
    endedCall: (orgId, i) => tx(i.mode === 'answer' ? 'endings.answerEndedOutcome' : 'endings.recoverEndedCall', (q) => endedCallInMongo(q, keys, orgId, i)),
    erasedClaim: (orgId, i) => tx('endings.recoverErasedClaim', (q) => erasedClaimInMongo(q, orgId, i)),
    erasedClaims: (orgId) => erasedClaimsReadMongo(engine, orgId),
    complete: (orgId, p: CompletePlan) => tx('endings.completeRun', async (q): Promise<CompleteRunAnswer> => {
      await endingLevel1InMongo(q, orgId, p.runId, p.lockToken);
      const run = await stepRunIn(q, orgId, p.runId, 'exclusive');
      if (!run) throw new Rollback({ outcome: 'no-run' as const });
      if (run.epoch !== p.attemptEpoch) throw new Rollback({ outcome: 'stale' as const });
      if (run.canceled) throw new Rollback({ outcome: 'ended' as const });
      let messages: Extract<CompleteRunAnswer, { outcome: 'completed' }>['messages'];
      if (p.thread) {
        const th = p.thread;
        let n = await lockLiveThreadInMongo(q, orgId, th.threadId);
        if (n === undefined) throw new Rollback({ outcome: 'thread-not-live' as const });
        let user: { stored: boolean; seqFrom: number; seqTo: number } | undefined;
        if (th.user) { user = await appendHalfInMongo(q, orgId, th.threadId, p.runId, th.user, n); if (user.stored) n += th.user.messages.length; }
        const produced = await appendHalfInMongo(q, orgId, th.threadId, p.runId, th.produced, n);
        if (produced.stored) n += th.produced.messages.length;
        if (user?.stored || produced.stored) await advanceThreadInMongo(q, orgId, th.threadId, n, th.taintHashes !== undefined ? { taintHashes: th.taintHashes } : {});
        messages = { ...(user ? { user } : {}), produced };
      }
      // A COMPLETED RUN'S ANSWER IS NEVER WRITTEN AGAIN: a call that asks a completed run again, with other output processors, or the
      // second of two calls that reached its end, is answered `completed` and changes nothing of its row, its output, its counts.
      if (run.outcome === 'completed') {
        if (p.by && run.holdId === p.by.holdId) await leaveCallInMongo(q, orgId, p.runId, p.by.holdId);
        const ending = { voidedQuestions: 0, canceledCalls: [], releasedClaims: [], canceledWaits: 0, suspended: run.suspended, appliedOutcomes: [], reaskedOutcomes: [] };
        return { outcome: 'completed', owed: run.execStatus === 'ending', ending, ...(messages ? { messages } : {}) };
      }
      const wrote = await writeOutcomeInMongo(q, orgId, p.runId, { status: 'completed', ...(p.by ? { by: p.by } : {}), ...(p.attemptStart ? { attemptStart: p.attemptStart } : {}) }, { ended_at: '$$NOW' });
      if (!wrote) return { outcome: 'yielded' };
      // THE RUN'S OUTPUT (I:27): the run's own child row, after the run's row and before the package's claims.
      if (p.output) {
        q.locks.note('run_details', [orgId, p.runId], 'exclusive');
        await q.coll('run_details').updateOne({ org_id: orgId, run_id: p.runId, ...(p.output.processed ? {} : { output: { $type: 'string' } }) }, { $set: { output: p.output.text } }, ses(q));
      }
      const from = await workflowEndedInMongo(q, orgId, p.runId, run, 'completed');
      const ending = await finalEndingInMongo(q, keys, orgId, p.runId, p.sides);
      const tail = await endingTailInMongo(q, orgId, p.runId, 'completed', from);
      return { outcome: 'completed', owed: tail.owed, ending, ...(messages ? { messages } : {}) };
    }),

    async readCompletion(orgId, runId) {
      const x = (await c('runs').findOne({ org_id: orgId, run_id: runId })) as Doc | null;
      if (!x) return undefined;
      return {
        execStatus: x.exec_status ?? null, holderProcessId: x.holder_process_id ?? null, holderHoldId: x.holder_hold_id ?? null, attemptEpoch: readMongoWhole(x.attempt_epoch)!,
        outcome: x.outcome ?? null, canceled: canceledRow(x.canceled_at, x.outcome), owedAtMs: ms(x.completion_owed_at), deliveredAtMs: ms(x.completion_delivered_at), endedAt: readMongoTime(x.ended_at) ?? null,
        eventsFromSeq: readMongoWhole(x.events_from_seq) ?? null, parkedReason: x.parked_reason ?? null, awaitsCallId: x.awaits_call_id ?? null,
        awaitsPerson: x.awaits_person === true, awaitsWoken: x.awaits_woken === true, awaitsAsks: readMongoWhole(x.awaits_asks) ?? null, awaitsNextAtMs: ms(x.awaits_next_at),
        lastHolder: x.exec_last_holder ?? null, entityName: x.entity_name ?? null, startedBy: x.started_by ?? null,
      };
    },

    finish: (orgId, runId, holdId, delivered, final, endedAt) => tx('endings.finishEnding', async (q) => {
      if (!(await stepRunIn(q, orgId, runId, 'exclusive'))) return 'no-run' as const;
      // (3a) The mark is about ONE ENDING (sql.ts): it lands while the document still holds the one that was delivered.
      if (delivered) await q.coll('runs').updateOne({ org_id: orgId, run_id: runId, ...(endedAt ? { ended_at: mongoTime(endedAt) } : { outcome: { $ne: 'running' } }) }, [{ $set: { completion_delivered_at: '$$NOW' } }], ses(q));
      const u = await q.coll('runs').updateOne({ $and: [{ org_id: orgId }, { run_id: runId }, { exec_status: 'ending' }, { holder_hold_id: holdId }] }, { $set: NO_EXECUTOR }, ses(q));
      if (u.matchedCount !== 1) return 'not-holder' as const;
      // THE FINAL EVENT, in the clear's transaction: a follower that reads the record gone finds it (FinalEventInput).
      if (final && (await appendRunEventInMongo(q, orgId, runId, final.seq, final.payload)) !== 'inserted') throw new FinalEventTakenError(runId, final.seq);
      await recordRunChangeInMongo(q, orgId, runId);
      return 'cleared' as const;
    }),

    giveBack: (orgId, runId, holdId, delivered) => tx('endings.giveBackEnding', async (q) => {
      if (!(await stepRunIn(q, orgId, runId, 'exclusive'))) return 'no-run' as const;
      // A notice delivered here is marked with the give-back (3a), so the next close does not deliver it again.
      const u = await q.coll('runs').updateOne({ $and: [{ org_id: orgId }, { run_id: runId }, { exec_status: 'ending' }, { holder_hold_id: holdId }] },
        [{ $set: { holder_process_id: null, holder_hold_id: null, ...(delivered ? { completion_delivered_at: '$$NOW' } : {}) } }], ses(q));
      if (u.matchedCount !== 1) return 'not-holder' as const;
      await recordRunChangeInMongo(q, orgId, runId);
      return 'given-back' as const;
    }),

    park: (orgId, runId, holdId, reason) => tx('endings.parkEnding', async (q) => {
      if (!(await stepRunIn(q, orgId, runId, 'exclusive'))) return 'no-run' as const;
      // THE PARK OF AN ENDING refused for good (sql.ts): `ending` -> `parked` by the holder's own hold; `last_activity_at` not moved.
      const u = await q.coll('runs').updateOne({ $and: [{ org_id: orgId }, { run_id: runId }, { exec_status: 'ending' }, { holder_hold_id: holdId }] }, [{ $set: {
        exec_last_holder: '$holder_process_id', holder_process_id: null, holder_hold_id: null, completion_owed_at: null, exec_status: literal('parked'), parked_reason: literal(reason), exec_at: '$$NOW',
      } }], ses(q));
      if (u.matchedCount !== 1) return 'not-holder' as const;
      await recordRunChangeInMongo(q, orgId, runId);
      return 'parked' as const;
    }),

    async pickOwed(orgs, limit) {
      const rows = (await c('runs').find({ $and: [{ org_id: { $in: [...orgs] } }, { completion_owed_at: { $ne: null } }, { exec_status: 'ending' }] })
        .sort({ completion_owed_at: 1, org_id: 1, run_id: 1 }).limit(limit).toArray()) as Doc[];
      return rows.map((x): OwedEnding => ({ orgId: x.org_id, runId: x.run_id, attemptEpoch: readMongoWhole(x.attempt_epoch)!, holderProcessId: x.holder_process_id ?? null, owedAtMs: ms(x.completion_owed_at)! }));
    },

    takeOver: (orgId, p: TakeOverEndingPlan) => tx('endings.takeOverEnding', async (q): Promise<TakeOverEndingAnswer> => {
      q.locks.note('runs', [orgId, p.runId], 'exclusive');
      const x = (await q.coll('runs').findOne({ org_id: orgId, run_id: p.runId }, { ...ses(q), projection: { outcome: 1, ended_at: 1 } })) as Doc | null;
      if (!x) return { outcome: 'lost' };
      const ended = endedAs(x.outcome ?? null);
      const seen = { $and: [{ org_id: orgId }, { run_id: p.runId }, { attempt_epoch: lng(p.seenEpoch) }, { exec_status: 'ending' }, ...(p.dead === null ? [{ holder_hold_id: null }, { holder_process_id: null }] : [{ holder_process_id: p.dead }])] };
      if (!ended) {
        // IT RUNS AGAIN (sql.ts): no ending is owed; `running` under its gone holder, or cleared where it was given back.
        const back = await q.coll('runs').updateOne(seen, { $set: p.dead !== null ? { exec_status: 'running', completion_owed_at: null } : NO_EXECUTOR }, ses(q));
        if (back.matchedCount !== 1) return { outcome: 'lost' };
        await recordRunChangeInMongo(q, orgId, p.runId);
        return { outcome: p.dead !== null ? 'reopened' : 'cleared' };
      }
      const u = await q.coll('runs').updateOne(seen, [{ $set: {
        holder_process_id: literal(p.holder.processId), holder_hold_id: literal(p.holder.holdId), attempt_epoch: { $add: ['$attempt_epoch', lng(1)] }, exec_at: '$$NOW',
      } }], ses(q));
      if (u.matchedCount !== 1) return { outcome: 'lost' };
      await recordRunChangeInMongo(q, orgId, p.runId);
      return { outcome: 'taken', attemptEpoch: p.seenEpoch + 1, ended, endedAt: readMongoTime(x.ended_at) ?? null };
    }),
  };
}
