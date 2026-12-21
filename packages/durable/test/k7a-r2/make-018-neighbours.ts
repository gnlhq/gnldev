// K-7a R-B1 — writes a store as the PUBLISHED 0.18.0 code leaves it (main 7cfef901), with neighbour run ids:
//   a1, a1:m1          both swept                          (swept + swept neighbour)
//   b1 swept; b1:m1    born after the sweep, finished      (swept + finished neighbour)
//   c1 swept; c1:m1    born after the sweep, waiting on a question (swept + live neighbour)
//   d1, d1:m1, d1:m1:s1 all swept                          (three deep)
//   e1                 swept, no neighbour                 (control)
// The sweep is 0.18's `sweepRuns({ tombstones: true })` (plain-id tombstones `<runId>:swept`).
// Run with a 0.18 durable build (DIST=<…/packages/durable/dist/>), never with the code under test:
//   DIST=/path/to/0.18/packages/durable/dist/ OUT=sqlite:<file> | OUT=pg:<url> npx tsx test/k7a-r2/make-018-neighbours.ts
import { stepCountIs } from 'ai';
import { createMockModel, countToolResults, toolCallResult, finalTextResult } from '../mock.js';

export const IDS = { swept: ['a1', 'a1:m1', 'b1', 'c1', 'd1', 'd1:m1', 'd1:m1:s1', 'e1'], finishedNeighbour: 'b1:m1', liveNeighbour: 'c1:m1' } as const;
const HOUR = 3_600_000;

if (process.argv[1]?.endsWith('make-018-neighbours.ts')) {
  const DIST = process.env.DIST!; const OUT = process.env.OUT!;
  const L: any = { ...(await import(DIST + 'index.js')), ...(await import(DIST + 'sqlite-storage.js')), ...(await import(DIST + 'postgres-storage.js')) };
  const s = OUT.startsWith('sqlite:') ? new L.SqliteStorage(OUT.slice(7)) : new L.PostgresStorage({ connectionString: OUT.slice(3) });
  const j = L.toJournal(s.runs);
  const tools = {
    charge: { description: 'c', sideEffect: true, recover: async () => ({ done: false as const }), execute: async () => ({ ok: 1 }) },
    book: { description: 'b', confirm: true, sideEffect: false, execute: async () => ({ ok: 1 }) },
  };
  const model = () => createMockModel(async ({ prompt }: any) => {
    const ask = JSON.stringify(prompt).includes('ASK');
    return countToolResults(prompt) === 0 ? toolCallResult(ask ? 'book' : 'charge', 'c-0', {}) : finalTextResult('done');
  });
  const birth = (runId: string, prompt = 'go') => L.runDurable({ journal: j, runId, model: model(), tools, prompt, stopWhen: stepCountIs(4) });
  for (const id of IDS.swept) await birth(id);
  const swept = await L.sweepRuns(j, { olderThanMs: 1, now: Date.now() + HOUR, tombstones: true });
  await birth(IDS.finishedNeighbour);
  const live: any = await birth(IDS.liveNeighbour, 'ASK');
  const keys = (await j.listKeys('')).filter((k: string) => /^[a-e]1/.test(k));
  console.log(JSON.stringify({ purged: swept.purged, liveAsks: live.interrupts?.length, keys }));
  await s.close();
}
