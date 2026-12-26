// READS SENT TOGETHER TAKE NO MORE CONNECTIONS THAN READS SENT IN TURN. Independent reads asked at once save the waits
// between them; each on a connection of its own would cost a message several, and a pool under load runs out sooner. The
// reads of one group share: ONE connection where the driver sends ahead on it (Postgres, `pg` 8.23), at most TWO elsewhere.
// A group is one step's own reads, never another message's: a slow read holds back only what is asked beside it.
import { AsyncLocalStorage } from 'node:async_hooks';

const GROUP = new AsyncLocalStorage<Map<object, unknown>>();

/** A group of reads: every plain statement made inside a call of it shares its connections. */
export function together(): <T>(ask: () => Promise<T>) => Promise<T> {
  const lanes = new Map<object, unknown>();
  return (ask) => GROUP.run(lanes, ask);
}

/** An engine's share of the group the caller is in, made at its first statement; undefined outside a group. */
export function laneOf<L>(engine: object, make: () => L): L | undefined {
  const lanes = GROUP.getStore();
  if (!lanes) return undefined;
  let lane = lanes.get(engine) as L | undefined;
  if (!lane) { lane = make(); lanes.set(engine, lane); }
  return lane;
}

/** At most `width` at a time, in the order asked. */
export class NarrowLane {
  private busy = 0;
  private readonly waiting: Array<() => void> = [];
  constructor(private readonly width = 2) {}
  async run<T>(one: () => Promise<T>): Promise<T> {
    if (this.busy < this.width) this.busy++;
    else await new Promise<void>((go) => this.waiting.push(go)); // handed the place of the one that ended
    try { return await one(); } finally { const next = this.waiting.shift(); if (next) next(); else this.busy--; }
  }
}

interface Lease<C> { readonly client: Promise<C>; users: number; broken?: unknown }

/**
 * One connection lent while a statement of the group is on it, and given back with the last answer. Each statement is its
 * own transaction and fails alone; a connection a statement failed on takes no further one and goes back as broken.
 */
export class SharedLane<C> {
  private lease: Lease<C> | undefined;
  constructor(private readonly take: () => Promise<C>, private readonly giveBack: (client: C, broken: unknown) => void) {}
  async run<T>(one: (client: C) => Promise<T>): Promise<T> {
    const lease = (this.lease ??= { client: this.take(), users: 0 });
    lease.users++;
    let client: C | undefined;
    try {
      client = await lease.client;
      return await one(client);
    } catch (e) {
      lease.broken ??= e;
      if (this.lease === lease) this.lease = undefined;
      throw e;
    } finally {
      if (--lease.users === 0) {
        if (this.lease === lease) this.lease = undefined;
        if (client !== undefined) this.giveBack(client, lease.broken);
      }
    }
  }
}
