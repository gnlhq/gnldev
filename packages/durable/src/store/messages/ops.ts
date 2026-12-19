// The messages domain's operations (plan A5b, §2.2 `store/<domain>/ops.ts`): the dispatch to sql.ts or mongo.ts, THE
// ORGANIZATION FROM THE BOUND PORT, the id gate, the refusal of a person's port where it writes, and the values' shape.
import { StoreValueError } from '../errors.js';
import type { Store } from '../port.js';
import { landing } from '../landing.js';
import { digestBytes, gateId } from '../values.js';
import { STAFF } from '../../contract/identity.js';
import { ThreadMissingError } from '../memory/errors.js';
import type {
  AppendClaimAnswer, AppendHalf, AppendPlainAnswer, FreezeAnswer, FreezeValues, MessageInput, MessageRow, MessagesOps, TurnBatchRow, TurnHalf, WriteAheadAnswer,
} from './types.js';

export interface WriteAheadPlan { runId: string; attemptEpoch: number; threadId: string; user: TurnHalf; title?: string; taintHashes?: readonly string[]; freeze?: FreezeValues }

export interface MessagesImpl {
  writeAhead(orgId: string, p: WriteAheadPlan): Promise<WriteAheadAnswer>;
  freeze(orgId: string, p: { runId: string; attemptEpoch: number; freeze: FreezeValues }): Promise<FreezeAnswer>;
  claimAppend(orgId: string, p: { runId: string; attemptEpoch: number; half: AppendHalf }): Promise<AppendClaimAnswer>;
  finishAppend(orgId: string, p: { runId: string; half: AppendHalf }): Promise<'done' | 'not-claimed' | 'no-run'>;
  readAppend(orgId: string, runId: string, half: AppendHalf): Promise<'none' | 'pending' | 'done' | undefined>;
  readMessages(orgId: string, threadId: string, fromSeq: number): Promise<MessageRow[]>;
  readBatch(orgId: string, threadId: string, batchKey: string): Promise<TurnBatchRow | undefined>;
  /** One transaction: `no-thread` when the thread has no row (nothing written). */
  append(orgId: string, p: { threadId: string; messages: readonly MessageInput[]; batchKey?: string; explicit?: boolean }): Promise<AppendPlainAnswer | { outcome: 'no-thread' } | { outcome: 'not-live'; state: 'building' | 'deleting' }>;
  retractBatch(orgId: string, threadId: string, batchKey: string): Promise<number>;
}

const LONG = Number.MAX_SAFE_INTEGER;

function whole(field: string, v: number, min = 0): number {
  if (!Number.isSafeInteger(v) || v < min) throw new StoreValueError(field, `must be a whole number from ${min}, got ${v}`);
  return v;
}

function gateMessage(field: string, m: MessageInput): MessageInput {
  if (typeof m?.role !== 'string' || m.role === '') throw new StoreValueError(`${field}.role`, 'must be a text');
  if (m.content === undefined) throw new StoreValueError(`${field}.content`, 'is required (the message as the model SDK gives it)');
  if (m.text !== undefined && typeof m.text !== 'string') throw new StoreValueError(`${field}.text`, 'must be a text');
  if (m.embedding !== undefined && !(Array.isArray(m.embedding) && m.embedding.every((x) => typeof x === 'number' && Number.isFinite(x)))) throw new StoreValueError(`${field}.embedding`, 'must be a list of finite numbers');
  return m;
}

/** A turn's half gated: its batch key and each message. */
export function gateHalf(field: string, h: TurnHalf): TurnHalf {
  if (!h || !Array.isArray(h.messages)) throw new StoreValueError(`${field}.messages`, 'must be a list of messages');
  return { batchKey: gateId(`${field}.batchKey`, h.batchKey, LONG), messages: h.messages.map((m, n) => gateMessage(`${field}.messages[${n}]`, m)) };
}

function gateFreeze(f: FreezeValues): FreezeValues {
  if (!f || f.input === undefined) throw new StoreValueError('freeze.input', 'is required (the processed input)');
  if (f.origin !== undefined && f.origin !== 'host' && f.origin !== 'door') throw new StoreValueError('freeze.origin', 'must be host or door');
  if (f.workScopeKind !== undefined && f.workScopeKind !== 'resource' && f.workScopeKind !== 'org') throw new StoreValueError('freeze.workScopeKind', 'must be resource or org');
  for (const k of ['actor', 'starter', 'workKey', 'workScope'] as const) if (f[k] !== undefined && typeof f[k] !== 'string') throw new StoreValueError(`freeze.${k}`, 'must be a text');
  if (f.inputHash === undefined) return f;
  const form = f.inputHash.form;
  if (form !== 'json' && form !== 'args' && form !== 'request') throw new StoreValueError('freeze.inputHash.form', 'must be json, args or request');
  // A workflow's digest is 32 bytes (a sha256), as admission's (`digestBytes`); an agent's raw request fingerprint
  // (form `request`, today `:input.hash`, `run.ts` persistInput) is `argsHash`'s 16 hex, 8 bytes (`hash.ts` argsHash).
  // Handed on as bytes whatever its spelling.
  return { ...f, inputHash: { hash: digestBytes('freeze.inputHash.hash', f.inputHash.hash, form === 'request' ? 8 : 32), form } };
}

/** Taint content hashes: a list of texts. */
export function gateHashes(h: readonly string[]): string[] {
  if (!Array.isArray(h) || !h.every((x) => typeof x === 'string' && x !== '')) throw new StoreValueError('taintHashes', 'must be a list of texts');
  return [...h];
}

