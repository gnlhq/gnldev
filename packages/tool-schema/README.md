# @gnldev/tool-schema

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

Tool schemas that one provider accepts and another rejects, smoothed over.

The same JSON Schema does not travel cleanly between OpenAI, Gemini and Anthropic: one rejects
`format` on strings, another dislikes certain nested constructs. This package rewrites a tool's
schema for the model actually being called.

## When to use it

Use it when a tool works with one model and a provider refuses or mangles it on another. Typical
signs: the provider rejects a tool whose zod schema has `.url()`, `.email()` or `.uuid()`
(`format` on a string), or an optional field that a strict-mode model is forced to fill.
It goes in one place: the `schemaCompat` option of `createGnl` / `runDurable` / `streamDurable`
in `@gnldev/durable`. You then never call this package yourself.

It is not loaded unless `schemaCompat` is set (`@gnldev/durable` imports it lazily, as an optional peer),
so install it only when you turn that option on.

## When you do not need it

- You call one model whose provider accepts your schemas today. Leave `schemaCompat` off.
- You want the tool's *validation* changed. Compat changes only what the model is told, never what the
  tool accepts.
- You want to validate tool input or output against your own rules: that is the tool's own schema
  (`inputSchema`), not a compat rule.

## Install

> Install: `pnpm add @gnldev/tool-schema` — or use it from a [repo clone](https://github.com/gnlhq/gnldev): `pnpm install && pnpm -r build`.

```bash
npm i @gnldev/tool-schema
```

## Use

It is opt-in from `@gnldev/durable`:

```ts
import { defaultRules } from '@gnldev/tool-schema';

const gnl = createGnl({ ...config, schemaCompat: defaultRules });
// or per call: runDurable({ runId, journal, model, tools, schemaCompat: true, prompt })
```

Or directly, when you call `generateText` yourself:

```ts
import { applyToolCompat, defaultRules } from '@gnldev/tool-schema';
import { tool } from 'ai';
import { z } from 'zod';

const tools = { fetchPage: tool({ description: 'Fetch a page', inputSchema: z.object({ url: z.string().url() }), execute: async ({ url }) => url }) };
const safe = applyToolCompat(tools, 'openai/gpt-4o', defaultRules);
```

`schemaCompat` accepts `true` (the default set), or your own array: `[...defaultRules, mine]` to extend,
`[mine]` to use only yours.

## API

| Export | What it is |
|---|---|
| `detectModel(model)` | A `'provider/model'` string (split at the first `/`) or an AI SDK model object (`.provider`, cut at the first `.`, and `.modelId`) → `{ provider, modelId }`. A bare string has an empty provider; an unknown shape gives empty strings, so no rule matches. |
| `applyToolCompat(tools, model, rules)` | Applies every matching rule, in order, to a tool set and returns a new one. `execute` and `description` stay; `inputSchema` becomes a `jsonSchema(...)` that still validates with the tool's own schema. No rule matches → the same object comes back. A tool without a readable schema, or a rule that throws (other than `ToolSchemaError`), is passed through as far as it got. |
| `shapeToolDefinitions` | The same rules on the AI SDK's converted tool list, for a model chosen at call time (what `@gnldev/durable` uses per fallback candidate) |
| `chainToolCompat` | Both halves for a model chosen at call time: `shape` (per candidate) and `tools` whose validators read an invited `null` back through what that candidate was sent |
| `ToolSchemaError` | A rule's refusal (e.g. `strict: true` with an open object under OpenAI); it propagates instead of skipping the rule |
| `defaultRules` | `[openaiStrict, gemini, anthropic]`. Every rule whose `shouldApply` is true for the model runs, one after the other. |
| `openaiStrict` | The OpenAI rule, described below. Applies when the provider is in `OPENAI_STRICT_PROVIDERS` or the model id contains `openai` (a gateway such as `openrouter` with `openai/gpt-4o`). |
| `OPENAI_STRICT_PROVIDERS` | `ReadonlySet<string>`: `openai`, `openai-compatible`, `azure`, `groq`. |
| `gemini` | Applies when the provider contains `google` or the model id contains `gemini`. Removes `$schema` and `additionalProperties`, turns `oneOf` into `anyOf`, turns `type: [x, 'null']` into `type: x` + `nullable: true`, and moves string `format`/`pattern` into the description. |
| `anthropic` | Applies when the model id contains `claude`. Moves string `format`/`pattern` into the description and removes `$schema`. |
| `ToolSchemaRule` | The rule interface — add your own for a provider not covered here. `transform(schema, model, ctx)`: a rule that widens a node to accept `null` as "not supplied" calls `ctx.nullMeansAbsent(node)` |

Authors of a rule also get these:

| Export | What it is |
|---|---|
| `JsonSchema` | `Record<string, any>`: one JSON Schema node. |
| `ModelInfo` | `{ provider, modelId }`, what `shouldApply` and `transform` receive. |
| `ShapeContext` | The third argument of `transform`: `nullMeansAbsent(node)` and the tool's own `strict` flag. A rule that sees `ctx.strict === true` and would produce a schema OpenAI strict mode refuses should throw `ToolSchemaError`. |
| `walk(node, fn)` | Visits a node and every sub-schema under `properties`, `items`, `anyOf`, `oneOf`, `allOf`, `additionalProperties`, `$defs`, `definitions`; `fn` may change each node in place. |
| `stripStringFormats(node)` | On a string node: moves `format` (for `uri`, `email`, `uuid`, `date-time`, `date`, `time`, `duration`, `regex` and a few more) and `pattern` into the description, e.g. `(format: uri)`, and deletes them from the schema. |

A rule is `{ name, shouldApply(model), transform(schema, model, ctx?) }`. It must be pure. `transform` gets
a copy, may change it in place and must return the schema. A rule that throws an ordinary error is skipped
for that tool. A `ToolSchemaError` is not skipped: it propagates, prefixed with the tool's name.

Rules are ordinary objects, so a provider the default set does not know about is a rule you write
rather than a fork you maintain.

## What the model is told changes; what the tool accepts does not

The rules rewrite the schema **sent to the model**. The tool still validates with its own schema:
zod checks, `.default()` and `.transform()` run as they do without this package, so `execute` receives
the same value with compat on or off, and invalid input never reaches it. A tool given as `jsonSchema()`
without a `validate` stays unvalidated, as it was.

## One thing the OpenAI rule changes that you will see

OpenAI's strict mode has no notion of an optional property: every key of an object must be listed in
`required`. So the rule lists them all — and widens the ones that **were** optional to also accept
`null`, which is the only way strict mode can express "not supplied":

```
z.object({ to: z.string(), cc: z.string().optional() })
→  required: ["to", "cc"],  cc: { type: ["string", "null"] }
```

Without the second half the parameter is silently promoted to mandatory. Under `strict: true` the
model then has no way to leave it out; without strict, `required` is still what it is told the tool
wants. Keys that were genuinely required are left alone.

When the model takes up that offer and sends `cc: null`, the tool reads it as `cc` left out: a `null`
at a key your schema does not require, and does not allow to be `null`, is removed before your
validator runs. A field you declared `.nullable()` keeps its `null`; a `null` at a required key is
still an error. The reading comes from the rule's own record of the nodes it widened, read off the
schema that rule returned (a snapshot taken before any later rule runs), so it holds inside unions (a
`z.discriminatedUnion`, a `z.union` of objects, arrays of either), for a rule of your own that records
through `ctx.nullMeansAbsent`, and whatever the rules after it do — the gemini rule on an
OpenAI-compatible Gemini endpoint, or a rule of yours that rebuilds or clones nodes.

An object you declared **open** (`z.record`, `.catchall()`, `z.looseObject`) stays open; every other
object gets `additionalProperties: false`. OpenAI accepts an open object on any tool that does not set
`strict: true`. Under `strict: true` OpenAI refuses one, so the rule throws a `ToolSchemaError` before
the model is called: declare the keys with `z.object`, or drop `strict` from the tool.

An `enum` gets `null` added to its **values** too, and a `const` is wrapped in `anyOf` rather than
widened in place — in both cases changing only `type` would leave a node whose type admits `null`
while its value constraint forbids it, which nothing can satisfy.

## License

Apache-2.0 — see [LICENSE](./LICENSE).
