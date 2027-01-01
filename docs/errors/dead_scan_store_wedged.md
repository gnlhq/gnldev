# dead_scan_store_wedged

**HTTP 503 · operator console**

## What happened

Dead-letter scans that ran past their time budget (`deadEventScan.timeoutMs`, 30 s by default) are still
running inside the host: a timeout stops Studio waiting, it cannot stop the host's query. When that many
abandoned scans are outstanding (`deadEventScan.maxAbandonedScans`, default 2), the console starts no new one.
This is the console protecting the store, not the console being broken.

## Why the framework can't guess

A store that stops answering mid-scan may be overloaded or partitioned; hammering it with further
full-namespace walks makes both answers worse. Backing off is the only move the console can make
alone.

## What to do

- Check the work store itself (the queue/events backend): connectivity, load, disk. The scans will
  succeed again once it answers.
- The count falls as the abandoned scans settle, so a store that is only slow recovers on its own; no console
  restart is needed.
