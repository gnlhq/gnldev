# @gnldev/semantic-qualify

> Part of [GNL](https://github.com/gnlhq/gnldev), a full agent framework for TypeScript — works with the rest of it, or on its own.

The exam a judge closure must sit before `@gnldev/durable` will run it.

## When to use it

Use it when you turn on the semantic judge in `@gnldev/durable` (`sideEffectDuplicates.semantic.judge`).
That option needs a certificate, and this package is the only thing that issues one. You run it from a
terminal or a CI job, not from your app. You paste the resulting `gnl-judge-cert.json` into config as
`semantic.judge.qualification`. Re-run it when you change the judge model or when GNL changes the judge
prompt version: the runtime refuses a certificate made for another model or prompt version, and one older
than 180 days.

## When you do not need it

- You do not use the semantic judge (`sideEffectDuplicates.semantic.judge`). The hash, claim, confirm and
  critical layers of duplicate protection in `@gnldev/durable` need no certificate.
- You want to test an agent, a prompt or a tool. This exam measures one thing only: can a model tell "same
  job, written differently" from "different job that looks alike". For agent quality use `@gnldev/evals`.
- You want to score the judge on live traffic. The exam stamps fixture performance; live
  `precision@suspend` in Studio is the field number.

## Why this exists

GNL's semantic gate can ask a model one question — *"do these two records name the same real-world
thing?"* — when its deterministic rules cannot settle a pair. That question is only worth asking if
the model can answer it. On identical fixtures with the identical prompt we measured **one model at
43% paraphrase recall and another at 100%**. A judge nobody measured is a layer that looks installed
and is not, so the runtime refuses an uncertified closure at config time. This package is where the
certificate comes from.

## Install and use

```sh
pnpm add -D @gnldev/semantic-qualify
```

It depends on `@gnldev/durable` (for the judge prompt and the bars). The `gnl-semantic-qualify` command
comes with the package.

```sh
npx gnl-semantic-qualify --judge ./my-judge.mjs --model your-judge-model
```

Your judge module default-exports the same closure the runtime calls (or exports it under the name
`complete`) — transport only, since the prompt belongs to the framework:

```js
// my-judge.mjs
export default async ({ system, user }) => (await callYourModel(system, user)).text;
```

**Give that call a timeout.** Without one a hung request never returns and the bench cannot tell you
so: it sits there, the progress counter does not move, and "the model is slow" looks exactly like
"the model is gone". Measured while writing this page — a judge with no timeout ran 14 minutes and
completed zero pairs; the same judge with one finished 20 pairs in 20 seconds. On a CI gate, which
is what the paragraph above recommends, the difference is a job that fails in minutes versus one
that burns its whole budget.

```js
// my-judge.mjs — the same closure, with the one line that makes a stall visible
export default async ({ system, user }) => {
  const res = await fetch(MY_ENDPOINT, {
    signal: AbortSignal.timeout(90_000),   // ← a stalled request aborts instead of waiting forever
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${MY_KEY}` },
    body: JSON.stringify({ model: MY_MODEL, temperature: 0, max_tokens: 200,
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
  });
  if (!res.ok) throw new Error(`judge HTTP ${res.status}`);
  return (await res.json()).choices?.[0]?.message?.content ?? '';
};
```

The bench counts a throw as an `error` and keeps going, so one dead request costs one pair rather
than the whole run.

**One more thing the transport decides: WHERE the model puts its answer.** A reasoning model that
writes its thinking into `content` produces text the parser cannot read, and every pair lands in
`unparsed` — the report says so in its first line, because that is a format failure, not a
judgement one. Models that keep reasoning in a separate field (`reasoning_content`) parse cleanly.
Check one raw reply before concluding a model is bad at the task.

Output is a table plus `gnl-judge-cert.json`, which you paste into config as
`semantic.judge.qualification`. The exit code is the verdict (`0` pass, `1` fail, `2` usage error),
so the exam works as a CI gate: a model swap that quietly degrades the judge fails the build instead
of shipping a layer that no longer protects anything.

```
judge: your-judge-model   prompt: v1   fixtures: 946bdc7ebee3fa34 (300 pairs)

  dup-exact        100%  (75/75)
  dup-paraphrase    61%  (46/75)
  near-miss         67%  (50/75)
  unrelated        100%  (75/75)

  paraphrase recall   61.3%   over 75 pairs   (required >= 70%)
  near-miss false alarm 33.3%   over 75 pairs   (allowed <= 5%)

  FAILED — paraphrase recall 0.613 < required 0.7; near-miss false alarms 0.333 > allowed 0.05
