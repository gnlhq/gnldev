-- Written by packages/upgrade-tests/generate/0.18.0-r3.mjs --backend postgres. Do not edit.
SET check_function_bodies = false;
CREATE FUNCTION public.gnl_owner_unplace() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     IF NEW.value IS DISTINCT FROM OLD.value AND NEW.owner IS NOT DISTINCT FROM OLD.owner THEN NEW.owner := NULL; END IF;
     RETURN NEW;
   END $$;

CREATE FUNCTION public.gnl_run_unplace() RETURNS trigger
    LANGUAGE plpgsql
    AS $_$
   BEGIN
     IF TG_OP = 'UPDATE' AND NEW.value IS NOT DISTINCT FROM OLD.value THEN RETURN NULL; END IF;
     -- The table of the schema that fired it, not the writer's search_path (a data-only restore runs with an empty one).
     -- Unconditional: under REPEATABLE READ a writer that waited on the relations step still sees the run
     -- as unplaced; 'WHERE resource_id IS NOT NULL' matched nothing in that snapshot and left the step's
     -- placement standing under the old person. Updating the row it cannot see changed makes Postgres
     -- refuse the write (40001) instead — surfaced, retried by its caller.
     EXECUTE format('UPDATE %I.gnl_runs SET resource_id = NULL, thread_id = NULL WHERE run_id = $1', TG_TABLE_SCHEMA)
       USING left(NEW.key, length(NEW.key) - 6);
     RETURN NULL;
   END $_$;

CREATE FUNCTION public.gnl_work_ready_rank(p_set text, p_ns text, p_now bigint, p_step double precision) RETURNS double precision
    LANGUAGE sql
    AS $$
  SELECT GREATEST(COALESCE((SELECT rnk FROM gnl_work_ready WHERE rset = p_set AND not_before <= p_now AND hold IS NULL ORDER BY rnk, seq LIMIT 1), 0), COALESCE((SELECT rnk FROM gnl_work_ready WHERE rset = p_set AND ns = p_ns ORDER BY rnk DESC LIMIT 1), 0) + p_step) $$;

CREATE TABLE public.gnl_cache (
    key text NOT NULL,
    value text NOT NULL,
    expires_at bigint
);

CREATE TABLE public.gnl_counters (
    key text NOT NULL,
    field text NOT NULL,
    value double precision NOT NULL
);

CREATE TABLE public.gnl_message_batches (
    thread_id text NOT NULL,
    batch_key text NOT NULL,
    seq_from integer NOT NULL,
    seq_to integer NOT NULL,
    ts bigint NOT NULL
);

CREATE TABLE public.gnl_messages (
    thread_id text NOT NULL,
    seq integer NOT NULL,
    role text NOT NULL,
    text text,
    embedding text,
    metadata text,
    ts bigint NOT NULL,
    message text NOT NULL
);

CREATE TABLE public.gnl_meta (
    k text NOT NULL,
    v text NOT NULL
);

CREATE TABLE public.gnl_observations (
    thread_id text NOT NULL,
    obs text NOT NULL
);

CREATE SEQUENCE public.gnl_run_journal_ord
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

CREATE TABLE public.gnl_run_journal (
    key text NOT NULL,
    run_id text,
    kind text,
    suspended boolean DEFAULT false NOT NULL,
    value text NOT NULL,
    created_at bigint NOT NULL,
    owner text,
    ord bigint DEFAULT nextval('public.gnl_run_journal_ord'::regclass) NOT NULL
);

CREATE TABLE public.gnl_runs (
    run_id text NOT NULL,
    model_steps integer DEFAULT 0 NOT NULL,
    tool_calls integer DEFAULT 0 NOT NULL,
    suspended_count integer DEFAULT 0 NOT NULL,
    outcome text,
    status text NOT NULL,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    thread_id text,
    resource_id text
);

CREATE TABLE public.gnl_threads (
    id text NOT NULL,
    resource_id text NOT NULL,
    title text,
    parent_thread_id text,
    metadata text,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    deleted_at bigint
);

CREATE TABLE public.gnl_vectors (
    id text NOT NULL,
    text text NOT NULL,
    embedding text NOT NULL,
    metadata text,
    namespace text,
    created_at bigint NOT NULL,
    doc text,
    owner text,
    shared boolean
);

CREATE TABLE public.gnl_work_kv (
    key text NOT NULL,
    value text NOT NULL
);

