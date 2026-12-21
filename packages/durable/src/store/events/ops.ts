// The events domain's operations (plan A12, §2.2 `store/<domain>/ops.ts`): the factory the judge wires into `openStore`
// (`eventsOps(() => self!, engine.family === 'sql' ? sqlEvents(engine, keys) : mongoEvents(engine, keys))`), the id and
// value gates (LENGTH, F12: `topic`, `consumer`, `event_id`, `org_id`, `owner_key` under the one id limit), the scope of
// the port, THE ID REBUILD RULE (§9g.2: the id a developer sees is today's owned name, rebuilt from the key), and the
// dispatch to the paths (paths.ts) or the one-statement writes of the engine family.
import { randomBytes, randomUUID } from 'node:crypto';
import { StoreValueError, StoreViewRefusedError } from '../errors.js';
import { assertSystemName, ownedName, ownerOfName } from '../../contract/owned-name.js';
import { landing } from '../landing.js';
import { portOfGiven } from '../link.js';
import type { Store } from '../port.js';
import { describeRestriction, readScope, refuseDecision, writeOrg } from '../restriction.js';
import type { ExactTime } from '../time.js';
import { gateId, payloadText } from '../values.js';
import { emitPath, erasePath, numberingStep, pagePath, releasePath, removePath, sweepPath, type EventKey, type EventsEngine } from './paths.js';
import type { DeliveredEvent, DeliveryHolder, DueDelivery, EventsOps, FailResult } from './types.js';

/** What sql.ts and mongo.ts implement: the paths' engine, and the one-statement writes of a delivery row. */
export interface EventsImpl {
  readonly engine: EventsEngine;
  /** POLL step 5: the take (`held`, a new token) or, at `attempts >= maxAttempts`, the quarantine; one statement. */
  take(topic: string, consumer: string, due: DueDelivery, maxAttempts: number, leaseMs: number, token: string, deadError: string): Promise<'held' | 'quarantined' | 'lost'>;
  /** The taken row's event by `(topic, seq)` and the row's `lease_until` under this take's token; undefined when the event is gone (or the hold already lost). */
  readTaken(topic: string, consumer: string, seq: number, token: string): Promise<{ key: EventKey; payload: unknown; leaseUntil: ExactTime } | undefined>;
  renew(h: DeliveryHolder, leaseMs: number, maxHoldMs: number | undefined): Promise<boolean>;
  acknowledge(h: DeliveryHolder): Promise<boolean>;
  fail(h: DeliveryHolder, maxAttempts: number, delayMs: number, error: string): Promise<FailResult>;
  /** One statement: a row held under this token goes back to `pending`, `attempts` one fewer. */
  giveBack(h: DeliveryHolder, delayMs: number): Promise<boolean>;
}

/** A random 128-bit value as 32 hex characters (`row_id`, `hold_token`; H1, E6). */
export const random128 = (): string => randomBytes(16).toString('hex');

/** `Infinity` (never quarantine) as the largest bound every store compares (a whole number column). */
export const attemptsBound = (max: number): number => (max === Number.POSITIVE_INFINITY ? Number.MAX_SAFE_INTEGER : max);

/** THE ID REBUILD RULE: `ownedName(event_id, { orgId, resourceId })`, `''` read as absent. */
export function rebuiltId(k: EventKey): string {
  return ownedName(k.eventId, { ...(k.orgId !== '' ? { orgId: k.orgId } : {}), ...(k.ownerKey !== '' ? { resourceId: k.ownerKey } : {}) });
}

/** The handler's event (§9g.2 (8)): the rebuilt id, the owner parts absent when `''`. */
export function deliveredOf(topic: string, k: EventKey, payload: unknown): DeliveredEvent {
  return { id: rebuiltId(k), topic, payload, ...(k.orgId !== '' ? { orgId: k.orgId } : {}), ...(k.ownerKey !== '' ? { resourceId: k.ownerKey } : {}) };
}

/** A topic: a non-empty system name (today's `assertTopic`), under the id limit. */
function gateTopic(v: unknown): string {
  if (typeof v !== 'string' || v === '') throw new StoreValueError('topic', 'must be a non-empty string');
  assertSystemName(v);
  return gateId('topic', v);
}
function gateConsumer(v: unknown): string {
  if (typeof v !== 'string' || v === '') throw new StoreValueError('consumer', 'must be a non-empty string');
  return gateId('consumer', v);
}
function whole(field: string, v: number | undefined, min: number, fallback: number): number {
  if (v === undefined) return fallback;
  if (!Number.isSafeInteger(v) || v < min) throw new StoreValueError(field, `must be a whole number from ${min}, got ${v}`);
  return v;
}
function ms(field: string, v: number | undefined): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new StoreValueError(field, `must be a finite non-negative number of milliseconds, got ${String(v)}`);
  return Math.trunc(v);
}
function attempts(v: unknown): number {
  if (v === Number.POSITIVE_INFINITY) return v;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) throw new StoreValueError('maxAttempts', `must be a whole number from 1 or Infinity, got ${String(v)}`);
  return v;
}
function lease(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new StoreValueError('leaseMs', `must be a positive finite number of milliseconds, got ${String(v)}`);
  return Math.ceil(v);
}
function holderOf(h: DeliveryHolder): DeliveryHolder {
  if (!h || typeof h !== 'object' || typeof h.rowId !== 'string' || typeof h.holdToken !== 'string') throw new StoreValueError('holder', 'must be the holder a take returned');
  return h;
}
/** The payload as the payload codec's text (PL132): a Date, `undefined`, a Map come back as they went in. */
function eventText(p: unknown): string {
  return payloadText(p);
}

