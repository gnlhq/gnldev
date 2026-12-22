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
INSERT INTO public.gnl_counters VALUES ('__usage__', 'costUsd', 0);
INSERT INTO public.gnl_counters VALUES ('__usage__', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__usage__', 'tokens', 30);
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

INSERT INTO public.gnl_meta VALUES ('schema_version', '1');

INSERT INTO public.gnl_run_journal VALUES ('T:m0:outcome', NULL, NULL, false, '{"json":{"status":"completed","at":1794798435708,"attempt":1794798435638}}', 1794225600044, NULL, 18);
INSERT INTO public.gnl_run_journal VALUES ('T:swept', NULL, NULL, false, '{"json":{"at":1794229200035}}', 1794225600036, NULL, 15);
INSERT INTO public.gnl_run_journal VALUES ('T:m0:input', NULL, NULL, false, '{"json":{"at":1794225600046,"prompt":"go","messages":null,"system":null,"ownerKind":"unknown","hash":"4667fec31fa17e94","origin":"host","_v":2},"meta":{"values":{"messages":["undefined"],"system":["undefined"]},"v":1}}', 1794225600041, NULL, 17);
INSERT INTO public.gnl_run_journal VALUES ('T:m0:model:0', 'T:m0', 'model', false, '{"json":{"content":[{"type":"tool-call","toolCallId":"c-0.gnl-20h4g2g3-0-0","toolName":"charge","input":"{}"}],"finishReason":{"unified":"tool-calls","raw":"tool-calls"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225600051, NULL, 21);
INSERT INTO public.gnl_run_journal VALUES ('T:m0:proc:__gnl_model_claim:0', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225600053,"reqHash":"d9faff5233e72c41"}}', 1794225600050, NULL, 20);
INSERT INTO public.gnl_run_journal VALUES ('T:m0:tool:c-0.gnl-20h4g2g3-0-0', 'T:m0', 'tool', false, '{"json":{"status":"succeeded","output":{"ok":1},"argsHash":"44136fa355b3678a","toolName":"charge","idempotencyKey":"T:m0:c-0.gnl-20h4g2g3-0-0","resolvedToolCallIds":["c-0.gnl-20h4g2g3-0-0"],"resolvedBy":[{"runId":"T:m0","toolCallId":"c-0.gnl-20h4g2g3-0-0"}],"_v":2}}', 1794225600055, NULL, 22);
INSERT INTO public.gnl_run_journal VALUES ('T:m0:proc:dup-charge-44136fa355b3678a', NULL, NULL, false, '{"json":{"firstToolCallId":"c-0.gnl-20h4g2g3-0-0","firstRunId":"T:m0","at":1794798435675}}', 1794225600057, NULL, 23);
INSERT INTO public.gnl_run_journal VALUES ('T:m0:model:1', 'T:m0', 'model', false, '{"json":{"content":[{"type":"text","text":"done"}],"finishReason":{"unified":"stop","raw":"stop"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225600062, NULL, 26);
INSERT INTO public.gnl_run_journal VALUES ('T:m0:proc:__gnl_model_claim:1', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225600064,"reqHash":"1a87a6bfaec503b2"}}', 1794225600061, NULL, 25);
INSERT INTO public.gnl_run_journal VALUES ('T:m0:usage-counted', NULL, NULL, false, '{"json":true}', 1794225600066, NULL, 27);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__done:T:m0', NULL, NULL, false, '{"json":{"at":1794225600067}}', 1794225600068, NULL, 28);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__run:T:m0', NULL, NULL, false, '{"json":{"runId":"T:m0","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225600046,"durationMs":16,"finalizedAt":1794798435701}}', 1794225600069, NULL, 29);

INSERT INTO public.gnl_runs VALUES ('T:m0', 2, 1, 0, NULL, 'completed', 1794225600042, 1794225600071, NULL, '');

SELECT pg_catalog.setval('public.gnl_run_journal_ord', 29, true);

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
