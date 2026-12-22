-- Written by packages/upgrade-tests/generate/0.18.0-r4.mjs --backend postgres. Do not edit.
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

INSERT INTO public.gnl_counters VALUES ('__metrics__:all#10', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#10', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#10', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#10', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#10', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#10', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#10', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#10', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#10', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#10', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#10', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#10', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#10', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#10', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__usage__', 'costUsd', 0);
INSERT INTO public.gnl_counters VALUES ('__usage__', 'runs', -4);
INSERT INTO public.gnl_counters VALUES ('__usage__', 'tokens', -120);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#11', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#11', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#11', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#11', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#11', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#11', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#11', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#11', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#11', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#11', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#11', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#11', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#11', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#11', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__usage__', 'costUsd', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__usage__', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__usage__', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#4', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#4', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#4', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#4', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#4', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#4', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#4', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#4', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#4', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#4', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#4', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#4', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#4', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#4', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#10', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#10', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#10', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#10', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#10', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#10', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#12', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#12', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#12', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#12', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#12', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#12', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#12', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'durLt1s', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'durMs', 32);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'modelSteps', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'runs', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'tokens', 60);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'toolCalls', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'durLt1s', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'durMs', 32);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'modelSteps', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'runs', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'tokens', 60);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'toolCalls', 2);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#15', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#15', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#15', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#15', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#15', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#15', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#15', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#15', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#15', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#10', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#10', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#10', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#10', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#10', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#10', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#10', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#10', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:z9:__usage__', 'costUsd', 0);
INSERT INTO public.gnl_counters VALUES ('org:z9:__usage__', 'runs', 3);
INSERT INTO public.gnl_counters VALUES ('org:z9:__usage__', 'tokens', 90);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#9', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#9', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#9', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#9', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#9', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#15', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#15', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#15', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#15', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#15', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#9', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:all#9', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#9', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#9', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#9', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#9', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#9', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#9', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:z9:__metrics__:d:2026-11-16#9', 'toolCalls', 1);

INSERT INTO public.gnl_meta VALUES ('schema_version', '1');

INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__done:p3', NULL, NULL, false, '{"json":{"at":1794225600100}}', 1794225600101, NULL, 41);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__run:p3', NULL, NULL, false, '{"json":{"runId":"p3","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225600079,"durationMs":16,"finalizedAt":1794824439625}}', 1794225600102, NULL, 42);
INSERT INTO public.gnl_run_journal VALUES ('org:z9:k:swept:swept', NULL, NULL, false, '{"json":{"at":1794229200315}}', 1794225600329, NULL, 135);
INSERT INTO public.gnl_run_journal VALUES ('org:z9:__metrics__done:a:swept', NULL, NULL, false, '{"json":{"at":1794225600240}}', 1794225600241, NULL, 97);
INSERT INTO public.gnl_run_journal VALUES ('org:z9:__metrics__run:a:swept', NULL, NULL, false, '{"json":{"runId":"a:swept","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225600219,"durationMs":16,"finalizedAt":1794824439820}}', 1794225600242, NULL, 98);
INSERT INTO public.gnl_run_journal VALUES ('p1:swept', NULL, NULL, false, '{"json":{"at":1794229200315}}', 1794225600316, NULL, 127);
INSERT INTO public.gnl_run_journal VALUES ('p2:cfg:swept', NULL, NULL, false, '{"json":{"at":1794229200315}}', 1794225600317, NULL, 128);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:p3:swept', NULL, NULL, false, '{"json":{"at":1794229200315}}', 1794225600318, NULL, 129);
INSERT INTO public.gnl_run_journal VALUES ('wk-resource:swept', NULL, NULL, false, '{"json":{"at":1794229200315,"workKeyHash":"6bf9b3e584de22d3","workScope":"resource"}}', 1794225600319, NULL, 130);
INSERT INTO public.gnl_run_journal VALUES ('wk-org:swept', NULL, NULL, false, '{"json":{"at":1794229200315,"workKeyHash":"77d28099fa65386d","workScope":"org"}}', 1794225600320, NULL, 131);
INSERT INTO public.gnl_run_journal VALUES ('ms:swept:swept', NULL, NULL, false, '{"json":{"at":1794229200315}}', 1794225600321, NULL, 132);
INSERT INTO public.gnl_run_journal VALUES ('org:z9:a:swept:swept', NULL, NULL, false, '{"json":{"at":1794229200315}}', 1794225600322, NULL, 133);
INSERT INTO public.gnl_run_journal VALUES ('org:z9:k:swept', NULL, NULL, false, '{"json":{"at":1794229200315}}', 1794225600328, NULL, 134);
INSERT INTO public.gnl_run_journal VALUES ('org:z9:__metrics__done:k:swept', NULL, NULL, false, '{"json":{"at":1794225600310}}', 1794225600311, NULL, 125);
INSERT INTO public.gnl_run_journal VALUES ('org:z9:__metrics__run:k:swept', NULL, NULL, false, '{"json":{"runId":"k:swept","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225600289,"durationMs":16,"finalizedAt":1794824439919}}', 1794225600312, NULL, 126);
INSERT INTO public.gnl_run_journal VALUES ('org:z9:__metrics__done:k', NULL, NULL, false, '{"json":{"at":1794225600275}}', 1794225600276, NULL, 111);
INSERT INTO public.gnl_run_journal VALUES ('org:z9:__metrics__run:k', NULL, NULL, false, '{"json":{"runId":"k","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225600254,"durationMs":16,"finalizedAt":1794824439871}}', 1794225600277, NULL, 112);

SELECT pg_catalog.setval('public.gnl_run_journal_ord', 135, true);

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
