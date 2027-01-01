# run_swept

**HTTP 409 · no `resumable`**

## What happened

This `runId` was deleted by a retention sweep, and a repeat arrived afterwards. The journal records that would
have deduplicated it are gone; a **tombstone** (a row of the store's `run_tombstones` table, found by a digest of the id and written in the same
transaction as the deletion) says the id existed, and while it exists the id is refused. This holds for every profile and
every way in: a raw `runId`, an id derived from a `workKey`, a queue redelivery or `retryJob`, a trigger's fire, REST
`/run` and `/stream`, a workflow run.

**What the tombstone keeps, and what it deliberately does not.** A swept run leaves behind its sweep
instant, its `workScope` kind, and a **hash** of its `workKey` — never the key itself. The tombstone is
found by a **digest of the run id**, never by the id: after a sweep no stored key or value contains the
run id, the work key, the resource id or any input text. The key is a
business name and frequently personal data; reading it back out of storage to put in an error body
would undo the deletion that just happened. So `detail.workKeyHash` is what you get from the run, and
the workKey in the response is the one **your request sent** — reflected back, not recovered. If the
two are the same job, the hashes match.

## Why

Retention deletes a run's journal entries — and a run's journal entries *are* its dedup state. Once
they are gone, re-running the same id is not a replay: it is a first execution that repeats every side
effect the deleted records used to suppress.

So the id is refused rather than run: the caller learns the request is too old instead of being charged
twice. Tombstones are kept **indefinitely** by default (about 270 bytes each, index included: 1 000 000 are
about 257 MB on Postgres; the check at a run's birth is one primary-key read). An operator may give the sweep an
explicit horizon, `sweepRuns(journal, { olderThanMs, tombstoneTtlMs })`: only then are tombstones at least that old removed,
and such an id can run again. The ordinary run-retention horizon never removes one. A run that was
erased (`eraseSubject`, `purgeRun`) keeps its erasure fence until the sweep's horizon; when the fence is removed
the sweep leaves a tombstone in the same write, so an erased id does not become free either. While the fence
exists the answer is `run_erased`. Deleting an organization (`purgeOrganization`) removes its tombstones with the rest of its partition, so an organization created again under the same id starts with no history.

## What to do

**Fix the window, not the run.** The real contract is:

> retention window ≥ client retry horizon

If a client may retry for 7 days, a 24-hour sweep will keep producing this. Either sweep less
aggressively or shorten the retry horizon:

```bash
gnl sweep --older-than 30d        # dry-run by default; --yes to delete
```

**For this particular request**, start it under a new `runId`. It is a new execution either way — the
only question the tombstone answers is whether you find that out here or in your ledger.

**If you sent a `workKey` rather than a runId**, "use a fresh runId" is not advice you can act on:
the id is derived, and the same four inputs will keep producing the same dead id. Name the work
differently — a new `workKey` is new work, and there is no "run again" for a derived id. Before you do,
check the external system: the sweep removed the record that would have told you whether the effects
already happened, which is the entire reason this refusal exists.

**If repeating a raw id is genuinely safe** (you checked the external system), pass
`tombstonePolicy: 'ignore'` on that call: the id runs once more, the tombstone is removed in the same write that
gives the new run its birth, and from then on it is a normal run — its record answers a repeat, and a later sweep
leaves a fresh tombstone.

`detail.sweptAt` says when the run was removed.
