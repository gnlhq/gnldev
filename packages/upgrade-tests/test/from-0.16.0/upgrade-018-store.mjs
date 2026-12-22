// The first half of the documented chain on SQLite or Postgres (CHANGELOG, "`gnl upgrade` upgrades from 0.18 only": "run 0.18's
// `gnl upgrade`, then this release's"): the published 0.18.0's own upgrade (GNL_018_ROOT), in a child process, with the
// queue's and the scheduler's steps registered and the steps that wait for older processes run by name — as
// test/upgrade-018.mjs does — or, with ONLY (comma-separated 0.18 step names), `gnl upgrade --only <ONLY>` alone.
// Spawned by chain.ts `upgradeWith018At`.
//   argv: sqlite|postgres <path or url>. Prints one JSON line: the steps 0.18 ran.
import { createRequire } from 'node:module';
import { join } from 'node:path';

const req = createRequire(join(process.env.GNL_018_ROOT, 'package.json'));
const [kind, where] = process.argv.slice(2);
const { registerUpgradeSteps } = await import(req.resolve('@gnldev/durable'));
const { queueUpgrade } = await import(req.resolve('@gnldev/queue'));
const { schedulerUpgrade } = await import(req.resolve('@gnldev/scheduler'));
const base = kind === 'sqlite'
  ? new (await import(req.resolve('@gnldev/durable/sqlite'))).SqliteStorage(where)
  : new (await import(req.resolve('@gnldev/durable/postgres'))).PostgresStorage({ connectionString: where });
const storage = registerUpgradeSteps(base, [queueUpgrade, schedulerUpgrade]);
const only = process.env.ONLY ? process.env.ONLY.split(',') : undefined;
try {
  if (only) {
    console.log(JSON.stringify((await storage.upgrade({ only })).steps.map((s) => ({ name: s.name, ran: s.ran, error: s.error ?? null }))));
    process.exit(0);
  }
  const report = await storage.upgrade();
  const waiting = report.steps.filter((s) => s.pending && !s.ran).map((s) => s.name);
  const late = waiting.length ? (await storage.upgrade({ only: waiting })).steps.filter((s) => waiting.includes(s.name)) : [];
  const all = [...report.steps.filter((s) => !waiting.includes(s.name)), ...late];
  console.log(JSON.stringify(all.map((s) => ({ name: s.name, ran: s.ran, error: s.error ?? null }))));
} finally {
  await storage.close();
}
