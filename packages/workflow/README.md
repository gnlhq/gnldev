# @gnldev/workflow

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

**Durable deterministic workflows** — every step's result is journaled, so a crash → resume picks up where it left off instead of re-running the finished steps ([at-most-once for side effects](../durable/README.md#what-never-charged-twice-actually-means)). Control flow: `then` / `parallel` / `branch` / `foreach` / `loop`. Suspendable: `runResumable` + `sleep` / `waitFor` (evented + scheduled).

> Install: `pnpm add @gnldev/workflow` — or use it from a [repo clone](https://github.com/gnlhq/gnldev): `pnpm install && pnpm -r build`.

```bash
npm i @gnldev/workflow   # journal: @gnldev/durable
```

```ts
import { workflow, step } from '@gnldev/workflow';
import { SqliteStorage } from '@gnldev/durable/sqlite';

const fetchUser = step('fetchUser', async (id: number) => ({ id, name: 'Ada' }));
const greet = step('greet', async (u: { name: string }) => `Hello ${u.name}`);

const wf = workflow<number>().then(fetchUser).then(greet);

const out = await wf.run(1, { runId: 'w1', journal: new SqliteStorage('runs.db').runs });
// Crash → run again with the same runId → completed steps come back from the store, continuing where it left off.
// `journal` is any object that carries the store's link: the store, `storage.runs`, `toJournal(storage)`, or a view
// made from them. A hand-made `{ get, put }` or a copy of one is refused at run time (`StorePortMissingError`).
```

## API
- `workflow<I>()` → builder: `.then(step)` · `.parallel([a, b])` · `.branch(pred, ifStep, elseStep)` · `.foreach(...)` · `.loop(...)` · `.dowhile(...)` · `.dountil(...)`
- `loop` / `dowhile` / `dountil` run at most `maxIters` rounds (default 100). If the rounds run out and the condition never ended the loop, the step throws `LoopExhaustedError` and the next step does not run; ending it on the last allowed round is success. Raise `maxIters` and run the same `runId` again: finished rounds are not repeated. A `maxIters` of 0, below 0 or NaN runs no round and throws the same way A loop meant to run exactly N rounds ends itself in the condition (`(_, i) => i < N - 1`). Inside `retry` each attempt replays the finished rounds and throws again.
- `step(id, async (input, ctx) => out)` — every step journaled; a completed step is replayed, not re-run, whatever it returned (`undefined` included)
- a step id is unique within one workflow: `.then(inc).then(inc)` throws at build time. Reuse the body under a second id: `.then(step('inc-2', inc.run))`. The two arms of a `branch` and a nested workflow (`asStep`) may reuse an id
- `wf.run(input, { runId, journal })` — one-shot
- `wf.runResumable(input, ctx)` — for suspending steps (`sleep` / `waitFor`); suspends with `WorkflowSuspended`, resumes on event/time.

## How it works
Each step's output is recorded on the store, in the run's step row keyed `wf:<keyPrefix><stepId>` → the step doesn't rerun on replay. An output of `undefined` is stored as `{ __gnlStepRecord: 'void' }`, and an output that itself has a `__gnlStepRecord` key is stored wrapped, so every output replays as exactly what the step returned. Reading a step's output yourself? `readWorkflowStepOutput(journal, runId, 'wf:<stepId>')` gives `{ output }` for a step that completed (`output` is `undefined` for a void step) and `undefined` for a step with no recorded output (`isVoidStepRecord(v)` still recognises the void record in a raw value). Two step uses that would share one journal key — the same id twice, a top-level `pay:check` next to `asStep('pay')` with an inner `check`, a step named like a retry's `<id>:attempts`, or one of the engine's own keys (`_suspend`, `_canceled`, `_input`, `_resume:*`) — are refused where the workflow is built, and the error names the rename that separates them. `parallel` sub-steps are journaled individually; `branch`/`loop` preserve deterministic replay.

## Side-effect steps (the crash window, closed)

Plain steps journal their output AFTER running — a crash between an external effect (an HTTP POST, a
charge) and the journal write leaves no record, and the resume re-fires the effect. Declare the
effect and the engine writes a **write-ahead claim** before executing:

```ts
step('charge', async (input, ctx) => {
  // ctx.idempotencyKey === `${runId}:wf:charge` — carry it to the provider (an Idempotency-Key header)
  // and the store's dedup extends downstream, to the provider itself.
  return chargeCard(input, { idempotencyKey: ctx.idempotencyKey });
}, {
  sideEffect: true,
  recover: async (input, { idempotencyKey }) => {         // the crash-window answer: ask the provider
    const found = await lookupCharge(idempotencyKey);
    return found ? { done: true, output: found } : { done: false };
  },
  claimTtlMs: 60_000,   // presume in-flight this long; calibrate ABOVE the step's worst case
});
```

Resume state machine: output present → replay; claim absent → run; claim live → `StepRetryBlockedError`
(`state: 'in-flight'`, clears by itself); claim stale or the attempt threw → `recover` is asked first —
`{done:true}` journals the found output without re-running, `{done:false}` re-runs safely; no `recover` →
`'unresolved'`: the engine refuses to guess. Manual exit for `'unresolved'`, after checking the
external system: effect LANDED → `resolveWorkflowStep(journal, err.detail, { kind: 'landed', output })`
(the resume replays that output); effect NEVER fired → `resolveWorkflowStep(journal, err.detail,
{ kind: 'never-fired' })` (the resume adopts the claim and runs the step again). It answers `true` when it
wrote, `false` (writing nothing) when the step is not unresolved. A clean suspend re-runs on resume (the documented
contract); `retry()` carries the declaration and consults `recover` BETWEEN in-process attempts —
without `recover`, a side-effect step's first throw propagates instead of blind-re-firing.
Combinators (`parallel`/`branch`) carry the declaration through; `foreach`/`loop` bodies are bare
functions with NO durability surface — put the effect in a `step(..., { sideEffect: true })` inside a
nested workflow (`asStep`) if an iteration needs the claim protocol.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