CREATE SEQUENCE public.gnl_work_log_ord
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

CREATE TABLE public.gnl_work_log (
    ns text NOT NULL,
    id text NOT NULL,
    payload text NOT NULL,
    ts bigint NOT NULL,
    seq bigint DEFAULT 0 NOT NULL,
    ord bigint DEFAULT nextval('public.gnl_work_log_ord'::regclass) NOT NULL
);

CREATE TABLE public.gnl_work_ready (
    rset text NOT NULL,
    id text NOT NULL,
    ns text NOT NULL,
    kind text NOT NULL,
    not_before bigint NOT NULL,
    rnk double precision NOT NULL,
    seq bigint NOT NULL,
    hold text,
    hproc text,
    hat bigint,
    httl bigint
);

CREATE TABLE public.gnl_work_ready_lane (
    rset text NOT NULL,
    ns text NOT NULL
);

CREATE SEQUENCE public.gnl_work_ready_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.gnl_work_ready_seq_seq OWNED BY public.gnl_work_ready.seq;

CREATE TABLE public.gnl_work_seq (
    ns text NOT NULL,
    seq bigint NOT NULL
);

CREATE TABLE public.gnl_working_memory (
    scope_id text NOT NULL,
    data text NOT NULL,
    updated_at bigint NOT NULL
);

ALTER TABLE ONLY public.gnl_work_ready ALTER COLUMN seq SET DEFAULT nextval('public.gnl_work_ready_seq_seq'::regclass);

INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#14', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#14', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#14', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#14', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#14', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#14', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#14', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#14', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#14', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#14', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#14', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#14', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#14', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#14', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#4', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#4', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#4', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#4', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#4', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#4', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#4', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#7', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#7', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#7', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#7', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#7', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#7', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#7', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#13', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#13', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#13', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#13', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#13', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#13', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#13', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__usage__', 'costUsd', 0);
INSERT INTO public.gnl_counters VALUES ('__usage__', 'runs', 6);
INSERT INTO public.gnl_counters VALUES ('__usage__', 'tokens', 180);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#3', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#3', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#3', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#3', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#3', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#3', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#3', 'toolCalls', 1);

INSERT INTO public.gnl_meta VALUES ('schema_version', '1');

