# @gnldev/processors

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

**Input/output processors** for `@gnldev/durable` agents: PII masking, moderation, tool filtering, safety.
Built-ins inherit durability — input processors run before `persistInput` (masking is journaled → doesn't
run again on resume).

> Install: `pnpm add @gnldev/processors` — or use it from a [repo clone](https://github.com/gnlhq/gnldev): `pnpm install && pnpm -r build`.

```bash
npm i @gnldev/processors   # peer: @gnldev/durable
```

Where they go: the `processors` option of `runDurable`, `streamDurable` and `createGnl` (there: for every
agent, and before the agent's own), and of one agent in `createGnl({ agents })`. The array runs in order.

```ts
import { runDurable } from '@gnldev/durable';
import { piiRedactor, moderationProcessor, toolFilter } from '@gnldev/processors';

await runDurable({
  runId: 'r1', journal, model, prompt: '...',
  processors: [
    piiRedactor(),                                    // mask email/phone/card
    moderationProcessor({ blocklist: ['...'] }),      // tripwire on blocked content
    toolFilter({ allow: ['searchPolicy', 'lookupOrder'] }), // restrict the tool set the model sees
  ],
});
```

## API

Every built-in below is a function that returns a `Processor`. An option name that is not in its table is
refused with the name it is closest to.

| Function | Hook it uses | What it does |
|---|---|---|
| `piiRedactor(opts?)` | input, output, tool result, tool error | Masks personal data. |
| `moderationProcessor({ blocklist, on? })` | input, output | Stops the run on a blocked term. |
| `promptInjectionDetector({ patterns? })` | input, tool result | Stops the run on an injection phrase in what the caller wrote; taints the run on one in a tool result. |
| `untrustedToolContent()` | tool result | Wraps a tool's output in a marked block. |
| `tokenLimiter({ maxInputTokens, ... })` | input | Cuts old turns to a token budget. |
| `tokenLimit({ maxTokens })` | input | `tokenLimiter` with its defaults. |
| `outputLimit({ maxChars })` | output | Cuts the answer to a length. |
| `toolFilter({ allow?, deny? })` | tools | Shows the model some of the tools. |
| `toolSearch({ embed, ... })` | tools | Shows the model the tools closest in meaning to the question. |

### `piiRedactor(opts?)`

| Option | Default | Meaning |
|---|---|---|
| `types` | all six: `email`, `phone`, `creditCard`, `ssn`, `ip`, `iban` | Which built-in types to mask. A name that is not one of them throws at construction. |
| `mask` | `` `[REDACTED_<TYPE>]` `` | `(type) => string`, the replacement text. |
| `on` | `'both'` | `'input'`, `'output'` or `'both'`. |
| `redactToolResults` | `false` | `true`, or `{ skipTools: string[] }`. See below. |
| `extraPatterns` | none | `PiiPattern[]`, see [Masking an identifier the built-ins cannot name](#masking-an-identifier-the-built-ins-cannot-name). |
| `validate` | `true` | Run the checksums (Luhn, mod-97 and a pattern's `test`). |

It masks `system`, `prompt` and the text of `messages` on input, and the answer `text` and `messages` on
output. It also reports what it masked (`recordProcessorReport`, name `pii-redactor`).

`piiRedactor({ redactToolResults: true })`
  also masks what a tool returned before it is journaled (off by default: tool output from an API,
  database or file is stored as-is unless you turn this on). A string is masked as text; an object or
  array is walked, so every string value and every key is masked while numbers stay numbers (the
  patterns are text patterns: `phone` would read an epoch-ms timestamp as a phone). A cyclic reference
  becomes `'[Circular]'`. A value the walk cannot finish (a throwing getter or `toJSON`) is **replaced by
  a `[REDACTED_TOOL_RESULT: …]` marker, never journaled raw**; `redactToolResults: { skipTools: ['name'] }`
  journals that tool's output as it returned. The audit report lists the paths it masked. The walk
  follows what the journal (superjson) stores: a boxed `new String(…)` is masked as text, a `Map`/`Set`
  is walked and kept, and binary data (`Buffer`, typed arrays) is replaced by a marker at its path. A
  tool that throws has its error masked too (the `processToolError` hook): the hook sees the text every
  consumer renders — `name: message` for an `Error`, JSON for a thrown object — and the journal, the
  thread, the model's next prompt and the stream all carry the masked text.

Tool-call arguments: `piiRedactor()` masks the `input` of every `tool-call` part in the messages it
  sees (thread memory, `response.messages`, and history passed in), walked like a tool result. The tool
  itself runs with the arguments the model wrote; the journal's model-step record keeps the raw step,
  as `result.steps` does.

### `piiTextRedactor(opts?) → (text: string) => string`

The same masking as `piiRedactor`, as a plain string function, for text that never passes
  through a processor at all. A `Processor` only sees `processInput`/`processOutput`/`processToolResult`; a
  run's failure message is written by `recordRunOutcome` in `@gnldev/durable` and no processor is consulted
  about it, yet it can carry user data (providers echo the offending input back when refusing). Wire it
  wherever that message is shipped onward — `@gnldev/otel`'s `redact` option is the case it was added for.
  Takes `types`, `mask`, `extraPatterns` and `validate` (no `on`, no `redactToolResults`) and shares
  `piiRedactor`'s defaults, on purpose: two copies of the defaults is how the redacted path and the
  un-redacted one drift apart.

### `moderationProcessor({ blocklist, on? })`

`blocklist` is required: a list of terms. Matching is a case-insensitive substring search. `on` is `'input'`,
`'output'` or `'both'` (default). On input it reads what the caller wrote (the prompt and the user messages);
on output, the model's final text. A hit throws `ProcessorTripwire` (the run stops) and writes a
`moderation` audit report.

### `promptInjectionDetector({ patterns? })` and `untrustedToolContent()`

`promptInjectionDetector` checks a list of regular expressions (default: a short English list plus one
Turkish phrase; pass `patterns` to replace it). It stops the run when what the caller wrote (prompt, user
messages) matches; a matching **tool result** taints the run instead (`markRunTainted`), so the side effect
after it is stopped under `limits.taintedSideEffects` `'block'` or `'suspend'` (`'suspend'`, the default, asks a
person; `'warn'` only records it). Mark a tool that reads the outside world `untrusted: true` for every result of it to
taint — that, not the regex list, is the defense.

`untrustedToolContent()` takes no options. It wraps every tool result in a `<untrusted-content-…>` block
with a random id (so the content cannot close the block) and a line telling the model to ignore
instructions inside it. A non-string result is turned into JSON first; one that cannot be serialized is left
as it was. It marks content for the model; it does not stop anything.

### `tokenLimiter(opts)`, `tokenLimit({ maxTokens })`, `outputLimit({ maxChars })`

| `tokenLimiter` option | Default | Meaning |
|---|---|---|
| `maxInputTokens` | required | Budget for `input.system` plus all messages. |
| `countTokens` | characters / 4, rounded up | `(text) => number`. Pass a real tokenizer for a tight budget. |
| `strategy` | `'trim-oldest'` | `'trim-oldest'` drops old turns; `'error'` throws `ProcessorTripwire` instead of trimming. |
| `keepSystem` | `true` | Never drop `role: 'system'` entries of `messages`. `input.system` is never trimmed either way. |

  - `tokenLimit({ maxTokens })` is `tokenLimiter({ maxInputTokens })`: one trim. It drops whole turns (a
    user message and everything up to the next one), oldest first, and never cuts the current turn — a
    model shown a tool result without its question, or a question without its result, answers from the
    part it has. When the current turn alone is over the limit, the run stops with a `ProcessorTripwire`.
  - `outputLimit({ maxChars })` cuts the answer `text` to `maxChars` characters and adds `…`. It changes
    `text` only, not `messages`.

### `toolFilter({ allow?, deny? })` and `toolSearch(opts)`

Both change the tool set the model **sees**. Neither blocks a tool that is called anyway: use `guard` for
that. `toolFilter` with `allow` shows only those tools (and ignores `deny`); with only `deny` it hides
those. The default design of GNL is that the model sees every tool and `guard` controls execution, so reach
for `toolFilter` for role-based visibility.

`toolSearch` is for a large tool set (dozens of tools), where showing all of them costs context and
hurts tool choice. It embeds the last user message and each tool's `name: description`, and keeps the best
matches.

| `toolSearch` option | Default | Meaning |
|---|---|---|
| `embed` | required | `(text) => Promise<number[]>`, for example the AI SDK's `embed`. |
| `topK` | `8` | How many tools to show, not counting `always`. Below 1 throws. |
| `always` | none | Tool names that are always shown and not scored. |
| `minScore` | none | Tools with cosine similarity below this are dropped even if they fit in `topK`. |

The chosen names are journaled (`ctx.step`), so a resume does not call `embed` again. If there are no more
than `topK` other tools, or no user text to search with, every tool is shown. It embeds one request per
tool on each run, so use a cached or cheap embedder.

### Writing your own

A `Processor` is `{ name, processInput?, processTools?, processOutput?, processToolResult?, processToolError?,
processInputStep?, processOutputStep?, resumeGate? }` (`name` must be unique and stable: it is part of a
journal key). Throw `ProcessorTripwire(message, processor, detail?)` to stop the run on purpose. A decision that
is not deterministic (a model-based moderation) goes through `ctx.step(name, fn)`, which journals it, so a
resume makes the same decision. `ctx.step` and `recordProcessorReport` come from the context the processor
is handed.

`processInput` runs twice over a run's life: on the first attempt it transforms and its result is journaled;
on a resume it is called again with `ctx.resume === true` as a gate, its return value is thrown away, and a
throw still stops the run. So a transform is not applied twice, and a blocking processor still blocks a run
that was suspended and then resumed. Set `resumeGate: false` only for a processor that cannot be called twice.

| Export | What it is | Who needs it |
|---|---|---|
| `Processor`, `ProcessorToolResult` (types) | The interface and the context `processToolResult` gets (`toolName`, `toolCallId`, `input`, `output`). Re-exported from `@gnldev/durable`. | Authors of a processor. |
| `ProcessorTripwire` (class) | Thrown to block. Has `processor` and `detail`. The doors answer it with `blocked_by_processor`. Re-exported from `@gnldev/durable`. | Authors of a processor. |
| `redactString(text, types, mask, extra?, validate?)` | Masks one string. | Authors of a processor that masks. |
| `redactMessages(messages, types, mask, extra?, validate?)` | Masks the text parts of a message list and returns a copy. It does not walk `tool-call` inputs or `tool-result` outputs. | The same. |
| `PII_PATTERNS`, `PII_VALIDATORS` | The built-in regular expression per type, and the checksum some types carry. Read them; do not change them (a change affects every redactor in the process). | Authors who want the built-in shapes. |
| `luhn(text)`, `ibanMod97(text)` | The card and IBAN checksums. | The same. |
| `PiiType`, `PiiPattern` (types) | The built-in type names; `{ name, pattern, mask?, test? }` for `extraPatterns`. | Anyone using `extraPatterns`. |
| `PiiRedactorOptions`, `ModerationOptions`, `ToolFilterOptions`, `TokenLimiterOptions`, `ToolSearchOptions` (types) | The option objects above. | Anyone wrapping the built-ins. |

There is nothing in this package that is plumbing only: the other GNL packages use `piiTextRedactor` only.

### Checksums: why any sixteen digits is not a card

Some identifiers carry their own check digit, so whether a match is real is arithmetic rather than a
guess. `creditCard` is validated with Luhn and `iban` with mod-97, and a match that fails its own
check is left alone:

| Text | Masked |
|---|---|
| `kart 4111 1111 1111 1111` | yes — Luhn holds |
| `siparis 1234567812345678` | **no** — same shape, not a card |
| `TR330006100519786457841326` | yes — mod-97 holds |
| one digit changed | **no** |

The trade is real: a card typed with a wrong digit fails Luhn and is then not masked. Pass
`validate: false` to mask on shape alone — blunter, corrupts more text, but cannot be talked out of
masking anything.

`phone` has no checksum to appeal to, so it is bounded by shape instead: 7–15 digits, and short
groups once a number is split. That replaced a pattern which counted *characters*, and so masked
`2024-01-15 10` out of a timestamp, the whole of `1.2.3 - 4.5.6`, and a run id — text corruption in
exactly the payload it most often runs over. It is checked against 24 written forms across a dozen
countries, and against non-PII text that has to survive — both directions, because a first attempt
verified against a set chosen *after* the rule was written passed while `+49 30 12345678`,
`+90 5321112233` and `0212 5551234` were going through unmasked.

A match that fails its checksum is **skipped, not consumed**. That matters: with a plain
`String.replace`, a candidate spanning `1234567890 555-123-4567` failed the digit count and took the
real number out of reach of every later pattern — a leak caused by the validator meant to prevent one.

### Masking an identifier the built-ins cannot name

National ids are a per-country long tail, so they are not shipped here — `extraPatterns` is how you
add your own, with the same checksum power the built-ins have:

```ts
import { piiRedactor } from '@gnldev/processors';

piiRedactor({
  extraPatterns: [
    { name: 'mrn', pattern: /\bMRN-\d{6}\b/g },
    // `test` is where the identifier's own checksum goes, so a custom pattern is as precise as a built-in.
    { name: 'tckn', pattern: /\b\d{11}\b/g, mask: '[TCKN]', test: (v) => v[10] === String(
      ([...v.slice(0, 10)].reduce((n, d) => n + Number(d), 0)) % 10) },
  ],
});
```

They run **before** the built-ins, and that ordering is load-bearing: `phone` would otherwise reach an
11-digit national id first and mask it under the wrong name — which would also make the audit report
say the wrong type. Custom names appear in `recordProcessorReport` alongside the built-in ones, and
the counts come off the same call that performs the redaction, so the report cannot describe a masking
that did not run. A pattern without the `g` flag gets it added, rather than quietly masking only the
first occurrence.

A name in `types` with no pattern behind it is **refused at construction** instead of masking nothing
in silence; `piiTextRedactor` takes the same options.

## How it works
The processor pipeline is passed to `runDurable`/`createGnl` config. Pure transforms (masking) are
deterministic; non-deterministic ones are journaled via `ctx.step` → same result on replay. When a
tripwire fires, the run stops.

### When a processor throws

A `processOutput` (or `processOutputStep`) that throws fails the run, on every door: the run is recorded `failed` with the
processor's error, `text` and every other promise about the run's end reject with it, and a stream ends with it. The
model's text is returned nowhere, is saved to no thread, and reaches no parent agent, network, channel or A2A peer.
Only a stream's live parts, which left before the turn ended, and the run's own record hold it.

A `processInput` that throws fails the run the same way, before the model is asked.

Tell a block from a bug by the error: a processor that means to block throws `ProcessorTripwire` (`err.name ===
'ProcessorTripwire'`, with `err.processor` and `err.detail`; the run's record keeps the name). The doors answer it with
`blocked_by_processor` (HTTP 422, not retryable; see `docs/errors`). Anything else is the processor's own failure:
`run_failed` (HTTP 500, retryable).

Running the same `runId` again does not ask the model again: its recorded answer is read back and the processors run on
it again. A decision a processor journaled with `ctx.step` stays as it was made; a repaired processor's answer completes
the run. `ProcessorRetry` (feedback for another try) is honored by `runDurable` only: a streamed turn has been seen, so
`streamDurable`, `gnl.run` and `gnl.stream` fail with it. A retry that is not honored, or that ran out
(`RetryExhaustedByProcessorError`), is a refusal of the answer: `blocked_by_processor` too.

### What an output processor covers

A processor's `processOutput` sees the finished turn once, as `{ text, messages }`. What it returns is what the run
answers with, on every door: `text` of `runDurable`, `streamDurable`, `gnl.run`, `gnl.stream` and `gnl.follow`,
`response.messages` (and `responseMessages`, and `output` when it is the answer's text) of the first two, the thread,
a sub-agent's answer to its parent, REST `/run`, channels, A2A, and the answer of a chat rebuilt after a page reload
(`readUIMessages`).

It does not cover what the model wrote on the way there: `steps`, `content` and a structured `output`, the run's record
and event log (Studio's run view, the earlier steps of a rebuilt chat), and **the live parts of a stream**
(`fullStream`, `textStream`, REST `/stream`, AG-UI, chat): they leave before the turn has ended. Where a client must
never see the raw text, answer with `gnl.run` or `/run`, not with a stream. Text the model writes before a call that
waits for a person is not a finished output: no output processor has run on it yet.

## Limitations — an honest warning

`moderationProcessor`, `promptInjectionDetector` and `piiRedactor` use **naive substring/regex matching**,
and `untrustedToolContent` only marks text. This means they:

- **Are easily bypassed** — by adding whitespace/punctuation, typos, unicode homoglyphs, paraphrasing,
  encoding (base64, etc.), or another language.
- **Are NOT a real security/compliance boundary** — prompt-injection defense is still an unsolved problem
  in LLM safety; PII regexes don't guarantee GDPR/HIPAA/PCI-DSS-level detection.
- **Are designed as a first line of defense / noise-reduction layer.** For a critical flow (payment, data
  deletion, external authorization), don't use these as the ONLY protection mechanism — combine them with
  additional layers like a model-based judge, human approval, or least-privilege design.

For details, see the JSDoc on the relevant functions (`src/moderation.ts`, `src/safety.ts`, `src/pii.ts`,
`src/redact.ts`).

## License

Apache-2.0 — see [LICENSE](./LICENSE).
