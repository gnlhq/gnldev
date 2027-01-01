# thread_id_reserved

**HTTP 400**

## What happened

A request served in the **root scope** (no organization bound to the caller) named a thread whose id
starts with `org:`. Nothing was read, run or written.

## Why

Organizations' threads live in the same store as the root's, and every row carries its organization (`withOrgStorage`
reads and writes only that organization's rows). Before 0.19 an organization's thread id was the prefixed
`org:<id>:<threadId>`, and the `org:` space stays reserved: a root-scope caller may not name an id in it, so an id
that looks like one of those physical ids is never read, and never created, by accident. ADR-0001: in the root scope,
every organization's rows are hidden — including when the caller names one.

Measured before this refusal (0.18, key prefixes): a root-scope end user who posted `threadId: 'org:acme:fresh'` got
acme's stored message in the prompt sent to the model.

An organization's request is not affected: its view names its own threads, so an acme user may call a thread
`org:notes`.

## What to do

- **Pick a thread id that does not start with `org:`** (`organization-notes`, `Org:x` and `my-org:1`
  are all fine — only the exact `org:` prefix is reserved).
- **To work with an organization's threads**, make the request as that organization: an identity
  bound to it (`orgId` on the principal), or your deployment's organization resolver. In code, build
  the memory over `withOrgStorage(storage, orgId)`.
- A root-scope `AgentMemory` refuses the same ids with `ReservedThreadIdError`, and every door — REST,
  Studio, the standalone chat and AG-UI routes — answers that error the same way, through
  `requestRefusal` in `@gnldev/durable`: this status, this code, and `detail.threadId`. In code,
  `RESERVED_ID_ERROR_CODES` names it.