INSERT INTO public.gnl_run_journal VALUES ('d1:model:0', 'd1', 'model', false, '{"json":{"content":[{"type":"tool-call","toolCallId":"c-0.gnl-3h0f097r-0-0","toolName":"charge","input":"{}"}],"finishReason":{"unified":"tool-calls","raw":"tool-calls"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225600014, NULL, 6);
INSERT INTO public.gnl_run_journal VALUES ('d1:proc:__gnl_model_claim:0', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225600016,"reqHash":"d9faff5233e72c41"}}', 1794225600013, NULL, 5);
INSERT INTO public.gnl_run_journal VALUES ('d1:tool:c-0.gnl-3h0f097r-0-0', 'd1', 'tool', false, '{"json":{"status":"succeeded","output":{"ok":1},"argsHash":"44136fa355b3678a","toolName":"charge","idempotencyKey":"d1:c-0.gnl-3h0f097r-0-0","resolvedToolCallIds":["c-0.gnl-3h0f097r-0-0"],"resolvedBy":[{"runId":"d1","toolCallId":"c-0.gnl-3h0f097r-0-0"}],"_v":2}}', 1794225600018, NULL, 7);
INSERT INTO public.gnl_run_journal VALUES ('d1:proc:dup-charge-44136fa355b3678a', NULL, NULL, false, '{"json":{"firstToolCallId":"c-0.gnl-3h0f097r-0-0","firstRunId":"d1","at":1794798361678}}', 1794225600020, NULL, 8);
INSERT INTO public.gnl_run_journal VALUES ('d1:model:1', 'd1', 'model', false, '{"json":{"content":[{"type":"text","text":"done"}],"finishReason":{"unified":"stop","raw":"stop"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225600025, NULL, 11);
INSERT INTO public.gnl_run_journal VALUES ('d1:proc:__gnl_model_claim:1', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225600027,"reqHash":"1a87a6bfaec503b2"}}', 1794225600024, NULL, 10);
INSERT INTO public.gnl_run_journal VALUES ('d1:usage-counted', NULL, NULL, false, '{"json":true}', 1794225600029, NULL, 12);
INSERT INTO public.gnl_run_journal VALUES ('d1:outcome', NULL, NULL, false, '{"json":{"status":"completed","at":1794798361707,"attempt":1794798361610}}', 1794225600007, NULL, 3);
INSERT INTO public.gnl_run_journal VALUES ('d1:m1:input', NULL, NULL, false, '{"json":{"at":1794225600044,"prompt":"go","messages":null,"system":null,"ownerKind":"unknown","hash":"4667fec31fa17e94","origin":"host","_v":2},"meta":{"values":{"messages":["undefined"],"system":["undefined"]},"v":1}}', 1794225600039, NULL, 16);
INSERT INTO public.gnl_run_journal VALUES ('d1:m1:model:0', 'd1:m1', 'model', false, '{"json":{"content":[{"type":"tool-call","toolCallId":"c-0.gnl-mq38kdt4-0-0","toolName":"charge","input":"{}"}],"finishReason":{"unified":"tool-calls","raw":"tool-calls"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225600049, NULL, 20);
INSERT INTO public.gnl_run_journal VALUES ('d1:m1:proc:__gnl_model_claim:0', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225600051,"reqHash":"d9faff5233e72c41"}}', 1794225600048, NULL, 19);
INSERT INTO public.gnl_run_journal VALUES ('d1:m1:tool:c-0.gnl-mq38kdt4-0-0', 'd1:m1', 'tool', false, '{"json":{"status":"succeeded","output":{"ok":1},"argsHash":"44136fa355b3678a","toolName":"charge","idempotencyKey":"d1:m1:c-0.gnl-mq38kdt4-0-0","resolvedToolCallIds":["c-0.gnl-mq38kdt4-0-0"],"resolvedBy":[{"runId":"d1:m1","toolCallId":"c-0.gnl-mq38kdt4-0-0"}],"_v":2}}', 1794225600053, NULL, 21);
INSERT INTO public.gnl_run_journal VALUES ('d1:m1:proc:dup-charge-44136fa355b3678a', NULL, NULL, false, '{"json":{"firstToolCallId":"c-0.gnl-mq38kdt4-0-0","firstRunId":"d1:m1","at":1794798361746}}', 1794225600055, NULL, 22);
INSERT INTO public.gnl_run_journal VALUES ('d1:m1:model:1', 'd1:m1', 'model', false, '{"json":{"content":[{"type":"text","text":"done"}],"finishReason":{"unified":"stop","raw":"stop"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225600060, NULL, 25);
INSERT INTO public.gnl_run_journal VALUES ('d1:m1:proc:__gnl_model_claim:1', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225600062,"reqHash":"1a87a6bfaec503b2"}}', 1794225600059, NULL, 24);
INSERT INTO public.gnl_run_journal VALUES ('d1:m1:usage-counted', NULL, NULL, false, '{"json":true}', 1794225600064, NULL, 26);
INSERT INTO public.gnl_run_journal VALUES ('d1:m1:outcome', NULL, NULL, false, '{"json":{"status":"completed","at":1794798361766,"attempt":1794798361723}}', 1794225600042, NULL, 17);
INSERT INTO public.gnl_run_journal VALUES ('d1:m1:s1:input', NULL, NULL, false, '{"json":{"at":1794225600079,"prompt":"go","messages":null,"system":null,"ownerKind":"unknown","hash":"4667fec31fa17e94","origin":"host","_v":2},"meta":{"values":{"messages":["undefined"],"system":["undefined"]},"v":1}}', 1794225600074, NULL, 30);
INSERT INTO public.gnl_run_journal VALUES ('d1:m1:s1:model:0', 'd1:m1:s1', 'model', false, '{"json":{"content":[{"type":"tool-call","toolCallId":"c-0.gnl-2jz988aj-0-0","toolName":"charge","input":"{}"}],"finishReason":{"unified":"tool-calls","raw":"tool-calls"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225600084, NULL, 34);
INSERT INTO public.gnl_run_journal VALUES ('d1:m1:s1:proc:__gnl_model_claim:0', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225600086,"reqHash":"d9faff5233e72c41"}}', 1794225600083, NULL, 33);
INSERT INTO public.gnl_run_journal VALUES ('d1:m1:s1:tool:c-0.gnl-2jz988aj-0-0', 'd1:m1:s1', 'tool', false, '{"json":{"status":"succeeded","output":{"ok":1},"argsHash":"44136fa355b3678a","toolName":"charge","idempotencyKey":"d1:m1:s1:c-0.gnl-2jz988aj-0-0","resolvedToolCallIds":["c-0.gnl-2jz988aj-0-0"],"resolvedBy":[{"runId":"d1:m1:s1","toolCallId":"c-0.gnl-2jz988aj-0-0"}],"_v":2}}', 1794225600088, NULL, 35);
INSERT INTO public.gnl_run_journal VALUES ('d1:m1:s1:proc:dup-charge-44136fa355b3678a', NULL, NULL, false, '{"json":{"firstToolCallId":"c-0.gnl-2jz988aj-0-0","firstRunId":"d1:m1:s1","at":1794798361802}}', 1794225600090, NULL, 36);
INSERT INTO public.gnl_run_journal VALUES ('d1:m1:s1:model:1', 'd1:m1:s1', 'model', false, '{"json":{"content":[{"type":"text","text":"done"}],"finishReason":{"unified":"stop","raw":"stop"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225600095, NULL, 39);
INSERT INTO public.gnl_run_journal VALUES ('d1:m1:s1:proc:__gnl_model_claim:1', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225600097,"reqHash":"1a87a6bfaec503b2"}}', 1794225600094, NULL, 38);
INSERT INTO public.gnl_run_journal VALUES ('d1:m1:s1:usage-counted', NULL, NULL, false, '{"json":true}', 1794225600099, NULL, 40);
INSERT INTO public.gnl_run_journal VALUES ('d1:m1:s1:outcome', NULL, NULL, false, '{"json":{"status":"completed","at":1794798361820,"attempt":1794798361780}}', 1794225600077, NULL, 31);
INSERT INTO public.gnl_run_journal VALUES ('a1:input', NULL, NULL, false, '{"json":{"at":1794225600114,"prompt":"go","messages":null,"system":null,"ownerKind":"unknown","hash":"4667fec31fa17e94","origin":"host","_v":2},"meta":{"values":{"messages":["undefined"],"system":["undefined"]},"v":1}}', 1794225600109, NULL, 44);
INSERT INTO public.gnl_run_journal VALUES ('a1:outcome', NULL, NULL, false, '{"json":{"status":"completed","at":1794798361878,"attempt":1794798361833}}', 1794225600112, NULL, 45);
INSERT INTO public.gnl_run_journal VALUES ('a1:model:0', 'a1', 'model', false, '{"json":{"content":[{"type":"tool-call","toolCallId":"c-0.gnl-645y6psi-0-0","toolName":"charge","input":"{}"}],"finishReason":{"unified":"tool-calls","raw":"tool-calls"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225600119, NULL, 48);
INSERT INTO public.gnl_run_journal VALUES ('a1:proc:__gnl_model_claim:0', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225600121,"reqHash":"d9faff5233e72c41"}}', 1794225600118, NULL, 47);
INSERT INTO public.gnl_run_journal VALUES ('a1:tool:c-0.gnl-645y6psi-0-0', 'a1', 'tool', false, '{"json":{"status":"succeeded","output":{"ok":1},"argsHash":"44136fa355b3678a","toolName":"charge","idempotencyKey":"a1:c-0.gnl-645y6psi-0-0","resolvedToolCallIds":["c-0.gnl-645y6psi-0-0"],"resolvedBy":[{"runId":"a1","toolCallId":"c-0.gnl-645y6psi-0-0"}],"_v":2}}', 1794225600123, NULL, 49);
INSERT INTO public.gnl_run_journal VALUES ('a1:proc:dup-charge-44136fa355b3678a', NULL, NULL, false, '{"json":{"firstToolCallId":"c-0.gnl-645y6psi-0-0","firstRunId":"a1","at":1794798361858}}', 1794225600125, NULL, 50);
INSERT INTO public.gnl_run_journal VALUES ('a1:m1:input', NULL, NULL, false, '{"json":{"at":1794225600149,"prompt":"go","messages":null,"system":null,"ownerKind":"unknown","hash":"4667fec31fa17e94","origin":"host","_v":2},"meta":{"values":{"messages":["undefined"],"system":["undefined"]},"v":1}}', 1794225600144, NULL, 58);
INSERT INTO public.gnl_run_journal VALUES ('a1:m1:model:1', 'a1:m1', 'model', false, '{"json":{"content":[{"type":"text","text":"done"}],"finishReason":{"unified":"stop","raw":"stop"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225600165, NULL, 67);
INSERT INTO public.gnl_run_journal VALUES ('a1:m1:proc:__gnl_model_claim:1', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225600167,"reqHash":"1a87a6bfaec503b2"}}', 1794225600164, NULL, 66);
INSERT INTO public.gnl_run_journal VALUES ('a1:m1:usage-counted', NULL, NULL, false, '{"json":true}', 1794225600169, NULL, 68);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__done:a1:m1', NULL, NULL, false, '{"json":{"at":1794225600170}}', 1794225600171, NULL, 69);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__run:a1:m1', NULL, NULL, false, '{"json":{"runId":"a1:m1","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225600149,"durationMs":16,"finalizedAt":1794798361926}}', 1794225600172, NULL, 70);
INSERT INTO public.gnl_run_journal VALUES ('a1:m1:outcome', NULL, NULL, false, '{"json":{"status":"completed","at":1794798361929,"attempt":1794798361891}}', 1794225600147, NULL, 59);
INSERT INTO public.gnl_run_journal VALUES ('e1:model:0', 'e1', 'model', false, '{"json":{"content":[{"type":"tool-call","toolCallId":"c-0.gnl-3h1lm3z1-0-0","toolName":"charge","input":"{}"}],"finishReason":{"unified":"tool-calls","raw":"tool-calls"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225600189, NULL, 76);
INSERT INTO public.gnl_run_journal VALUES ('e1:proc:__gnl_model_claim:0', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225600191,"reqHash":"d9faff5233e72c41"}}', 1794225600188, NULL, 75);
INSERT INTO public.gnl_run_journal VALUES ('e1:tool:c-0.gnl-3h1lm3z1-0-0', 'e1', 'tool', false, '{"json":{"status":"succeeded","output":{"ok":1},"argsHash":"44136fa355b3678a","toolName":"charge","idempotencyKey":"e1:c-0.gnl-3h1lm3z1-0-0","resolvedToolCallIds":["c-0.gnl-3h1lm3z1-0-0"],"resolvedBy":[{"runId":"e1","toolCallId":"c-0.gnl-3h1lm3z1-0-0"}],"_v":2}}', 1794225600193, NULL, 77);
INSERT INTO public.gnl_run_journal VALUES ('e1:proc:dup-charge-44136fa355b3678a', NULL, NULL, false, '{"json":{"firstToolCallId":"c-0.gnl-3h1lm3z1-0-0","firstRunId":"e1","at":1794798361962}}', 1794225600195, NULL, 78);
INSERT INTO public.gnl_run_journal VALUES ('a1:model:1', 'a1', 'model', false, '{"json":{"content":[{"type":"text","text":"done"}],"finishReason":{"unified":"stop","raw":"stop"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225600130, NULL, 53);
INSERT INTO public.gnl_run_journal VALUES ('a1:proc:__gnl_model_claim:1', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225600132,"reqHash":"1a87a6bfaec503b2"}}', 1794225600129, NULL, 52);
INSERT INTO public.gnl_run_journal VALUES ('a1:usage-counted', NULL, NULL, false, '{"json":true}', 1794225600134, NULL, 54);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__done:a1', NULL, NULL, false, '{"json":{"at":1794225600135}}', 1794225600136, NULL, 55);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__run:a1', NULL, NULL, false, '{"json":{"runId":"a1","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225600114,"durationMs":16,"finalizedAt":1794798361875}}', 1794225600137, NULL, 56);
INSERT INTO public.gnl_run_journal VALUES ('a1:m1:model:0', 'a1:m1', 'model', false, '{"json":{"content":[{"type":"tool-call","toolCallId":"c-0.gnl-474bxcfs-0-0","toolName":"charge","input":"{}"}],"finishReason":{"unified":"tool-calls","raw":"tool-calls"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225600154, NULL, 62);
INSERT INTO public.gnl_run_journal VALUES ('a1:m1:proc:__gnl_model_claim:0', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225600156,"reqHash":"d9faff5233e72c41"}}', 1794225600153, NULL, 61);
INSERT INTO public.gnl_run_journal VALUES ('a1:m1:tool:c-0.gnl-474bxcfs-0-0', 'a1:m1', 'tool', false, '{"json":{"status":"succeeded","output":{"ok":1},"argsHash":"44136fa355b3678a","toolName":"charge","idempotencyKey":"a1:m1:c-0.gnl-474bxcfs-0-0","resolvedToolCallIds":["c-0.gnl-474bxcfs-0-0"],"resolvedBy":[{"runId":"a1:m1","toolCallId":"c-0.gnl-474bxcfs-0-0"}],"_v":2}}', 1794225600158, NULL, 63);
INSERT INTO public.gnl_run_journal VALUES ('a1:m1:proc:dup-charge-44136fa355b3678a', NULL, NULL, false, '{"json":{"firstToolCallId":"c-0.gnl-474bxcfs-0-0","firstRunId":"a1:m1","at":1794798361913}}', 1794225600160, NULL, 64);
INSERT INTO public.gnl_run_journal VALUES ('e1:input', NULL, NULL, false, '{"json":{"at":1794225600184,"prompt":"go","messages":null,"system":null,"ownerKind":"unknown","hash":"4667fec31fa17e94","origin":"host","_v":2},"meta":{"values":{"messages":["undefined"],"system":["undefined"]},"v":1}}', 1794225600179, NULL, 72);
INSERT INTO public.gnl_run_journal VALUES ('e1:model:1', 'e1', 'model', false, '{"json":{"content":[{"type":"text","text":"done"}],"finishReason":{"unified":"stop","raw":"stop"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225600200, NULL, 81);
INSERT INTO public.gnl_run_journal VALUES ('e1:proc:__gnl_model_claim:1', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225600202,"reqHash":"1a87a6bfaec503b2"}}', 1794225600199, NULL, 80);
INSERT INTO public.gnl_run_journal VALUES ('e1:usage-counted', NULL, NULL, false, '{"json":true}', 1794225600204, NULL, 82);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__done:e1', NULL, NULL, false, '{"json":{"at":1794225600205}}', 1794225600206, NULL, 83);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__run:e1', NULL, NULL, false, '{"json":{"runId":"e1","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225600184,"durationMs":16,"finalizedAt":1794798361977}}', 1794225600207, NULL, 84);
INSERT INTO public.gnl_run_journal VALUES ('e1:outcome', NULL, NULL, false, '{"json":{"status":"completed","at":1794798361982,"attempt":1794798361941}}', 1794225600182, NULL, 73);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__run:d1:m1', NULL, NULL, false, '{"json":{"runId":"d1:m1","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225600044,"durationMs":16,"finalizedAt":1794798361762}}', 1794225600001, NULL, 85);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__run:d1:m1:s1', NULL, NULL, false, '{"json":{"runId":"d1:m1:s1","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225600079,"durationMs":16,"finalizedAt":1794798361816}}', 1794225600002, NULL, 86);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__done:d1:m1', NULL, NULL, false, '{"json":{"at":1794225600065}}', 1794225600003, NULL, 87);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__done:d1:m1:s1', NULL, NULL, false, '{"json":{"at":1794225600100}}', 1794225600004, NULL, 88);

