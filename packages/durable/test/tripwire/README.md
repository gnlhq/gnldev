# Static scan of the old storage port

`static-scan.json` lists every place in `packages/*/src` (tests, `dist` and `.d.ts` excluded) that

- calls a method of the old port (any receiver): the method names are read from the `Journal`, `RunJournal`,
  `WorkStore` and `MemoryStore` interfaces in `src/contract/journal.ts` and `src/contract/storage.ts`, plus
  `deleteExact` and `listRunsPaged`;
- calls a key builder: the `runKeys.*` / `netKeys.*` members and every function named `*Key`, `*Prefix`, `*Keys`
  or `*KeyOf` whose return type is a string (the discovered list is stored in the file under `keyBuilders`).

Each entry: `package`, `file`, `line`, `column`, `category` (`port-method` or `key-builder`), `name`, `form`,
`receiver` (shortened source text), `receiverKind`, `receiverType`, `enclosingFunction`.

`form`: `call`, `bind`/`call`/`apply` (`journal.get.bind(j)`), `ref` (a port method used without a call, only where the
receiver is typed as a port), `destructure` (`const { get } = journal`, port-typed only).

`enclosingFunction`: the nearest named function, method (`Class.method`), variable- or property-assigned arrow
(`name`, `obj.prop`). An anonymous callback gives the enclosing named function plus `#anon`; module top level is
`<module>`.

## receiverKind

Decided with the type checker, over one Program of all package sources (`@gnldev/*` imports, including subpaths such
as `@gnldev/durable/contract`, map onto sources):

- `port`: the receiver's type is or extends/implements `Journal`, `RunJournal`, `WorkStore`, `MemoryStore` or
  `Storage` (declared in the contract files), or is a structural view of the port: a non-library object type that
  has at least three of the port's method names as members (`JournalLike`, `JournalReader`, `Partial<Journal>`).
- `other`: clearly not the port: a library or `node_modules` type (`Map`, `Set`, `Headers`, `URLSearchParams`,
  `Date`, `Hono`, ...), a primitive, or `CacheStore` / `MetaStore` / `VectorStore` (declared by the contract but
  left out by name: they are not old-port calls).
- `unknown`: anything else, including `any` (for example a raw SQLite statement). Triage these by hand.
- `builder`: key-builder entries have no receiver judgement.

Every call is kept; nothing is dropped by guess. Filter on `receiverKind` when reading.

## Run

    node scripts/scan-old-port.mjs

About 10 seconds. Writes `static-scan.json` (sorted, no timestamp: two runs give the same bytes) and prints counts per
kind, package, method, builder and enclosing function. Needs no build.

## Known limits

- Text and types, not runtime: a call through a computed name (`port[name]()`), a method taken by a name that is
  not in the set, or a port reached as `any` is seen only as `unknown` or not at all.
- Key builders are matched by name: an import under another name (`import { x as y }`), a builder that is not named
  `*Key`/`*Prefix`/`*Keys`/`*KeyOf`, and keys built inline from a string constant (`EMAIL_PRE + id`, a template
  literal) are NOT listed. A call of a function that wraps a builder is listed at its own call sites only.
- Structural views with fewer than three port method names (for example `{ deletePrefix(p): ... }`) are `unknown`.
- `form: ref` and `destructure` are reported for port-typed receivers only.
- Generated sources, `.d.ts` files, `dist`, `node_modules` and test code are outside the scan.
