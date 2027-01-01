# version_conflict

**HTTP 409 · operator console**

## What happened

Your save of a policy or a pricing table carried `ifVersion`, and the stored document is no longer at
that version: another operator saved first. Your save was **not applied** — applying it would have
silently overwritten an edit you never saw. A save with no `ifVersion` is not checked and always lands.

## Why the framework can't guess

The console cannot merge two intents; last-writer-wins is exactly the failure this code exists to
prevent. The response carries the stored document as `current` (`null` when there is none) so nothing has to be
re-fetched blindly.

## What to do

- Re-read the current document (it is in the response's `current` field), reapply
  your change on top of it, and save again.
- If this happens constantly, two operators are working the same object — coordinate ownership
  rather than racing the save button.
