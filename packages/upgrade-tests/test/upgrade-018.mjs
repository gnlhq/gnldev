// The first half of the documented chain for a store older than 0.18 (CHANGELOG, "`gnl upgrade` upgrades from 0.18 only":
// "run 0.18's `gnl upgrade`, then this release's"): the published 0.18.0's own upgrade, run in a child process from GNL_018_ROOT
// (an install from generate/load-0.18.0.mjs, outside the workspace). Spawned by support.ts `openFixture`.
//   argv: <sqlite path>. Prints one JSON line: the steps 0.18 ran.
import { createRequire } from 'node:module';
import { join } from 'node:path';

const req = createRequire(join(process.env.GNL_018_ROOT, 'package.json'));
const { SqliteStorage } = await import(req.resolve('@gnldev/durable/sqlite'));
const { registerUpgradeSteps } = await import(req.resolve('@gnldev/durable'));
const { queueUpgrade } = await import(req.resolve('@gnldev/queue'));
const { schedulerUpgrade } = await import(req.resolve('@gnldev/scheduler'));
// As a 0.18 app that uses the queue and the scheduler runs `gnl upgrade`: with their steps registered (`queue/lanes`, the
// scheduler's), which this version's `legacy-jobs` requires done first.
const storage = registerUpgradeSteps(new SqliteStorage(process.argv[2]), [queueUpgrade, schedulerUpgrade]);
try {
  const report = await storage.upgrade();
  // The steps 0.18 leaves waiting for the earlier version's processes to be gone ("then `gnl upgrade --only <step>`"): no
  // process but this one is on the file, so they are run by name, as the 0.18 operator does before upgrading further.
  const waiting = report.steps.filter((s) => s.pending && !s.ran).map((s) => s.name);
  const late = waiting.length ? (await storage.upgrade({ only: waiting })).steps.filter((s) => waiting.includes(s.name)) : [];
  const all = [...report.steps.filter((s) => !waiting.includes(s.name)), ...late];
  console.log(JSON.stringify(all.map((s) => ({ name: s.name, ran: s.ran, error: s.error ?? null }))));
} finally {
  await storage.close();
}