INSERT INTO public.gnl_runs VALUES ('d1:m1', 2, 1, 0, NULL, 'completed', 1794225600040, 1794225600069, NULL, '');
INSERT INTO public.gnl_runs VALUES ('d1:m1:s1', 2, 1, 0, NULL, 'completed', 1794225600075, 1794225600104, NULL, '');
INSERT INTO public.gnl_runs VALUES ('a1', 2, 1, 0, NULL, 'completed', 1794225600110, 1794225600139, NULL, '');
INSERT INTO public.gnl_runs VALUES ('a1:m1', 2, 1, 0, NULL, 'completed', 1794225600145, 1794225600174, NULL, '');
INSERT INTO public.gnl_runs VALUES ('e1', 2, 1, 0, NULL, 'completed', 1794225600180, 1794225600209, NULL, '');
INSERT INTO public.gnl_runs VALUES ('d1', 2, 1, 0, NULL, 'completed', 1794225600005, 1794225600005, NULL, NULL);

SELECT pg_catalog.setval('public.gnl_run_journal_ord', 88, true);

SELECT pg_catalog.setval('public.gnl_work_log_ord', 1, false);

SELECT pg_catalog.setval('public.gnl_work_ready_seq_seq', 1, false);

ALTER TABLE ONLY public.gnl_cache
    ADD CONSTRAINT gnl_cache_pkey PRIMARY KEY (key);

