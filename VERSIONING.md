# Versioning

## Where the version lives

Every published `@gnldev/*` package (plus `create-gnl`) moves in **lockstep**: one version number for
all of them, bumped together, released together.

This is a deliberate trade. Independent versions let a package that did not change keep its old number,
which is tidier — and it makes the compatibility question ("does `@gnldev/server@0.4` work with
`@gnldev/durable@0.2`?") a real question that someone has to answer, for every pair, forever. These
packages share a journal format, a status vocabulary and a set of internal key schemas; a mismatched
pair fails in ways that look like data corruption rather than like a version conflict. Lockstep makes
the answer "the numbers match" and costs nothing but some no-op version bumps.

So: install them at the same version. `pnpm up "@gnldev/*"` upgrades the set.

## What the numbers mean

The project is at **0.x**, and 0.x in semver means *anything may change*. That is technically true and
practically useless, so here is what we actually do:

| Change | Bump |
|---|---|
| Breaking: an API is removed, renamed, or behaves differently in a way that requires you to edit code or configuration | **minor** (`0.1.0` → `0.2.0`) |
| Additive: new API, new option, new capability — existing code keeps working | **patch** (`0.1.0` → `0.1.1`) |
| Fixes, performance, docs, internals | **patch** |

When 1.0 arrives this becomes ordinary semver (breaking → major). Until then, **read the changelog
before a minor bump**; that is where the migration notes are.

## What counts as breaking

Not everything that changes a type is a break in practice, and not every break changes a type. The
tests for it are behavioural:

**Breaking** — you may have to change something:

- Removing or renaming an exported function, type, option or route.
- Changing a default in a way that alters what a running deployment does. *(Example: `gnl dev` binding
  loopback instead of every interface. No API changed; a container setup stops working.)*
- Adding a value to a union that code is expected to handle exhaustively. *(Example: `RunStatus`
  gaining `'failed'`. A TypeScript `switch` with no default now fails to compile — which is the point:
  we would rather you were told than silently mislabel a failed run.)*
- Changing a persisted key schema, or the meaning of a stored field.
- Tightening validation so an input that used to be accepted is now rejected.
- Widening what an interface we export sends to code that *implements* it. Adding a case an adapter
  must now handle is a break even though every caller is unaffected — the two directions of an
  interface have separate compatibility, and only the caller's is additive. *(Example:
  `MemoryStore.appendMessages` gaining `seq?: number`. Callers pass what they always passed;
  implementers must now assign a position when none arrives.)* Declare such a member as a property
  with a function type rather than a method, so `strict` checks the parameter contravariantly and the
  break is a compile error instead of an `undefined` that only shows up in production — TypeScript
  exempts *method* declarations from that check, which is exactly the case where nothing would warn.

**Not breaking** — additive:

- New exports, new optional fields, new routes, new adapter capabilities.
- Warnings, log output, error *messages* (the error `code`/`name`/class is the contract; the prose is
  not).

## Storage compatibility

A missing field in a stored record means "the old behaviour", never "throw". A change to the tables
themselves is never silent: the store records its format, and `gnl upgrade` (`storage.upgrade()`) carries
a store over. `gnl upgrade --list` shows the steps beforehand.

The storage *ports* carry their own compatibility, separate from the data. A port can change while
every table stays as it was, and then the question is not "can an old version read this row" but "does
an adapter written against the old signature still behave correctly". Changes to a port are listed
under `Changed` in the changelog with the implementer's required edit spelled out, and the member is
shaped so the compiler enforces it (see "What counts as breaking"). Guarantees a port provides
cooperatively — a lock an adapter must ask for, not one the database imposes — hold only among
processes running the same version; a rolling deploy is a window where they do not.

**A change of the store's format is the exception, and it is not silent.** Since 0.20 the store records its
format. A store written by an earlier format (0.19's) is refused at open until `gnl upgrade` (or
`storage.upgrade()`) has run once, and after that the earlier version refuses it. Such a release says so at
the top of its changelog entry; `gnl upgrade --list` shows the steps beforehand, and the
[upgrade section of the durable README](packages/durable/README.md#upgrading-a-store-gnl-upgrade) says what
each one locks and needs.

**Downgrades are not supported.** Data written by a newer version may carry fields an older one does
not know, and while it will typically ignore them, we do not test that direction and will not fix it.

An unchanged schema is not by itself a safe downgrade, and this is the trap worth naming: a release can
leave every table alone and still change a *protocol* — which process assigns a value, which lock a
writer is expected to take. Locks that adapters take cooperatively are not enforced on a version that
does not know to take them, so running two versions against one database is a window in which the
older one's guarantees are the ones that apply. Where a release has that shape it is written up under
`Known limits` in the changelog, with the direction that is safe stated explicitly — reading the two
paragraphs together is the point, since the data half and the protocol half can disagree.

## Deprecation

Anything scheduled for removal keeps working for at least one minor release, warns at runtime when it
is used, and is listed under `Deprecated` in the changelog with the replacement named. Nothing is
removed in a patch.

## Security fixes

Released as a patch on the current minor, listed under `Security` in the changelog with the impact
stated plainly — what an attacker could reach, not just that something was hardened. There is no
backport window while the project is 0.x: upgrade to the current version.

## Release checklist

1. Every check in [CONTRIBUTING.md](./CONTRIBUTING.md#working-in-this-repo) green (`pnpm -r build`, `pnpm -r typecheck`, `pnpm test`, `pnpm check:docs`, `pnpm check:versions`, and the rest). The release workflow runs CI's whole set first and publishes only if it passes.
2. Move `[Unreleased]` in `CHANGELOG.md` to the new version, dated. Migration notes go under
   `Breaking`, written as instructions, not descriptions.
3. Bump every package to the same version.
4. Tag `v<version>`.
5. Publish. Then verify the published tarballs actually install — `pnpm pack` output, not `link:`,
   because a workspace link hides missing `files` entries and unlisted dependencies.
