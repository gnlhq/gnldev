// Generate an OpenAPI 3.1 schema from the createGnl agent + workflow registry (auto-docs).
import { LIMIT_ERROR_CODES, RUN_ERROR_CODES, REQUEST_ERROR_CODES } from '@gnldev/durable';

/**
 * `surfacePaths` are the path templates of the wire formats mounted through `createRestApi`'s `surfaces`
 * (`/agents/:name/chat`, …): every path the API serves is listed, so a reader or a generated client finds the
 * route `useChat` calls. Each is listed per agent as a POST with a generic body — a surface owns its own wire
 * format, and its body is not described here.
 */
export function buildOpenApi(agentNames: string[], workflowNames: string[] = [], title = 'gnl agents', surfacePaths: string[] = []): any {
  // ONE identity per call, and the spec says which two spellings it accepts. `required: ['runId']`
  // is gone rather than widened to a `oneOf`: a workKey-only request is valid, a runId-only request
  // is valid, and both together are refused — which `oneOf` can express but no generator renders
  // usefully. The prose carries it, the 400 enforces it.
  const runBody = {
    required: true,
    content: {
      'application/json': {
        schema: {
          type: 'object',
          description: 'Exactly one of `workKey` or `runId` is required.',
          properties: {
            workKey: {
              type: 'string',
              description:
                'Your name for this unit of work (the invoice being issued, tonight\'s reconciliation) — not for a conversation. The engine derives the run id from it and returns that id in X-Gnl-Run-Id. Sending the same workKey again retries the SAME job; a conversation is `threadId`, a separate field. Keep sensitive data out of it: a workKey is reflected in error details and shown in Studio.',
            },
            runId: { type: 'string', description: 'A raw run id you already hold (a resume, a fork, an id you stored). Mutually exclusive with workKey.' },
            prompt: { type: 'string' },
            messages: { type: 'array', items: { type: 'object' } },
            threadId: { type: 'string' },
            approvals: { type: 'object', additionalProperties: { type: 'boolean' } },
          },
        },
      },
    },
  };
  const failedResponse = {
    '500': {
      description: "The run's own work failed (a tool, a workflow step, a processor's bug), or the store refused its ending. The request was fine: sent again with the same runId, the run goes on from what it recorded",
      content: { 'application/json': { schema: { type: 'object', properties: { error: { type: 'string' }, code: { type: 'string', enum: [RUN_ERROR_CODES.RunFailed, REQUEST_ERROR_CODES.runEndingNotRecorded, REQUEST_ERROR_CODES.runLimitsUnreadable] }, resumable: { type: 'boolean' } } } } },
    },
  };
  const runResponse = {
    ...failedResponse,
    '200': {
      description: 'Durable run result',
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              ok: { type: 'boolean' },
              runId: { type: 'string' },
              text: { type: 'string' },
              finishReason: { type: 'string', description: "Why the model stopped: 'stop' when it ended its answer, 'length' when `text` was cut at its output limit" },
              interrupts: { type: 'array', items: { type: 'object' } },
            },
          },
        },
      },
    },
    // Decision #1: run-limit exceeded — the request is valid but couldn't be processed with the given
    // `limits`; deterministic (retry DOESN'T HELP), `limits` can be raised and resumed with the SAME runId (resumable:true).
    '422': {
      description: 'The run was stopped: it met a limit (continues with the same runId after the host raises it), or a processor blocked it (continues once the processor changed)',
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              error: { type: 'string' },
              code: { type: 'string', enum: [LIMIT_ERROR_CODES.runLimitExceeded, LIMIT_ERROR_CODES.toolLoopDetected, RUN_ERROR_CODES.ProcessorTripwire] },
              detail: { type: 'object' },
              resumable: { type: 'boolean' },
            },
          },
        },
      },
    },
  };

  const paths: Record<string, any> = {};
  // Documented as unauthenticated on purpose — see the route comments in index.ts. An orchestrator
  // reading this spec needs to know it can probe these without arranging a credential first.
  paths['/health'] = {
    get: {
      summary: 'Liveness — is the process alive? No storage access; unauthenticated',
      description: 'Point LIVENESS probes here. Deliberately independent of storage: a failing database must not cause a healthy process to be killed and restarted.',
      responses: { '200': { description: '{ status: "ok", uptimeSec }' } },
    },
  };
  paths['/ready'] = {
    get: {
      summary: 'Readiness — can it serve traffic? Touches storage; unauthenticated',
      description: 'Point READINESS/traffic probes here. Returns 503 when the journal is unreachable or does not answer within the probe budget, so the instance leaves the load balancer while staying alive to recover. The underlying error is never returned (it can carry connection details) — it goes to the logs.',
      responses: {
        '200': { description: '{ status: "ready" }' },
        '503': { description: '{ status: "unavailable", storage: "unreachable" }' },
      },
    },
  };
  paths['/agents'] = {
    get: { summary: 'List of registered agent metadata', responses: { '200': { description: 'AgentMeta list' } } },
  };
  for (const n of agentNames) {
    paths[`/agents/${n}/run`] = {
      post: { summary: `Run the '${n}' agent durably`, requestBody: runBody, responses: runResponse },
    };
    paths[`/agents/${n}/stream`] = {
      post: {
        summary: `Run the '${n}' agent durably + streaming (SSE)`,
        requestBody: runBody,
        responses: {
          '200': {
            description: 'SSE stream: text-delta/tool-call/tool-result/interrupt/done events',
            content: { 'text/event-stream': { schema: { type: 'string' } } },
          },
        },
      },
    };
    for (const template of surfacePaths) {
      paths[template.replace(':name', n)] = {
        post: {
          summary: `Run the '${n}' agent through the '${template}' wire format`,
          description: "Served by a `surfaces` entry; its request and response follow that wire format, not the REST `run` body.",
          requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } },
          responses: { '200': { description: "The surface's own response (usually a stream)" } },
        },
      };
    }
    paths[`/agents/${n}/resume`] = {
      post: {
        summary: `Resume the '${n}' agent with runId + approvals`,
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['runId'],
                properties: {
                  runId: { type: 'string' },
                  approvals: { type: 'object', additionalProperties: { type: 'boolean' } },
                },
              },
            },
          },
        },
        responses: runResponse,
      },
    };
  }
  if (workflowNames.length) {
    paths['/workflows'] = {
      get: { summary: 'List of registered workflows (name + steps)', responses: { '200': { description: 'WorkflowMeta list' } } },
    };
    const wfRunBody = {
      required: true,
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              runId: { type: 'string', description: 'A raw run id (optional; if given, the same id resumes). Mutually exclusive with workKey.' },
              workKey: { type: 'string', description: 'Your name for this unit of work; the engine derives the run id from it and returns it in X-Gnl-Run-Id.' },
              workScope: {
                type: 'string',
                enum: ['resource', 'org'],
                description:
                  "Which address the workKey is unique within. 'resource' (default) scopes the job to the resourceId that named it; 'org' scopes it to the installation — one job no matter who triggers it (a nightly reconciliation, a scheduled sweep). Choosing 'org' by mistake is the quiet mistake: two callers share one run.",
              },
              input: { description: 'Workflow input (workflow-specific)' },
            },
          },
        },
      },
    };
    const wfRunResponse = {
      ...failedResponse,
      '200': {
        description: 'WorkflowRunResult',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                ok: { type: 'boolean' },
                runId: { type: 'string' },
                output: { description: 'Workflow output (if completed)' },
                suspended: { type: 'boolean' },
                stepId: { type: 'string' },
                steps: { type: 'array', items: { type: 'object' } },
              },
            },
          },
        },
      },
    };
    for (const w of workflowNames) {
      paths[`/workflows/${w}/run`] = {
        post: { summary: `Run the '${w}' workflow durably (suspend/resume safe)`, requestBody: wfRunBody, responses: wfRunResponse },
      };
    }
  }

  paths['/runs/{id}'] = {
    get: {
      summary: "A run's journal timeline",
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      responses: { '200': { description: 'Journal entry list' } },
    },
  };
  // P0.3 documents the opt-in pagination/filter query params — with none given
  // the response is still the legacy RunSummary array (see createRestApi's GET /runs JSDoc).
  paths['/runs'] = {
    get: {
      summary: 'Run summaries — legacy array with no params, or a {items,nextCursor} page when ?limit/?cursor/?status/?agent is given',
      parameters: [
        { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 1000 } },
        // Opaque on purpose — see `Page<T>` in @gnldev/durable. It happens to be a row offset today
        // and is intended to become a `created_at`+`runId` key; a caller that computes one instead
        // of echoing `nextCursor` breaks on that change, and has no contract to stand on.
        {
          name: 'cursor',
          in: 'query',
          description: 'Opaque continuation token — pass back the `nextCursor` from the previous page verbatim. Do not parse or compute it.',
          schema: { type: 'string' },
        },
        { name: 'status', in: 'query', description: "By the run's own status: a failed run over a delegated run that waits is found with `failed`, the one that waits with `suspended`.", schema: { type: 'string', enum: ['completed', 'suspended', 'failed', 'running', 'canceled', 'pending'] } },
        { name: 'agent', in: 'query', schema: { type: 'string' } },
      ],
      responses: { '200': { description: "RunSummary list, or {items: RunSummary[], nextCursor?: string}. A run that ended reads its ending (completed, failed, canceled) also while a run it delegated waits: `waitingChildren` (absent when none does) says how many of those still wait, and each is in the `suspended` list under its own id." } },
    },
  };
  paths['/runs/{id}/cancel'] = {
    post: {
      summary: 'Durably cancel a run, in whichever process executes it; a run that had already ended is not changed',
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      responses: { '200': { description: "{ok:true, cancel:'delivered'|'recorded'} or, for a run that had already ended, {ok:true, cancel:'none', ended:'completed'|'failed'}" }, '404': { description: 'run not found / not visible in this scope' } },
    },
  };

  return { openapi: '3.1.0', info: { title, version: '0.0.0' }, paths };
}