ALTER TABLE ONLY public.gnl_counters
    ADD CONSTRAINT gnl_counters_pkey PRIMARY KEY (key, field);

ALTER TABLE ONLY public.gnl_message_batches
    ADD CONSTRAINT gnl_message_batches_pkey PRIMARY KEY (thread_id, batch_key);

ALTER TABLE ONLY public.gnl_messages
    ADD CONSTRAINT gnl_messages_pkey PRIMARY KEY (thread_id, seq);

ALTER TABLE ONLY public.gnl_meta
    ADD CONSTRAINT gnl_meta_pkey PRIMARY KEY (k);

ALTER TABLE ONLY public.gnl_observations
    ADD CONSTRAINT gnl_observations_pkey PRIMARY KEY (thread_id);

ALTER TABLE ONLY public.gnl_run_journal
    ADD CONSTRAINT gnl_run_journal_pkey PRIMARY KEY (key);

ALTER TABLE ONLY public.gnl_runs
    ADD CONSTRAINT gnl_runs_pkey PRIMARY KEY (run_id);

ALTER TABLE ONLY public.gnl_threads
    ADD CONSTRAINT gnl_threads_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.gnl_vectors
    ADD CONSTRAINT gnl_vectors_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.gnl_work_kv
    ADD CONSTRAINT gnl_work_kv_pkey PRIMARY KEY (key);

