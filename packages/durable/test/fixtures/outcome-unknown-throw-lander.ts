// The "outside system" of the tool-timeout scenario: a process of its own that lands the effect after the
// tool's caller has already given up (the request was accepted, the answer never came back).
//
//   argv[2]: JSON { db, afterMs }
import { helperPool } from '../../../../test/support/pg-admin.js';
import { armFixtureWatchdog } from './watchdog.js';
import { EFFECTS_TABLE, CREATE_EFFECTS } from '../outcome-unknown/scenario.js';

armFixtureWatchdog(30_000);
const cfg = JSON.parse(process.argv[2]!) as { db: string; afterMs: number };
const pool = helperPool(cfg.db, 1);
await new Promise((r) => setTimeout(r, cfg.afterMs));
await pool.query(CREATE_EFFECTS);
await pool.query(`INSERT INTO ${EFFECTS_TABLE} (pid) VALUES ($1)`, [process.pid]);
await pool.end().catch(() => {});
process.exit(0);
