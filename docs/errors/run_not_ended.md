# run_not_ended

**HTTP 409 · operator console**

## What happened

You deleted a run (`DELETE /runs/:id`) that has not ended, or one with such a run under it. Nothing was deleted. The
answer names each of them in `runs`: its `state`, its `lastActivity`, and `unknownEffects`, how many of its calls have an
effect nobody has told.

A run has not ended when no ending of it is recorded (`running`, even if its worker is long gone), when it waits (an
approval, a timer, an event), or when a person has yet to say whether a call of it took effect. The last holds for a
canceled and a failed run too: a cancel stops a run, it does not say what a call left in the middle did. A run that completed
gave its answer with that call's error in view, and is deleted without this refusal.

## Why the framework refuses

The run's records may be the only trace of what it did. A worker can die after a payment went out and before that was
written: delete the run then, and nothing is left to tell.

## What to do

- Look at the run. Resume it, answer what it waits for, or cancel it (`POST /runs/:id/cancel`), then delete it.
- A run that has ended and is refused for its `unknownEffects` can no longer be answered: check what the call did where it
  acts (the payment provider, the mail service), then delete the run as it is.
- To delete it as it is, send `DELETE /runs/:id?allowUnfinished=true`. In code, `purgeRun(journal, runId, undefined,
  { allowUnfinished: true })`; on the command line, `gnl rm <runId> --yes --include-unfinished`.

Erasing a person or an organization is not refused by this: those requests delete everything of theirs.