ALTER TABLE ONLY public.gnl_work_log
    ADD CONSTRAINT gnl_work_log_pkey PRIMARY KEY (ns, id);

ALTER TABLE ONLY public.gnl_work_ready_lane
    ADD CONSTRAINT gnl_work_ready_lane_pkey PRIMARY KEY (rset, ns);

ALTER TABLE ONLY public.gnl_work_ready
    ADD CONSTRAINT gnl_work_ready_pkey PRIMARY KEY (rset, id);

ALTER TABLE ONLY public.gnl_work_seq
    ADD CONSTRAINT gnl_work_seq_pkey PRIMARY KEY (ns);

ALTER TABLE ONLY public.gnl_working_memory
    ADD CONSTRAINT gnl_working_memory_pkey PRIMARY KEY (scope_id);

CREATE INDEX gnl_run_journal_owner ON public.gnl_run_journal USING btree (owner, key) WHERE (key ~~ '%thread:%:owner'::text);

CREATE INDEX gnl_run_journal_run ON public.gnl_run_journal USING btree (run_id, created_at);

CREATE INDEX gnl_runs_created ON public.gnl_runs USING btree (created_at, run_id);

CREATE INDEX gnl_runs_open ON public.gnl_runs USING btree (created_at, run_id) WHERE (status <> 'completed'::text);

