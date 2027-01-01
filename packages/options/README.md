# @gnldev/options

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

One rule for every options object GNL reads: a name it does not take is refused, with the option it is
closest to.

An options object read by name and never checked drops a misspelled name without a word. Measured
across the GNL packages before this rule: a misspelled `authorize` left a door without its policy, a
misspelled `guard` left an agent without its guard, `limits.maxToolCall` (for `maxToolCalls`) let a tool run past its limit,
and an SSO `issuer` written `isuer` accepted any issuer's token. Each now fails where the object is
read:

```
createChatRoute: `authorise` is not an option — did you mean `authorize`? Nothing would read it, so it would run without it. Options: identify, authorize, …
```

You do not install this package: every GNL package that checks its options depends on it.

## When to use it

As an app developer, you do not call it. You meet it as the error above, thrown by `createGnl`,
`createRestApi`, `runDurable` and the other GNL functions when an options object has a name they do not take.
Fix the name the message points at.

Reach for it directly only if you write a package, a door or a store adapter for GNL and want the
same rule on your own options.

## When you do not need it

- You only build an app on GNL: nothing to import.
- You need to validate the *values* of an options object (types, ranges): this package checks *names*
  only. Use a schema library for values.
- Your object is an implementation of an interface (a storage, a model, a provider). Such an object may
  carry members of its own, so it is not checked.

## For a package author

```ts
import { refuseUnknownNames, optionNames } from '@gnldev/options';

interface MyOptions { retries?: number; timeoutMs?: number }

// The list is held to the type by the compiler: a name that is no member, or a member left out, fails typecheck.
const NAMES = optionNames<MyOptions>()(['retries', 'timeoutMs']);

export function myThing(opts: MyOptions = {}) {
  refuseUnknownNames('myThing', opts, NAMES);
  // …
}
```

A name set to `undefined` is no name: spreading an optional value is never refused. Only options bags are
checked — an implementation of an interface (a storage, a model, a provider) may carry members of its own.

## API

All errors are a `TypeError`. The message names `where` (the function that read the object) and the
offending name.

| Export | What it does | Who needs it |
|---|---|---|
| `refuseUnknownNames(where, value, names, removed?)` | Throws on the first name in `value` that is not in `names`. If the name is a key of `removed`, the message is `` `<name>` <sentence> `` (what replaced it). Otherwise it says `did you mean <closest>?` when one is near, and lists all accepted names. `value` that is not an object is ignored. | Package authors, for any options bag GNL's own code reads. |
| `refuseMisspelledNames(where, value, names)` | For an object passed on to another library (GNL's `runDurable` passes the AI SDK's options to `generateText`). A name is refused only when it is a misspelling of a known name, so an option a newer version of that library adds still passes. | Package authors who forward options. |
| `optionNames<T>()(keys)` | Returns `keys` unchanged, but the compiler requires that every entry is a key of `T` and that no key of `T` is missing (the error says `missing: "<field>"`). Symbol keys are not listed. | Package authors, to keep the name list in step with the options type. |
| `variantNames<T>()(keys)` | The same for a union type: held to the names of all variants. | Package authors with a union options type. |
| `fetchFunctionOf(value, where, expects)` | Returns the fetch function of `value`: its `.fetch` method (bound), or `value` itself when it is a function. Anything else throws, naming `where`, `expects` and the type (never the value) of what was given. Used by `toNodeHandler` in `@gnldev/server` and `@gnldev/studio`. | Authors of a Node adapter that takes a fetch handler. |
| `RemovedNames` (type) | `Record<string, string>`: a former option name → the sentence that says what replaced it. | Package authors, for the fourth argument of `refuseUnknownNames`. |
| `AnyVariantName<T>` (type) | Every member name of every variant of `T`. `keyof` of a union gives only the names all variants share. | Used by `variantNames`. |

What counts as "close": the same letters ignoring case, the same word in singular or plural
(`maxRetry` for `maxRetries`), at most 2 edits away, or one name the start of the other (`ttl` for
`ttlSec`) when the shorter one has 3 letters or more.

## When a package's options change

Nothing has to be remembered: the compiler and `pnpm check:option-names` (CI) say what to update.

| Change | What fails | Fix |
|---|---|---|
| A field added to an options type | typecheck: the name list reports `missing: "<field>"` | add the name to the list |
| A field removed or renamed | typecheck: the list names a field the type no longer has | drop it; to say what replaced it, add the old name to the `removed` table |
| A new exported function, constructor, method or options type without the check | `check:option-names` | hand the bag to `refuseUnknownNames`, or tag gnl-internal plumbing `@internal — <why>` |
| A new gnl.config field for `gnl dev` | typecheck in `@gnldev/cli` (pinned both ways to `PROJECT_CONFIG_NAMES`) | add it to `PROJECT_CONFIG_NAMES` in `@gnldev/durable` |
| A newer AI SDK adds an option | nothing for the host: a name close to none passes on to the AI SDK; on upgrade, typecheck asks for the SDK's new names | add them to the AI SDK list |

One blind spot: a method of an object a factory returns (`createCache(...).set`) is held only by its
options type having a list — `check:option-names` cannot see that the method body reads it. Review
that call when adding such a method.
