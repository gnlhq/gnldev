# showcase

A self-verifying showcase that runs the packages **like a real consumer** (through the workspace links, which point at each package's built `dist`). **No API key required** (deterministic mock model).

## Run
```bash
# build the packages first (the workspace links point to dist)
pnpm -r build   # from the repository root

pnpm install
pnpm demo      # prints each feature in order with ✓/✗; recreates gnl-demo.db each run; ends with: === N/N features ✓ (all passed) ===
pnpm studio    # http://localhost:4321 → time-travel + fork + approval queue (visual); run `pnpm demo` first, it writes the database
pnpm bench     # the overhead of the durable layer: plain generateText vs runDurable (in memory, SQLite) vs replay
pnpm bundle    # esbuild size of the core, gzipped (the figure the repository README quotes)
```

## What it proves
Every line is a real feature + assertion: at-most-once side effects (charge→crash→resume), PII redaction, schema working memory + tool, RAG + reranker, MCP client+server dedup, multi-agent handoff, suspend/resume, evented workflow (waitFor), durable queue, event bus with CAS ack marking, cross-network A2A, cross-run cache, evals (scoreRun + dataset), OTEL trace waterfall + cost, time-travel + fork, studio.

The `pnpm demo` output = proof that the packages work together **as installed, in a real consumer**.