const gateHalfName = (h: AppendHalf): AppendHalf => {
  if (h !== 'user' && h !== 'produced') throw new StoreValueError('half', 'must be user or produced');
  return h;
};

export function messagesOps(store: () => Store, impl: MessagesImpl): MessagesOps {
  const at = (i: { via?: unknown; orgId?: string }, where: string, decides = false) => landing(store(), i, where, decides);
  return {
    async writeAhead(i) {
      const { orgId } = at(i, 'writeAhead', true);
      if (i.title !== undefined && typeof i.title !== 'string') throw new StoreValueError('title', 'must be a text');
      return impl.writeAhead(orgId, {
        runId: gateId('runId', i.runId), attemptEpoch: whole('attemptEpoch', i.attemptEpoch, 1), threadId: gateId('threadId', i.threadId), user: gateHalf('user', i.user),
        ...(i.title !== undefined ? { title: i.title } : {}), ...(i.taintHashes !== undefined ? { taintHashes: gateHashes(i.taintHashes) } : {}), ...(i.freeze ? { freeze: gateFreeze(i.freeze) } : {}),
      });
    },
    async freezeInput(i) {
      const { orgId } = at(i, 'freezeInput', true);
      return impl.freeze(orgId, { runId: gateId('runId', i.runId), attemptEpoch: whole('attemptEpoch', i.attemptEpoch, 1), freeze: gateFreeze(i.freeze) });
    },
    async claimAppend(i) {
      const { orgId } = at(i, 'claimAppend', true);
      return impl.claimAppend(orgId, { runId: gateId('runId', i.runId), attemptEpoch: whole('attemptEpoch', i.attemptEpoch, 1), half: gateHalfName(i.half) });
    },
    async finishAppend(i) {
      const { orgId } = at(i, 'finishAppend', true);
      return impl.finishAppend(orgId, { runId: gateId('runId', i.runId), half: gateHalfName(i.half) });
    },
    async readAppendState(i) {
      const l = at(i, 'readAppendState');
      return l.person ? undefined : impl.readAppend(l.orgId, gateId('runId', i.runId), gateHalfName(i.half));
    },
    async readMessages(i) {
      // A person's port reads a thread through its owner (A14's thread read); here the organization's rows.
      const l = at(i, 'readMessages');
      return l.person ? [] : impl.readMessages(l.orgId, gateId('threadId', i.threadId), whole('fromSeq', i.fromSeq ?? 1, 1));
    },
    async readTurnBatch(i) {
      const l = at(i, 'readTurnBatch');
      return l.person ? undefined : impl.readBatch(l.orgId, gateId('threadId', i.threadId), gateId('batchKey', i.batchKey, LONG));
    },
    async append(i) {
      const { orgId } = at(i, 'append', true);
      const threadId = gateId('threadId', i.threadId);
      if (!Array.isArray(i.messages)) throw new StoreValueError('messages', 'must be a list of messages');
      const messages = i.messages.map((m, n) => gateMessage(`messages[${n}]`, m));
      const batchKey = i.batchKey === undefined ? undefined : gateId('batchKey', i.batchKey, LONG);
      // Explicit positions: every message names one, or none does (0.18's rule); never with a batch key.
      const named = messages.filter((m) => m.seq !== undefined).length;
      if (named > 0 && named < messages.length) throw new StoreValueError('messages', 'mix messages that name their seq and messages that do not; name it on every message or on none');
      const explicit = named > 0;
      if (explicit && batchKey !== undefined) throw new StoreValueError('batchKey', 'cannot name a batch for messages that name their own seq');
      if (explicit) {
        const seen = new Set<number>();
        messages.forEach((m, n) => { whole(`messages[${n}].seq`, m.seq!, 1); if (seen.has(m.seq!)) throw new StoreValueError(`messages[${n}].seq`, `${m.seq} is given twice`); seen.add(m.seq!); });
      }
      if (messages.length === 0 && batchKey === undefined) return { outcome: 'already', seqFrom: 0, seqTo: -1 };
      const scope = { ...(i.via !== undefined ? { via: i.via } : {}), ...(i.orgId !== undefined ? { orgId: i.orgId } : {}) };
      // A thread with no row is created staff's (first wins: a row another writer made meanwhile is kept as it is),
      // then the append is made again; a thread purged in between is gone for this call.
      for (let tries = 0; ; tries++) {
        const a = await impl.append(orgId, { threadId, messages, ...(batchKey !== undefined ? { batchKey } : {}), ...(explicit ? { explicit } : {}) });
        if (a.outcome === 'stored' || a.outcome === 'already') return a;
        if (a.outcome === 'not-live') throw new ThreadMissingError(threadId, a.state);
        if (tries > 0) throw new ThreadMissingError(threadId, 'gone');
        try {
          await store().memory.createThread({ ...scope, threadId, caller: STAFF });
        } catch (e) {
          // Another writer's row (any owner) is there now: append to it. A row not `live` refuses as above.
          if (e instanceof ThreadMissingError) throw e;
          if (!(await store().memory.threadOwnership({ ...scope, threadId })).exists) throw e;
        }
      }
    },
    async retractBatch(i) {
      const { orgId } = at(i, 'retractBatch', true);
      return impl.retractBatch(orgId, gateId('threadId', i.threadId), gateId('batchKey', i.batchKey, LONG));
    },
  };
}
