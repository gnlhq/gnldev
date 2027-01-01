# dead_scan_timeout

**HTTP 504 · operator console**

## What happened

One dead-letter scan ran past its time budget (`deadEventScan.timeoutMs`, 30 s by default) and Studio stopped
waiting for it. Nothing was modified — a scan is a read. The host's query may still be running.

## Why the framework can't guess

The budget exists so a wedged store cannot hold an operator request open forever; how long a scan
*should* take is a property of your store's size and health, which the console cannot know.

## What to do

- Retry once the store is healthy; repeated timeouts usually escalate into
  [`dead_scan_store_wedged`](./dead_scan_store_wedged.md), which is the same diagnosis with a
  louder name.
- If your dead-letter namespace is legitimately huge, raise `deadEventScan.timeoutMs` in the Studio options
  rather than retrying into the same wall.
