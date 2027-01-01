# adoption_blocked

**HTTP 409**

`AdoptionBlockedError` — thrown by `storage.adoptIntoOrg(orgId)` and so by `gnl adopt-org`, in the
preview (`dryRun`) as well as the real run. An operator's migration, not a request: no door answers it
today, and 409 is what one would.

## What happened

Adoption moves the root's data into an organization (its rows then belong to `<orgId>`). Before it writes anything
it looks for work still in progress at the root, and it found some. Adoption refused **before anything
moved**: the store is exactly as it was. `detail.table` and `detail.key` name the first blocking row,
`detail.reason` says what it is and what to wait for, `detail.orgId` the organization.

The blocking work is one of:

- **a deletion in flight** — a person being erased (`subjects`), a deletion that is starting (a live
  mark intent), a thread being deleted or built (`threads`);
- **a job's work** — a job not yet done, failed or cancelled (`jobs`), a batch item that has not ended
  (`batch_items`), a job's lease (`run_holds`) or slot (`job_type_slots`);
- **a run still executing** at the root (`runs`). A run waiting on a person is not counted: it writes
  nothing until answered, and it moves with the rest.

## Why

Adoption must not split one piece of work across two scopes:

- An erasure or a deletion has to reach every row it started on. Moved out from under it, rows it
  already counted would sit in the organization and never be deleted.
- Jobs, batch items, leases and slots are not moved yet. If a run moved while its job stayed at the
  root, a later take of that job would start the run again at the root, and its calls would run twice.
- A running run's worker keeps writing at the root. Moving its rows under it leaves one run half in
  the root and half in the organization.

## What to do

- Read `detail.reason` and finish that work: let the erasure, deletion, job, batch or worker finish,
  or cancel the run (`cancelAgentRun(journal, runId)`).
- Run `gnl adopt-org <orgId>` again (a preview; nothing moves) until it no longer refuses, then adopt
  with `--yes`. Stop the writers on the root first, or new work appears between the two runs.
- Only for runs: if their workers are gone for good (the process died), pass
  `adoptIntoOrg(orgId, { allowInFlight: true })` and they move as they are. It does not skip a
  deletion or a job's work.