```

A failing run prints the pairs it got wrong, so the result is diagnosable rather than just a verdict.

### Options

| flag | meaning |
|---|---|
| `--judge <path>` | module exporting the closure (required) |
| `--model <id>` | the id you will declare in config; the certificate is bound to it (required) |
| `--fixtures a.json,b.json` | your own pairs instead of the published sets |
| `--out <path>` | certificate path (default `gnl-judge-cert.json`) |
| `--concurrency <n>` | pairs in flight (default 4) |
| `--limit <n>` | judge only n pairs, taken evenly across the labels (for a quick trial). The certificate is stamped with the set actually judged, and under 20 pairs (five per label) the run reports but cannot pass |

The published fixtures are two files of 300 pairs each (`pairs-calibration.json`, `pairs-holdout.json`),
75 pairs per label. The default run judges all 600 pairs. With a judge that takes seconds per call, use
`--limit 20` for a quick trial; it cannot issue a certificate below 20.

A missing `--judge` or `--model`, a module without a closure, or a bad `--limit` exits with `2`. A
failing run writes no certificate.

## The bars, and where they come from

`paraphraseRecall >= 0.70` and `nearMissFp <= 0.05`, over at least 5 pairs each
(`JUDGE_MIN_PAIRS`), all imported from `@gnldev/durable` so the bench scores against the exact numbers
the runtime enforces — one contract, not two copies that drift. The certificate carries the counts
(`paraphrasePairs`, `nearMissAnswered`, `nearMissPairs`), and the runtime refuses one that does not show
the floor was met. `nearMissFp` is over every near-miss pair put (`nearMissPairs`), answered or not — an
unanswered pair raises no question at runtime, so that is the rate operators see — while
`nearMissAnswered` is the coverage floor: under 5 answers, the bar was never exercised and no
certificate is issued.

Recall is measured on **paraphrase pairs only**. Crediting `dup-exact` would let a judge that merely
recognises identical strings pass an exam about rewordings, and the deterministic layers already
catch those. The false-alarm bar is the harsher one on purpose: a question storm trains operators to
approve everything, which is how a real duplicate gets approved too.

An unparsed answer is **never credited**. At runtime it degrades to today's behavior, so scoring it
as a correct "different" would flatter a judge for staying silent.

## Your own fixtures

```json
{ "v": 1, "pairs": [
  { "id": "d1-dp-01", "toolName": "createOrder", "a": "Samsung 42 inch TV", "b": "SMSNG TV42",
    "label": "dup-paraphrase" }
]}
```

Labels: `dup-exact` and `dup-paraphrase` mean the same job; `near-miss` and `unrelated` mean
different jobs. `near-miss` is where the value lives — pairs that LOOK alike and are not (neighbouring
SKUs, sibling companies, adjacent sizes) are what separate a usable judge from a plausible one.

## Before you certify a judge: check you need one

Measured on 144 turns of natural conversation through the real engine, the judge was called twelve
times and asked nothing, because a competent tool model canonicalises identity for you — "one more of
that television" arrives as `sku: "TV-42"`, byte-identical to the earlier call, and the exact-hash
layer catches it long before a judge is consulted.

A judge earns its cost where the model passes text through as written: ticket subjects, customer and
company names, free-text descriptions. If your identity fields are codes the model normalises, read
`scan.grayCalls` in Studio first — a number near zero means the exam is not worth sitting yet.

## API

You normally use the command. The package also exports what the command is built from, for a test or
a CI script of your own:

| Export | What it does |
|---|---|
| `qualifyJudge(opts)` | Runs the exam and returns a `QualifyReport`. `opts`: `complete` (the closure), `judgeModelId`, `fixtures` (absolute paths; default the two published sets), `concurrency` (default 4), `limit`, `onProgress(done, total)`, `now` (the certificate's `passedAt`, for tests). An unknown option name throws. The report has `passed`, `failureReasons`, `byLabel`, `paraphraseRecall`, `nearMissFp`, `unparsed`, `errors`, `misses` and, only when it passed, `cert`. |
| `formatReport(report)` | The text the command prints. |
| `defaultFixturePaths()` | Absolute paths of the two published fixture files. |
| `loadFixtures(paths)` | Reads fixture files; throws on a file without a `pairs` array or a pair missing `id`, `toolName`, `a`, `b` or `label`. |
| `sampleEvenly(pairs, limit?)` | The pairs `--limit` keeps: round-robin across labels, in file order. |
| `fixtureSetIdOf(pairs)` | A 16-character hash of the pairs' content (not their order); stamped into the certificate. |
| `FixturePair`, `QualifyOptions`, `QualifyReport` | The types of the above. |

```ts
import { qualifyJudge, formatReport } from '@gnldev/semantic-qualify';
import { writeFileSync } from 'node:fs';

const report = await qualifyJudge({
  judgeModelId: 'my-judge-model',
  complete: async ({ system, user }) => callMyModel(system, user),
});
console.log(formatReport(report));
if (report.cert) writeFileSync('gnl-judge-cert.json', JSON.stringify(report.cert, null, 2));

declare function callMyModel(system: string, user: string): Promise<string>;
```

## Honest limits

These belong next to the number they qualify:

- **The fixtures are synthetic.** They measure whether a judge can tell "same job, written
  differently" from "different job that looks alike". They cannot tell you how often either shape
  occurs in your system — live `precision@suspend` in Studio is the only answer to that, and it stays
  the release gate.
- **Twin brains — measured, not assumed.** The published pairs were generated by a model, so a judge
  from that same family might have found the phrasing easier. An open-weights model from an unrelated
  family sat the same exam and scored 93% recall / 4% false alarms, landing between the two
  same-family judges: if the advantage exists it is small. Still read a passing score as a floor on
  capability, not a promise of field accuracy.
- **A published held-out set is not held out.** The certificate stamps exam performance. Use
  `--fixtures` with your own domain pairs to measure something unseen.
- **The framework cannot verify the numbers were honestly measured** — it enforces that a
  certificate exists, matches your model and prompt version, and clears the bars. Skipping the exam
  is not an oversight you can fall into; it is an explicit declaration, and the journal records it.
