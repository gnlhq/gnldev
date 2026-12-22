// B3/C4 (ruling "C4 birth trigger = (a)", 3 Dec 2026): a primitive handed a ctx the engine did not admit births its
// run at its FIRST RUN-RECORD WRITE through a view the store makes over the ctx's journal (`bornOnFirstWrite`,
// store/views.ts `birthOnWriteView`), which carries its source's port. Direct tests on every store: the SQLite legs
// always; Postgres, MySQL, MariaDB and MongoDB when GNL_PG_URL, GNL_MYSQL_URL, GNL_MARIADB_URL, GNL_MONGO_URL name a
// server (skipped visibly otherwise). Each test name carries the engine's name (the MongoDB server leg runs `-t mongodb`).
import { afterEach, describe, expect } from 'vitest';
import { tool } from 'ai';
import { z } from 'zod';
import { LEGS, legIt, type Leg } from './store/harness.js';
import { SqliteStorage } from '../src/sqlite-storage.js';
import { PostgresStorage } from '../src/postgres-storage.js';
import { MysqlStorage } from '../src/mysql-storage.js';
import { MongoStorage } from '../src/mongo-storage.js';
import { toJournal } from '../src/storage.js';
import type { Storage } from '../src/contract/storage.js';
import { durableTool } from '../src/durable-tool.js';
import { withDurableModel } from '../src/durable-model.js';
import { withIdempotency } from '../src/idempotent-tools.js';
import { bornOnFirstWrite, runOwnerOf, runIdentity, user } from '../src/run-identity.js';
import { madeKindOf, portOfGiven } from '../src/store/link.js';
import type { Journal } from '../src/journal.js';
import { createMockModel, finalTextResult } from './mock.js';

const toClose: Storage[] = [];
afterEach(async () => {
  for (const s of toClose.splice(0)) await s.close?.().catch(() => undefined);
});

/** The bundled store class over a fresh database of the leg (its new store in the side database). */
async function bundled(leg: Leg): Promise<Storage> {
  const o = (await leg.fresh()).options;
  let s: Storage;
  switch (o.kind) {
    case 'sqlite': s = new SqliteStorage(o.path); break;
    case 'postgres': s = new PostgresStorage({ connectionString: o.connectionString }); break;
    case 'mysql':
    case 'mariadb': s = new MysqlStorage({ connectionString: o.connectionString }); break;
    case 'mongodb': s = new MongoStorage({ connectionString: o.connectionString, ...(o.database ? { database: o.database } : {}) }); break;
  }
  toClose.push(s);
  await s.init?.();
  return s;
}

const echo = () => tool({ description: 'd', inputSchema: z.object({ x: z.string() }), execute: async (i) => i.x });
const ownerOf = async (j: Journal, id: string) => {
  const o = await runOwnerOf(j as never, id);
  return o.state === 'owned' ? (o.owner.kind === 'user' ? `user:${o.owner.id}` : o.owner.kind) : o.state;
};

describe('a primitive births its run through a store-made view (B3/C4)', () => {
  for (const leg of LEGS) {
    legIt(leg, 'the view over the ctx journal is a made view with its source\'s port', async () => {
      const j = toJournal(await bundled(leg));
      const ctx = { journal: j as Journal, runId: `v-${leg.name}` };
      bornOnFirstWrite(ctx);
      expect(ctx.journal).not.toBe(j);
      expect(madeKindOf(ctx.journal)).toEqual({ kind: 'view', maker: 'bornOnFirstWrite' });
      expect(portOfGiven(ctx.journal, 't')).toBe(portOfGiven(j, 't'));
      // Asked again, the ctx keeps its one view (no second wrapping).
      const view = ctx.journal;
      bornOnFirstWrite(ctx);
      expect(ctx.journal).toBe(view);
    }, undefined, 60_000);

    legIt(leg, 'durableTool on a never-begun id births one run for the ctx identity, at its first record', async () => {
      const j = toJournal(await bundled(leg));
      const runId = `t-${leg.name}`;
      expect(await ownerOf(j, runId)).toBe('missing');
      const t = durableTool(echo() as any, { journal: j, runId, identity: runIdentity(user('ayse'), runId) } as any, 'echo');
      expect(await t.execute!({ x: 'a' } as any, { toolCallId: 't1' } as any)).toBe('a');
      expect(await ownerOf(j, runId)).toBe('user:ayse');
      // A second call continues the run as it is: its owner stays, and the second identity is not recorded.
      const t2 = durableTool(echo() as any, { journal: j, runId, identity: runIdentity(user('ayse'), runId) } as any, 'echo');
      expect(await t2.execute!({ x: 'b' } as any, { toolCallId: 't2' } as any)).toBe('b');
      expect(await ownerOf(j, runId)).toBe('user:ayse');
    }, undefined, 60_000);

    legIt(leg, 'withDurableModel on a never-begun id births one run for the ctx identity', async () => {
      const j = toJournal(await bundled(leg));
      const runId = `m-${leg.name}`;
      const m = withDurableModel(createMockModel(async () => finalTextResult('ok')) as any, { journal: j, runId, identity: runIdentity(user('ayse'), runId) } as any);
      await (m as any).doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] });
      expect(await ownerOf(j, runId)).toBe('user:ayse');
    }, undefined, 60_000);

    legIt(leg, 'a primitive that writes no record under the id (the cross-run window) births nothing, called twice', async () => {
      const j = toJournal(await bundled(leg));
      const runId = `x-${leg.name}`;
      const tools = withIdempotency({ echo: echo() }, { journal: j, runId, caller: user('ayse') }) as any;
      expect(await tools.echo.execute({ x: 'a' }, { toolCallId: 'c1' })).toBe('a');
      expect(await tools.echo.execute({ x: 'a' }, { toolCallId: 'c2' })).toBe('a');
      expect(await ownerOf(j, runId)).toBe('missing');
    }, undefined, 60_000);
  }
});
