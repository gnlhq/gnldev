# store_port_missing

**HTTP 500 · operator console**

## What happened

The reader the host gave Studio has no store behind it: a wrapper, a copy, or a hand-made journal instead of a
bundled store (`SqliteStorage`, `PostgresStorage`, …) or a view made from one. A read that only the store answers
(the metrics summary, a run's live events) was refused by name (`StorePortMissingError`). Nothing was read or written.

## Why

These reads come from the store's own tables. Answering from a per-run scan of a reader without a store would be
slow and would not agree with the store either, so the console refuses loudly instead of answering something else.

## What to do

Give Studio the store itself (or `toJournal(storage)` / `withOrg(...)` of it) as its reader, not an object made by
hand around it.