/** The events domain of `store`, over its implementation. */
export function eventsOps(store: () => Store, impl: EventsImpl): EventsOps {
  const e = impl.engine;
  /** The operations that read or move the whole log (one for every organization): the store itself, or an unbound port. */
  const whole_ = (via: unknown, where: string): void => {
    const port = portOfGiven(via ?? store(), where);
    if (port.store !== store()) throw new StoreViewRefusedError(where, describeRestriction(port.restriction), 'it is a view of another store.');
    if (writeOrg(port.restriction).kind !== 'unbound' || readScope(port.restriction).org.kind !== 'any' || readScope(port.restriction).persons.length) {
      throw new StoreViewRefusedError(where, describeRestriction(port.restriction), 'a topic is one log for every organization; a consumer reads it through the store itself. Pass the root storage (its `work`) and name the organization with `{ orgId }`. Nothing was read or written.');
    }
  };
  /** The two that show an event: the port's organization and persons narrow them; undefined: no narrowing. */
  const narrow = (via: unknown, where: string, decides: boolean): { orgId: string; persons?: readonly string[] } | 'nothing' | undefined => {
    const port = portOfGiven(via ?? store(), where);
    const r = port.restriction;
    if (port.store !== store()) throw new StoreViewRefusedError(where, describeRestriction(r), 'it is a view of another store.');
    if (decides) refuseDecision(r, where);
    const s = readScope(r);
    if (s.org.kind === 'nothing') return 'nothing';
    const persons = [...new Set(s.persons)];
    if (persons.length > 1) return 'nothing';
    if (s.org.kind === 'any') return persons.length ? { orgId: '', persons } : undefined;
    return { orgId: s.org.orgId, ...(persons.length ? { persons } : {}) };
  };
  return {
    async emit(i) {
      const topic = gateTopic(i.topic);
      const port = portOfGiven(i.via ?? store(), 'emit');
      // An organization's bound port is REFUSED, as today's (`events/src/index.ts:249-256`): consumers poll the one log, and an event filed
      // under the organization's own scope would be lost without a word. The raw store takes the organization as `orgId`.
      const bound = writeOrg(port.restriction);
      if (bound.kind === 'bound' && bound.orgId !== '') {
        throw new Error(
          `@gnldev/events: emit was handed organization '${bound.orgId}''s work store — consumers poll the root log, so the event ` +
            'would never be delivered. Pass the root storage\'s work with { orgId }.',
        );
      }
      // On the raw store no organization means a system event (or a person with no organization): the root scope `''`.
      const l = landing(store(), writeOrg(port.restriction).kind === 'unbound' && (i.orgId === undefined || i.orgId === '') ? { via: i.via, orgId: '' } : i, 'emit', true);
      if (i.resourceId !== undefined && (typeof i.resourceId !== 'string' || i.resourceId === '')) {
        throw new StoreValueError('resourceId', `must be a non-empty string, or omitted for an event with no person; got ${JSON.stringify(i.resourceId)}`);
      }
      const ownerKey = i.resourceId === undefined ? '' : gateId('resourceId', i.resourceId);
      const eventId = i.id === undefined ? randomUUID() : gateId('id', i.id);
      const key: EventKey = { orgId: l.orgId, ownerKey, eventId };
      // The rebuilt id first: it checks the owner and refuses a system id that wears the owned marker (today's `ownedName`).
      const id = rebuiltId(key);
      const maxDepth = i.maxDepth == null ? undefined : whole('maxDepth', i.maxDepth, 0, 0);
      const written = await emitPath(e, topic, key, eventText(i.payload), maxDepth);
      return { id, written };
    },
    async numberEvents(i) {
      whole_(i.via, 'numberEvents');
      return numberingStep(e, gateTopic(i.topic));
    },
    async readPage(i) {
      whole_(i.via, 'readPage');
      return pagePath(e, gateTopic(i.topic), gateConsumer(i.consumer), whole('pageSize', i.pageSize, 1, 50));
    },
    async dueDeliveries(i) {
      whole_(i.via, 'dueDeliveries');
      return e.due(gateTopic(i.topic), gateConsumer(i.consumer), whole('limit', i.limit, 1, 100));
    },
    async take(i) {
      whole_(i.via, 'take');
      const topic = gateTopic(i.topic);
      const consumer = gateConsumer(i.consumer);
      const max = attempts(i.maxAttempts);
      const leaseMs = lease(i.leaseMs);
      const due = i.due;
      if (!due || typeof due.rowId !== 'string' || !Number.isSafeInteger(due.seq) || !Number.isSafeInteger(due.attempts)) throw new StoreValueError('due', 'must be a row dueDeliveries returned');
      const token = random128();
      // Today's text (`events/src/index.ts:541-554`), the count read with the row.
      const deadError = `the event did not finish in ${due.attempts} attempts (the process stopped while the handler ran)`;
      const r = await impl.take(topic, consumer, due, max, leaseMs, token, deadError);
      if (r !== 'held') return { outcome: r };
      const ev = await impl.readTaken(topic, consumer, due.seq, token);
      if (!ev) return { outcome: 'gone' };
      return {
        outcome: 'held',
        holder: { topic, consumer, seq: due.seq, rowId: due.rowId, holdToken: token, attempts: due.attempts + 1, takenLease: ev.leaseUntil },
        event: deliveredOf(topic, ev.key, ev.payload),
      };
    },
    async renew(i) {
      whole_(i.via, 'renew');
      const max = i.maxHoldMs === undefined || i.maxHoldMs === Number.POSITIVE_INFINITY ? undefined : ms('maxHoldMs', i.maxHoldMs);
      return impl.renew(holderOf(i.holder), lease(i.leaseMs), max);
    },
    async acknowledge(i) {
      whole_(i.via, 'acknowledge');
      return impl.acknowledge(holderOf(i.holder));
    },
    async fail(i) {
      whole_(i.via, 'fail');
      return impl.fail(holderOf(i.holder), attempts(i.maxAttempts), ms('retryDelayMs', i.retryDelayMs) ?? 0, String(i.error));
    },
    async giveBack(i) {
      whole_(i.via, 'giveBack');
      return impl.giveBack(holderOf(i.holder), ms('retryDelayMs', i.retryDelayMs) ?? 0);
    },
    async retryDeadEvent(i) {
      const topic = gateTopic(i.topic);
      const consumer = gateConsumer(i.consumer);
      const scope = narrow(i.via, 'retryDeadEvent', true);
      if (scope === 'nothing') return false;
      if (typeof i.eventId !== 'string' || i.eventId === '') throw new StoreValueError('eventId', 'must be a non-empty string');
      // WHICH ROW (§5 RELEASE; PL95c): today's owned form parsed back into the key's three parts, absent → ''.
      const o = ownerOfName(i.eventId);
      const key: EventKey = { orgId: o.orgId ?? '', ownerKey: o.resourceId ?? '', eventId: o.name };
      if (scope && (key.orgId !== scope.orgId || (scope.persons && !scope.persons.includes(key.ownerKey)))) return false;
      if (key.eventId === '' || [key.orgId, key.ownerKey, key.eventId].some((p) => { try { gateId('eventId', p); return false; } catch { return true; } })) return false;
      return releasePath(e, topic, consumer, key);
    },
    async listDeadEvents(i) {
      const topic = gateTopic(i.topic);
      const consumer = gateConsumer(i.consumer);
      const scope = narrow(i.via, 'listDeadEvents', false);
      if (scope === 'nothing') return [];
      return e.listDead(topic, consumer, scope);
    },
    async removeConsumer(i) {
      whole_(i.via, 'removeConsumer');
      return removePath(e, gateTopic(i.topic), gateConsumer(i.consumer), whole('batchSize', i.batchSize, 1, 500));
    },
    async sweepEvents(i = {}) {
      whole_(i.via, 'sweepEvents');
      return sweepPath(e, {
        ...(i.deliveredHorizonMs !== undefined ? { deliveredHorizonMs: ms('deliveredHorizonMs', i.deliveredHorizonMs)! } : {}),
        ...(i.deadHorizonMs !== undefined ? { deadHorizonMs: ms('deadHorizonMs', i.deadHorizonMs)! } : {}),
        ...(i.idleAfterMs !== undefined ? { idleAfterMs: ms('idleAfterMs', i.idleAfterMs)! } : {}),
        batch: whole('batchSize', i.batchSize, 1, 200),
        topicLimit: whole('topicLimit', i.topicLimit, 1, Number.MAX_SAFE_INTEGER),
      });
    },
    async eraseEvents(i) {
      // The eraser is the erasure's and the purge's (A13): it runs on the store itself, never through a view.
      whole_(i.via, 'eraseEvents');
      const orgId = i.orgId === '' ? '' : gateId('orgId', i.orgId);
      const subjectId = i.subjectId === undefined ? undefined : gateId('subjectId', i.subjectId);
      if (subjectId === '') throw new StoreValueError('subjectId', 'is empty (a person\'s id is never empty; omit it to erase the organization)');
      if (subjectId === undefined && orgId === '') throw new StoreValueError('orgId', 'is empty: the root scope is not an organization and is never purged');
      return { deleted: await erasePath(e, orgId, subjectId, whole('batchSize', i.batchSize, 1, 200)) };
    },
  };
}
