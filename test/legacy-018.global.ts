// THE 0.18.0 INSTALL, MADE ONCE BEFORE ANY WORKER STARTS (vitest.config.ts `globalSetup`). Many test files load the
// published 0.18.0 packages through packages/durable/test/legacy-018.ts; the first of them in a fresh container used to
// pay the `npm install` inside its own test and its timeout. The install is setup, not the behaviour under test, so it
// is done here, by the same `legacy018Root()` (its lock and GNL_018_ROOT are unchanged). It is a no-op when the install
// is already there, and a failure fails the run here, with its reason.
import { legacy018Root } from '../packages/durable/test/legacy-018';

export default function setup(): void {
  const started = Date.now();
  try {
    const root = legacy018Root();
    console.log(`[legacy-018] 0.18.0 install ready at ${root} (${Date.now() - started} ms)`);
  } catch (e) {
    throw new Error(`the 0.18.0 install the tests need could not be made: ${e instanceof Error ? e.message : String(e)}`);
  }
}
