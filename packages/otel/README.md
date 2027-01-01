# @gnldev/otel

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

Converts the journal into a real **OpenTelemetry trace** and sends it to a SpanExporter (or an OTLP endpoint). Deterministic span ids → **idempotent**; since it's produced post-hoc from the journal, it stays complete even after a crash and consistent across replays = **crash-proof, idempotent observability** — exporting the same run twice produces the same trace rather than a duplicate. A second entry, `@gnldev/otel/live`, emits spans and a running cost while calls are actually running; it is separate, and it is not idempotent (see [Live or export](#live-or-export-which-one)).

## When to use it

- You already run an OpenTelemetry backend or collector (Langfuse, Honeycomb, Datadog, Jaeger, Tempo, Braintrust, …) and want a GNL run to show up there as a trace.
- You want the run's token counts, cost, status and tool statuses next to your other traces.
- You want a counter feed (runs, tokens, cost, latency buckets) for a metrics backend (`@gnldev/otel/metrics`).

## When you do not need it

- You only want to look at runs: Studio reads the journal directly, and `GET /runs` lists them. No OTel backend is needed.
- You want to know what one run cost: `getRunCost(journal, runId)` in `@gnldev/durable` returns it as data.
- You want to measure answer quality: that is `@gnldev/evals` (see its README), not a trace.

## Live or export: which one?

| | `exportRun` / `exportRunToOtlp` (package root) | `liveObservability` (`@gnldev/otel/live`) |
|---|---|---|
| When it runs | After the fact, from the journal, for a run you name | While the model and tool calls execute |
| Crash | Complete: the journal holds what happened | Child spans are sent as each call ends, but the root span is sent only when you call `flush(runId)`: a run killed before that has children and no root |
| Exported twice | The same trace (ids come from the run id), not a duplicate | Each run emits once; a replay emits nothing, because the wrappers sit below the journal |
| Time in the spans | The journal's write times | Real wall-clock time of each call |
| Cost while running | No | Yes: `onCost` after every model call |
| Setup | One call per run, when it ends | Wrap the arguments of `runDurable` / `streamDurable` with `instrument` |

Pick `exportRun` unless you need `onCost` or real call durations while the run is in progress. Nothing here writes to the journal.