CREATE INDEX gnl_runs_resource ON public.gnl_runs USING btree (resource_id, created_at, run_id);

CREATE INDEX gnl_runs_status ON public.gnl_runs USING btree (status, created_at, run_id) WHERE (status <> 'completed'::text);

CREATE INDEX gnl_runs_thread ON public.gnl_runs USING btree (thread_id, created_at, run_id);

CREATE INDEX gnl_runs_updated ON public.gnl_runs USING btree (updated_at);

CREATE INDEX gnl_threads_res ON public.gnl_threads USING btree (resource_id, updated_at);

CREATE INDEX gnl_vectors_doc ON public.gnl_vectors USING btree (doc);

CREATE INDEX gnl_work_log_ns ON public.gnl_work_log USING btree (ns, ts);

CREATE INDEX gnl_work_log_seq ON public.gnl_work_log USING btree (ns, seq, ts, id);

CREATE INDEX gnl_work_ready_held ON public.gnl_work_ready USING btree (rset, hold);

CREATE INDEX gnl_work_ready_id ON public.gnl_work_ready USING btree (id);

CREATE INDEX gnl_work_ready_ns ON public.gnl_work_ready USING btree (rset, ns, rnk);

CREATE INDEX gnl_work_ready_take ON public.gnl_work_ready USING btree (rset, rnk, seq) WHERE (hold IS NULL);

CREATE TRIGGER gnl_owner_unplace BEFORE UPDATE ON public.gnl_run_journal FOR EACH ROW WHEN ((old.owner IS NOT NULL)) EXECUTE FUNCTION public.gnl_owner_unplace();

CREATE TRIGGER gnl_run_unplace AFTER INSERT OR UPDATE OF value ON public.gnl_run_journal FOR EACH ROW WHEN ((new.key ~~ '%:input'::text)) EXECUTE FUNCTION public.gnl_run_unplace();
