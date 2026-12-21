# upgrade_required

**HTTP 503 · no `Retry-After`**

## What happened

This store was created by 0.18 or an earlier release and its **`run-tombstones` upgrade step has not run**. Your request was
**not started**: no run is born on the store, whatever door it came through (an agent call, a workflow, a queue job, a trigger, an
MCP call, a tool on its own). Nothing was written for it.

## Why

0.18 left the tombstone of a swept run under its plain id (`<runId>:swept`); this version keeps it under a digest of the id and
no longer reads the old key. Until the old tombstones are re-keyed, every id they refuse would run again, silently repeating its
side effects. The store carries a marker (`run_tombstones_current`, a row of its meta table) when the step is done or when this
version created it; a store with data and no marker is due, whether or not it holds a tombstone.

## What to do

Stop every process of the previous version first: one that keeps sweeping writes plain-id tombstones that are not read (those ids
can run again) — and then run

```bash
gnl upgrade --only run-tombstones     # or: await storage.upgrade({ only: ['run-tombstones'] })
```

It walks the store once, a page at a time, converts what it finds and writes the marker. A process that was refusing starts
serving as soon as it has finished, with no restart. Asked for by name, the step always runs, so the same command repairs plain-id
tombstones that arrive later (a 0.18 dump imported into a current store, a previous-version process that kept sweeping).
