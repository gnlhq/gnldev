# upgrade_required

**HTTP 503 · no `Retry-After`**

## What happened

The store's database was written by an earlier release and has not been upgraded, so this version refused to use it.
Your request was **not started**: no run is born on the store, whatever door it came through. Nothing was written for
it. The message says which of these it is:

- the database holds **0.18's tables** (`StoreUpgradeRequiredError`): this version neither reads nor writes them;
- a 0.18 upgrade was **started and did not finish**: its renamed tables are still there, and some records may not be in
  the new tables yet;
- the database records **an earlier store format** than this version reads, or none (`StoreFormatError`), for example a
  store 0.19 wrote (format 1).

A store written by a **later** version is not answered with this code: the message says to run that version.

## Why

This version keeps its runs, threads and the rest in tables of its own. Serving a database it has not moved would
either read nothing (every id would look new, and a retention-swept id would run again, repeating its side effects) or
mix old and new rows. So the store refuses before it creates or changes anything.

## What to do

Stop every process of the previous version first: a 0.18 process that keeps running writes rows this version does not
read. Then run

```bash
gnl upgrade                # add --list to see the steps, --dry-run to see what it would do
# or, from code: await storage.upgrade()
```

It moves the records into the new tables, one resumable step at a time. If it stopped, run it again: it resumes where it
stopped. **No restart is needed.** The check runs when the store is opened, and a refused open is not cached
(`lazyStore` in `bundled-store.ts` forgets a failed open), so the next request of the same process opens the store again
and is served once the upgrade has finished. The error messages say "start this process again"; that is the safe advice,
not a requirement. The reverse also holds: a store that is already open is not checked again, so it does not refuse
when a 0.18 process later writes into the database.

Two messages ask for something else. A 0.18 backup restored **over** a current store cannot be upgraded, since nothing
can tell which rows are current: restore it into an empty database and upgrade there. Rows a 0.18 process wrote **after**
an upgrade are set aside under `gnl_kept018_` names by `gnl upgrade`, every row kept.

`UpgradeRequiredError` itself is exported by `@gnldev/durable` and carries this code, but 0.20.1 does not throw it; the
code reaches a door from the two store errors above (`requestRefusal`).