> Install: `pnpm add @gnldev/otel` — or use it from a [repo clone](https://github.com/gnlhq/gnldev): `pnpm install && pnpm -r build`.

```bash
npm i @gnldev/otel   # peer: @gnldev/durable  ·  optional peers: @opentelemetry/exporter-trace-otlp-http (for `endpoint` on exportRun / liveObservability), ai (for `/live`)
```

```ts
import { exportRun } from '@gnldev/otel';

// Send a run to an OTLP collector (Jaeger/Tempo/Honeycomb…).
const { traceId, spans } = await exportRun(journal, 'order-123', {
  endpoint: 'http://localhost:4318/v1/traces',
  serviceName: 'support-desk',
});

// Test: pass a ready-made InMemorySpanExporter → getFinishedSpans().
```

## API
- `exportRun(reader, runId, opts?) → { traceId, spans, exporter }` — `spans` is the entry count plus the root. It throws for a run with no journal entries and no recorded outcome (a mistyped id, another organization's journal, a swept run) instead of exporting an empty trace as `completed`. Without `exporter` and `endpoint`, it uses an `InMemorySpanExporter`, so a test can read `getFinishedSpans()`; with `endpoint` it builds an OTLP-HTTP exporter and needs the optional `@opentelemetry/exporter-trace-otlp-http`. It never shuts the exporter down; the caller owns it.
  - `opts`: `exporter?` (ready-made SpanExporter) · `endpoint?` (OTLP-HTTP, set up lazily) · `serviceName?` (default `'gnl'`) · `resourceAttributes?` · `pricing?` (price table for `gnl.cost_usd`) · `modelId?` (used when the journal has no model id) · `redact?`
  - Spans: one root `agent.run` (`gnl.run_id`, token counts, `gnl.cost_usd`, `gnl.model_calls`, `gnl.tool_calls`, `gnl.status`) and one child per journal entry: `llm.generate` (`gen_ai.*`) or `tool.execute` (`gnl.tool.status`).

The root span says how the **run** ended, by the status every run list reads (`gnl.status`): `completed` is OK, `failed` is ERROR, and `running`, `suspended`, `canceled` and `pending` are UNSET. A tool call that failed keeps ERROR on its own span and does not change the root's: the model may have answered around it. A run that waits for a person to say whether a call's effect happened reads `running`, with `gnl.waiting_for: 'outcome'`.

### `redact` — the one free-text value a span carries

Spans from this package hold model ids, finish reasons, token counts and tool statuses; prompts, responses and tool results are never read. The single exception is a **failed run's error message**, which travels as `gnl.error` and as the root span's status message.

That message is not always your own text — a provider refusing a request commonly echoes the offending input back inside it. And a processor chain does not cover this path: `piiRedactor` hooks `processInput`/`processOutput`/`processToolResult`, while a run's verdict is written by `recordRunOutcome` in `@gnldev/durable`, which no processor sees. So with the redactor installed, the address still reaches your collector — which for a hosted backend is a third party.

It stays raw by default, because the message is the main debugging value a trace carries and this package cannot know whether `endpoint` is your own collector. One line turns it on, sharing `piiRedactor`'s defaults:

```ts
import { exportRun } from '@gnldev/otel';
import { piiTextRedactor } from '@gnldev/processors';

await exportRun(journal, 'order-123', {
  endpoint: 'http://localhost:4318/v1/traces',
  redact: piiTextRedactor(),
});
```

A redactor that throws or returns a non-string **drops** the message rather than falling back to the raw text — the run is still exported as failed, only the reason is withheld.

## How it works
Each model/tool journal entry maps to a span; trace/span ids are derived from runId+seq (deterministic) → exporting the same run again produces the same trace. Cost/token span attributes are added via `getRunCost`.

`serviceName` and `resourceAttributes` become the resource of every span (what a backend groups by); `serviceName` wins over a `service.name` in `resourceAttributes`. `serviceResourceAttributes(opts, extra?)` returns that attribute object and `serviceResource(opts)` the same as an OpenTelemetry SDK `Resource`, for code that builds its own tracer provider.

**Two exporters, two trace ids.** `exportRun` and `exportRunToOtlp` derive their ids from different prefixes (`traceIdFor` and `otlpTraceId`), so one run exported through both appears as two traces. The SDK path names the run attribute `gnl.run_id`, the zero-dependency path `gnl.run.id`. Use one of them per backend.

## Zero-dependency OTLP/HTTP JSON exporter (`exportRunToOtlp` / `toOtlpJson`)

The `exportRun` above uses `@opentelemetry/sdk-trace-base` (a dependency of this package, installed for you). Alongside it there is also a smaller alternative that **doesn't need any OTel SDK** — it manually converts `packages/durable`'s `toTraceSpans` output into an OTLP/HTTP JSON body and POSTs it with plain `fetch` (~8KB footprint: just `node:crypto` + the global `fetch`).

```ts
import { exportRunToOtlp, toOtlpJson } from '@gnldev/otel';
import { toTraceSpans } from '@gnldev/durable';

// Send a run directly to an OTLP/HTTP collector.
const { traceId, spans, ok, status } = await exportRunToOtlp(journal, 'order-123', {
  endpoint: process.env.OTLP_ENDPOINT!, // e.g. 'http://localhost:4318/v1/traces'
  headers: process.env.OTLP_HEADERS ? JSON.parse(process.env.OTLP_HEADERS) : undefined,
  serviceName: 'support-desk',
});

// Network-free testing / custom delivery: a PURE function.
const spans2 = await toTraceSpans(journal, 'order-123');
const payload = toOtlpJson(spans2, { runId: 'order-123', serviceName: 'support-desk' });
```

### API
The zero-dependency path puts less on the trace than `exportRun`. Its root span `agent.run` has only `gnl.run.id`: no status, no cost and no error message. Its child spans carry `gnl.run.id`, `gnl.kind`, token counts, the model and finish reason, and `gnl.tool.status`. If you need the run's ending or its cost in the backend, use `exportRun`.

- `toOtlpJson(spans: TraceSpan[], opts) → OtlpPayload` — PURE, no network. `opts`: `runId` (required) · `serviceName?` · `resourceAttributes?` · `now?` (fallback timestamp for entries without a `ts`, for test determinism).
- `exportRunToOtlp(journal, runId, opts) → { traceId, spans, ok, status }` — `toTraceSpans` + `toOtlpJson` + `fetch(POST)`. `opts`: `endpoint` (required) · `headers?` · `serviceName?` · `resourceAttributes?` · `now?` · `retry?` (`{ attempts?, backoffMs?, retryOn? }`: off unless given; by default 3 attempts in all, waits `500 * 2^n` ms, and only a network error, 408, 429 or 5xx is tried again; a `Retry-After` on a 429 is honoured up to 30 s) · `timeoutMs?` (per attempt, default 30 000). It does not follow redirects (a redirect fails the call, so the key and the trace never go to another host), and it does not throw on a 4xx/5xx: read `ok` and `status`.
- `otlpTraceId(runId)` / `otlpSpanId(runId, seq | 'root')` — deterministic id generators (idempotent export).

### Presets (`otlpPresets`)

A preset is a pure function that returns the `ExportRunToOtlpOptions` (`endpoint`, `headers`, `serviceName`, `resourceAttributes`) for one backend. Nothing is sent until you call `exportRunToOtlp`.

```ts
import { exportRunToOtlp, langfuse, honeycomb, collector } from '@gnldev/otel';
import type { JournalReader } from '@gnldev/durable';

declare const journal: JournalReader;

await exportRunToOtlp(journal, 'order-123', langfuse({ publicKey: 'pk-lf-…', secretKey: 'sk-lf-…', region: 'eu' }));
await exportRunToOtlp(journal, 'order-123', { ...honeycomb({ apiKey: process.env.HONEYCOMB_API_KEY! }), retry: {} });
await exportRunToOtlp(journal, 'order-123', collector({ baseUrl: 'http://localhost:4318' })); // appends /v1/traces
```

| Preset | Options | Default endpoint |
|---|---|---|
| `langfuse` | `publicKey`, `secretKey`, `region?` (`'eu'` default, `'us'`), `baseUrl?` (self-hosted) | `https://cloud.langfuse.com/api/public/otel/v1/traces` (`us.cloud.langfuse.com` for `'us'`) |
| `braintrust` | `apiKey`, `project` | `https://api.braintrust.dev/otel/v1/traces` |
| `honeycomb` | `apiKey`, `dataset?` (classic accounts) | `https://api.honeycomb.io/v1/traces` |
| `datadogAgent` | `host?` (`localhost`), `port?` (`4318`) | `http://<host>:<port>/v1/traces` (the Agent's OTLP receiver must be on) |
| `collector` | `baseUrl`, `headers?` | `<baseUrl>/v1/traces` |
| `apiKeyOtlp` | `endpoint` (required), `apiKey`, `project?`, `projectHeader?` (`x-project`) | none: any collector that takes an `x-api-key` header |

Every preset also takes `endpoint`, `serviceName` and `resourceAttributes` to override. A `baseUrl` with a query or fragment is refused. `otlpPresets` holds all six under one name (`otlpPresets.langfuse(...)`).

### Connecting to your own endpoint (Langfuse / Datadog / Jaeger / Honeycomb …)

This package **never sends to a server of ours** — the `endpoint` is always supplied by the caller, opt-in. How this relates to the "no telemetry" principle: gnl sends data nowhere by default; the OTLP exporter only runs when `endpoint` is explicitly given, and that data always goes to the CALLER's own chosen collector/backend.

```bash
# Local OTel Collector / Jaeger (OTLP/HTTP ingest, usually port 4318)
OTLP_ENDPOINT=http://localhost:4318/v1/traces

# Langfuse (OTLP ingest endpoint; project public/secret key in the Basic Auth header)
OTLP_ENDPOINT=https://cloud.langfuse.com/api/public/otel/v1/traces
OTLP_HEADERS='{"authorization":"Basic <base64(public_key:secret_key)>"}'

# Datadog Agent (if the OTLP receiver is enabled, usually 4318)
OTLP_ENDPOINT=http://localhost:4318/v1/traces
OTLP_HEADERS='{"dd-api-key":"<DATADOG_API_KEY>"}'

# Honeycomb
OTLP_ENDPOINT=https://api.honeycomb.io/v1/traces
OTLP_HEADERS='{"x-honeycomb-team":"<HONEYCOMB_API_KEY>"}'
```

Spans carry `gen_ai.*` semantic convention fields (`gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.request.model`) — most LLM-observability backends recognize these automatically.

## Live spans and cost (`@gnldev/otel/live`)

`liveObservability(opts)` wraps the model and the tools of a call so that a span and a running cost are emitted while it runs. It works at the `runDurable` / `streamDurable` level: you wrap the arguments. The wrappers sit below the journal, so a replayed step (a journal hit) emits nothing, and nothing is written to the journal.

```ts
import { liveObservability } from '@gnldev/otel/live';
import { InMemoryJournal, runDurable } from '@gnldev/durable';
import type { LanguageModel } from 'ai';

declare const model: LanguageModel;

const live = liveObservability({
  endpoint: 'http://localhost:4318/v1/traces',
  serviceName: 'support-desk',
  onCost: (c) => { if (c.costUsd > 5) console.warn('run is expensive', c.costUsd); },
});

const journal = new InMemoryJournal();
await runDurable(live.instrument({ runId: 'order-123', journal, model, prompt: 'hello' }));
await live.flush('order-123'); // close that run's root span
```

- `instrument(args)` returns the same arguments with `model` and `tools` wrapped. `args` needs `runId`. With `sampleRate` below 1, a run is left unwrapped with that probability.
- `flush(runId?)` closes one run's root span, or all of them with no argument, and flushes the exporter. **Call `flush(runId)` when each run ends:** every run holds a root span in memory until then. `maxPendingRuns` is a last-resort cap: past it, the oldest root is closed. `pendingRuns()` tells how many are open.
- `cost()` returns the running total (`inputTokens`, `outputTokens`, `cachedTokens`, `totalTokens`, `modelCalls`, `toolCalls`, `costUsd`) over every run this instance saw. It is the total of the whole instance, not of one run. `onCost` gets it after each model call.
- `shutdown()` shuts the provider down; `exporter` is the exporter in use (an `InMemorySpanExporter` when neither `exporter` nor `endpoint` is given).
- Options (`LiveObservabilityOptions`): `exporter`, `endpoint`, `pricing` (default `DEFAULT_PRICING`), `serviceName`, `resourceAttributes`, `sampleRate`, `onCost`, `maxPendingRuns`. Cost is 0 for a model id the price table does not know.
- Spans: root `agent.run` (`gnl.run_id`), `llm.generate` per model call, `tool.execute` per tool call (ERROR when the tool throws). The live root has no status: it ends when you flush.

## Metrics (`@gnldev/otel/metrics`)

`toOtlpMetricsJson(journal, { startTime, ... })` reads the store's running totals and returns an OTLP/HTTP JSON metrics body. You POST it yourself (for example to `<collector>/v1/metrics`). It has no SDK dependency, and this entry point does not load the trace SDK (the package root does).

```ts
import { toOtlpMetricsJson, nextEpoch, type MetricsEpoch } from '@gnldev/otel/metrics';
import { readCounter, METRICS_ALL_KEY } from '@gnldev/durable';
import type { Journal } from '@gnldev/durable';

declare const journal: Journal;
let epoch: MetricsEpoch | undefined; // keep it between exports (memory, a file, your own store)

export async function pushMetrics(): Promise<void> {
  const runs = (await readCounter(journal, METRICS_ALL_KEY))?.runs ?? 0;
  epoch = nextEpoch(epoch, runs, Date.now());
  const payload = await toOtlpMetricsJson(journal, { startTime: epoch.startTime, serviceName: 'support-desk' });
  await fetch('http://localhost:4318/v1/metrics', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
}
```

- It sends cumulative counters from the all-time totals only: `gnl.runs`, `gnl.tokens`, `gnl.model_steps`, `gnl.tool_calls`, `gnl.cost.usd` (dollars) and the histogram `gnl.run.duration` (ms; bounds 1 s, 5 s, 15 s, 60 s). It always returns a payload, with zeros for a journal that has run nothing.
- `startTime` is required: when these counters started accumulating. A start time that moves on every export looks like a counter reset to the collector. `nextEpoch(prev, total, now)` decides it: it keeps the epoch while the total grows or holds, and starts a new one when the total falls (after a rebuild of the counters).
- Other options: `serviceName`, `resourceAttributes`, `now`, `orgId`. A journal scoped to an organization (`withOrg`) carries its organization, and it is put on the resource as `gnl.org.id`; passing a different `orgId` throws.
- Types: `ToOtlpMetricsOptions`, `MetricsEpoch`, `OtlpMetricsPayload`, `OtlpMetric`, and (from `/metrics` only) `OtlpNumberDataPoint`, `OtlpHistogramDataPoint`.

## Every export

| Export | Entry | Who needs it |
|---|---|---|
| `exportRun`, `ExportRunOptions`, `ExportRunResult` | `.` | Apps: one run → an OTel trace through the SDK |
| `exportRunToOtlp`, `ExportRunToOtlpOptions`, `ExportRunToOtlpResult`, `OtlpRetryOptions` | `.` | Apps: one run → OTLP/HTTP with no SDK |
| `langfuse`, `braintrust`, `honeycomb`, `datadogAgent`, `collector`, `apiKeyOtlp`, `otlpPresets` | `.` | Apps: ready-made options for a backend |
| `toOtlpJson`, `ToOtlpJsonOptions`, `OtlpPayload`, `OtlpSpan`, `OtlpKeyValue`, `OtlpAttributeValue` | `.` | Anyone who delivers the body themselves, or tests without a network |
| `otlpTraceId`, `otlpSpanId` | `.` | Anyone who needs the ids of the zero-dependency path (to link to a trace) |
| `traceIdFor`, `spanIdFor` | `.` | The same, for the SDK path (`exportRun`) |
| `mapEntry(entry)` | `.` | Authors of another exporter: a journal entry → span name and `gen_ai.*` attributes |
| `serviceResourceAttributes`, `serviceResource`, `ServiceResourceOptions` | `.` | Anyone building their own tracer provider |
| `liveObservability`, `LiveObservability`, `LiveObservabilityOptions`, `LiveCost`, `LiveInstrumentArgs` | `./live` | Apps that want live spans or `onCost` |
| `toOtlpMetricsJson`, `nextEpoch`, `ToOtlpMetricsOptions`, `MetricsEpoch`, `OtlpMetricsPayload`, `OtlpMetric` | `./metrics` (and `.`) | Apps that feed a metrics backend |

## License

Apache-2.0 — see [LICENSE](./LICENSE).
