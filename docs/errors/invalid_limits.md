# invalid_limits

**HTTP 400**

## What happened

A request, or a call in code, gave a limit a value that is not a limit: a string (`"x"`, even `"9"`), an object,
`NaN`, `Infinity` (`1e400` in JSON), zero, a negative number, or a fraction where a count belongs. A number limit
(`maxCostUsd`, `maxTokens`, `maxConcurrency`) must be a finite number above 0; a count (`maxToolCalls`, an agent's
`maxSteps`, `loopDetection.maxRepeats`) must be a whole number above 0. Nothing was run and nothing was written: a
run that exists keeps its record exactly as it was, and a run that was to be born is not born.

A limits object that is not plain data is refused the same way. Plain means an object made by `{}`, `JSON.parse` or
`Object.create(null)`, whose properties are all its own data properties. These are refused:

- a class instance, or an object with any other prototype (`Object.create({ maxToolCalls: 2 })`), at any level:
  `limits`, `limits.loopDetection`, `limits.sideEffectDuplicates`, its `byClass`, each spec inside `byClass`, and its
  `default`;
- a getter or setter, own or inherited, in any of those objects;
- over REST, a `limits` that is not an object (a string, a number, an array), and a `limits` with an own `__proto__`
  or `constructor` key: neither is a limit.

In code the same refusal is a thrown `InvalidLimitsError` (`code: 'invalid_limits'`), from every entry that takes
limits: `createGnl`, `run()` / `stream()`, `runDurable` / `streamDurable`, `resumeRun`, `createAgentTool` (its
`limits` and its `maxSteps`) and `runNetwork`.

## Why

A value that is not a number cannot be compared: `Math.min(120, "x")` is `NaN`, and a `NaN` limit never trips, so a
run whose limit was lifted by one string would run without any. A limit the engine cannot state is a limit it
cannot hold, so it is refused where it enters instead of being carried into a run's record.

## What to do

Send a number: `{ "limits": { "maxTokens": 120 } }`, and build a limits object as plain data: a literal, `JSON.parse`,
`structuredClone` or a spread of one, not a class instance or an object with getters. To run without a limit, leave the field out. A request may
only tighten the limits the run was born with and the server's own bound; it cannot loosen them.
