// K-7b round 2 — writes `fixtures/base-queue-2cf7b992.db`: queue jobs as the code BEFORE K-7b stores them (0.18.0
// + K-7a, 2cf7b992). Run only from a checkout of that commit (after pnpm -r build); the fixture is committed so
// the test never regenerates it with the code under test.
//   (packages/queue)  npx tsx test/k7b/make-base-queue.ts
// Content: `base-job-waiting` (enqueued, not yet run) and `base-job-done` (ran once), both type `pay`,
// payload BASE_PAYLOAD; and an owned job `base-owned` for resource `u-ayse`.
import { rmSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { SqliteStorage } from '@gnldev/durable/sqlite';
import { enqueue, createWorker } from '../../src/index.js';

export const BASE_PAYLOAD = { amount: 100, note: 'K7B-BASE-QUEUE-NOTE' };
const out = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'base-queue-2cf7b992.db');
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  for (const f of [out, `${out}-wal`, `${out}-shm`]) if (existsSync(f)) rmSync(f);
  const s = new SqliteStorage(out);
  await enqueue(s.work!, 'pay', BASE_PAYLOAD, { id: 'base-job-done' });
  const seen: unknown[] = [];
  const w = createWorker(s, { pay: async (p: unknown) => { seen.push(p); } } as never, { retryDelayMs: 0 } as never);
  await w.runOnce();
  await enqueue(s.work!, 'pay', BASE_PAYLOAD, { id: 'base-job-waiting' });
  await enqueue(s.work!, 'pay', BASE_PAYLOAD, { id: 'base-owned', resourceId: 'u-ayse' });
  console.log(JSON.stringify({ ran: seen }));
  await (w as { close?: () => Promise<void> }).close?.();
  await s.close();
}
