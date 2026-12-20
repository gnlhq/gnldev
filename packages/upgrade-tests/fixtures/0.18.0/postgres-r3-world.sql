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

INSERT INTO public.gnl_counters VALUES ('__usage__', 'tokens', -90);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'durLt1s', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'durMs', 64);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'durLt1s', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'durMs', 64);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'modelSteps', 8);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'runs', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'tokens', 120);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'toolCalls', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#13', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#13', 'durLt1s', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#9', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#9', 'durLt1s', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#9', 'durMs', 48);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#0', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#0', 'durLt1s', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#0', 'durMs', 64);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'durLt1s', 6);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'durMs', 96);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'modelSteps', 12);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#0', 'modelSteps', 8);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#0', 'runs', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#13', 'durMs', 64);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#13', 'modelSteps', 8);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#13', 'runs', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#0', 'tokens', 120);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#0', 'toolCalls', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#0', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'modelSteps', 8);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'runs', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'tokens', 120);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#13', 'tokens', 120);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'toolCalls', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'durLt1s', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'durLt1s', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'durMs', 64);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'modelSteps', 8);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'runs', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'tokens', 120);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'durLt1s', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'durMs', 48);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'modelSteps', 6);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'durMs', 48);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'runs', 6);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'tokens', 180);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'toolCalls', 6);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#7', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#7', 'durLt1s', 6);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#7', 'durMs', 96);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#7', 'modelSteps', 12);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#7', 'runs', 6);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#7', 'tokens', 180);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#0', 'durLt1s', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#0', 'durMs', 64);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#0', 'modelSteps', 8);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'runs', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'tokens', 90);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'toolCalls', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#12', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#12', 'durLt1s', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#12', 'durMs', 48);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#12', 'modelSteps', 6);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#12', 'runs', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#12', 'tokens', 90);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#12', 'toolCalls', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#0', 'runs', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#6', 'toolCalls', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'modelSteps', 6);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#9', 'modelSteps', 6);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#9', 'runs', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#9', 'tokens', 90);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#9', 'toolCalls', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#9', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#9', 'durLt1s', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#9', 'durMs', 48);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#9', 'modelSteps', 6);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#9', 'runs', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#9', 'tokens', 90);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'runs', 3);
INSERT INTO public.gnl_counters VALUES ('__usage__', 'costUsd', 0);
INSERT INTO public.gnl_counters VALUES ('__usage__', 'runs', -3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'tokens', 90);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'toolCalls', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#4', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#4', 'durLt1s', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#4', 'durMs', 48);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#4', 'modelSteps', 6);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#4', 'runs', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#4', 'tokens', 90);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'durLt1s', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'durMs', 32);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'modelSteps', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'runs', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'tokens', 60);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'toolCalls', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#3', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#3', 'durLt1s', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#3', 'durMs', 32);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#3', 'modelSteps', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#3', 'runs', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#3', 'tokens', 60);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#3', 'toolCalls', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#10', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#10', 'durLt1s', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#10', 'durMs', 32);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#10', 'modelSteps', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#10', 'runs', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#10', 'tokens', 60);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#10', 'toolCalls', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#10', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#10', 'durLt1s', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#10', 'durMs', 32);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#10', 'modelSteps', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#10', 'runs', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#10', 'tokens', 60);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#10', 'toolCalls', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#11', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#11', 'durLt1s', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#11', 'durMs', 32);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#11', 'modelSteps', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#11', 'runs', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#11', 'tokens', 60);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#11', 'toolCalls', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#11', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#11', 'durLt1s', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#11', 'durMs', 32);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#11', 'modelSteps', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#11', 'runs', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#11', 'tokens', 60);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#11', 'toolCalls', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#9', 'toolCalls', 3);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#12', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#12', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#12', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#12', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#12', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#12', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#12', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#12', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#12', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#12', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#12', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#12', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#12', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#12', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__usage__', 'costUsd', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__usage__', 'runs', 5);
INSERT INTO public.gnl_counters VALUES ('org:acme:__usage__', 'tokens', 150);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#4', 'toolCalls', 3);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#6', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#6', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#6', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#6', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#6', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#6', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#6', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#6', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#6', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#6', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#6', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#6', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#6', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#6', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:cfg:__usage__', 'costUsd', 0);
INSERT INTO public.gnl_counters VALUES ('org:cfg:__usage__', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:cfg:__usage__', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:cfg:__metrics__:all#10', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:cfg:__metrics__:all#10', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:cfg:__metrics__:all#10', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:cfg:__metrics__:all#10', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:cfg:__metrics__:all#10', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:cfg:__metrics__:all#10', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:cfg:__metrics__:all#10', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:cfg:__metrics__:d:2026-11-16#10', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:cfg:__metrics__:d:2026-11-16#10', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:cfg:__metrics__:d:2026-11-16#10', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:cfg:__metrics__:d:2026-11-16#10', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:cfg:__metrics__:d:2026-11-16#10', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:cfg:__metrics__:d:2026-11-16#10', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:cfg:__metrics__:d:2026-11-16#10', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:lease:__usage__', 'costUsd', 0);
INSERT INTO public.gnl_counters VALUES ('org:lease:__usage__', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:lease:__usage__', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:lease:__metrics__:all#10', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:lease:__metrics__:all#10', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#0', 'tokens', 120);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#0', 'toolCalls', 4);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#0', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#0', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#0', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#0', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#0', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#0', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#0', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#0', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#0', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#0', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#0', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#0', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#0', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#0', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#7', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#7', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#7', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#7', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#7', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#7', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#7', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#7', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#7', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#7', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#7', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#7', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#7', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#7', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:comp:__usage__', 'costUsd', 0);
INSERT INTO public.gnl_counters VALUES ('org:comp:__usage__', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:comp:__usage__', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:comp:__metrics__:all#10', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:comp:__metrics__:all#10', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:comp:__metrics__:all#10', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:comp:__metrics__:all#10', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:comp:__metrics__:all#10', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:comp:__metrics__:all#10', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:comp:__metrics__:all#10', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:comp:__metrics__:d:2026-11-16#10', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:comp:__metrics__:d:2026-11-16#10', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:comp:__metrics__:d:2026-11-16#10', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:comp:__metrics__:d:2026-11-16#10', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:comp:__metrics__:d:2026-11-16#10', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:comp:__metrics__:d:2026-11-16#10', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:comp:__metrics__:d:2026-11-16#10', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:net:__usage__', 'costUsd', 0);
INSERT INTO public.gnl_counters VALUES ('org:net:__usage__', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:net:__usage__', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:net:__metrics__:all#10', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:net:__metrics__:all#10', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:net:__metrics__:all#10', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:net:__metrics__:all#10', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:net:__metrics__:all#10', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:net:__metrics__:all#10', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:net:__metrics__:all#10', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:net:__metrics__:d:2026-11-16#10', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:net:__metrics__:d:2026-11-16#10', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:net:__metrics__:d:2026-11-16#10', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:net:__metrics__:d:2026-11-16#10', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:net:__metrics__:d:2026-11-16#10', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#15', 'durLt1s', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#13', 'toolCalls', 4);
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
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#15', 'durMs', 48);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#2', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#2', 'durLt1s', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#15', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#15', 'modelSteps', 6);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#15', 'runs', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#15', 'tokens', 90);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#15', 'toolCalls', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#15', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#15', 'durLt1s', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#15', 'durMs', 48);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#15', 'modelSteps', 6);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#15', 'runs', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#15', 'tokens', 90);
INSERT INTO public.gnl_counters VALUES ('org:net:__metrics__:d:2026-11-16#10', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:net:__metrics__:d:2026-11-16#10', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#5', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#5', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#5', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#5', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#5', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#5', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#5', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#5', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#5', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#5', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#5', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#5', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#5', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#5', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#15', 'toolCalls', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#14', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#2', 'durMs', 48);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#2', 'modelSteps', 6);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#2', 'runs', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#2', 'tokens', 90);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#2', 'toolCalls', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#2', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#2', 'durLt1s', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#2', 'durMs', 48);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#2', 'modelSteps', 6);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#2', 'runs', 3);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#2', 'tokens', 90);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#2', 'toolCalls', 3);
INSERT INTO public.gnl_counters VALUES ('org:lease:__metrics__:all#10', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:lease:__metrics__:all#10', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:lease:__metrics__:all#10', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:lease:__metrics__:all#10', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:lease:__metrics__:all#10', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:lease:__metrics__:d:2026-11-16#10', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:lease:__metrics__:d:2026-11-16#10', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:lease:__metrics__:d:2026-11-16#10', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:lease:__metrics__:d:2026-11-16#10', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:lease:__metrics__:d:2026-11-16#10', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:lease:__metrics__:d:2026-11-16#10', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:lease:__metrics__:d:2026-11-16#10', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#1', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#1', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#1', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#1', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#1', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#1', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#1', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#1', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#1', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#1', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#1', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#1', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#1', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#1', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-16#7', 'toolCalls', 6);

INSERT INTO public.gnl_meta VALUES ('schema_version', '1');

INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__done:a', NULL, NULL, false, '{"json":{"at":1794225601013}}', 1794225601014, NULL, 405);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__run:a', NULL, NULL, false, '{"json":{"runId":"a","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225600992,"durationMs":16,"finalizedAt":1794798356586}}', 1794225601015, NULL, 406);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__done:a:b', NULL, NULL, false, '{"json":{"at":1794225601048}}', 1794225601049, NULL, 419);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__run:a:b', NULL, NULL, false, '{"json":{"runId":"a:b","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225601027,"durationMs":16,"finalizedAt":1794798356637}}', 1794225601050, NULL, 420);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__done:x', NULL, NULL, false, '{"json":{"at":1794225601083}}', 1794225601084, NULL, 433);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__run:x', NULL, NULL, false, '{"json":{"runId":"x","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225601062,"durationMs":16,"finalizedAt":1794798356689}}', 1794225601085, NULL, 434);
INSERT INTO public.gnl_run_journal VALUES ('F:m1:proc:__gnl_model_claim:1', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225601740,"reqHash":"1a87a6bfaec503b2"}}', 1794225601737, NULL, 711);
INSERT INTO public.gnl_run_journal VALUES ('F:m1:usage-counted', NULL, NULL, false, '{"json":true}', 1794225601742, NULL, 713);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__done:F:m1', NULL, NULL, false, '{"json":{"at":1794225601743}}', 1794225601744, NULL, 714);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__run:F:m1', NULL, NULL, false, '{"json":{"runId":"F:m1","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225601722,"durationMs":16,"finalizedAt":1794798358698}}', 1794225601745, NULL, 715);
INSERT INTO public.gnl_run_journal VALUES ('F:m1:outcome', NULL, NULL, false, '{"json":{"status":"completed","at":1794798358700,"attempt":1794798358667}}', 1794225601720, NULL, 704);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__done:x:cfg:1', NULL, NULL, false, '{"json":{"at":1794225601118}}', 1794225601119, NULL, 447);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__run:x:cfg:1', NULL, NULL, false, '{"json":{"runId":"x:cfg:1","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225601097,"durationMs":16,"finalizedAt":1794798356736}}', 1794225601120, NULL, 448);
INSERT INTO public.gnl_run_journal VALUES ('S:cfg:m:model:0', 'S:cfg:m', 'model', false, '{"json":{"content":[{"type":"tool-call","toolCallId":"c-0.gnl-3wszy0p5-0-0","toolName":"book","input":"{}"}],"finishReason":{"unified":"tool-calls","raw":"tool-calls"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225601762, NULL, 721);
INSERT INTO public.gnl_run_journal VALUES ('S:cfg:m:proc:__gnl_model_claim:0', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225601764,"reqHash":"4ba84ade5a48a61b"}}', 1794225601761, NULL, 720);
INSERT INTO public.gnl_run_journal VALUES ('S:cfg:m:tool:c-0.gnl-3wszy0p5-0-0', 'S:cfg:m', 'tool', true, '{"json":{"status":"suspended","output":{"__gnl_suspend":{"toolCallId":"c-0.gnl-3wszy0p5-0-0","toolName":"book","args":{},"reason":"''book'' requires explicit confirmation before it runs.","kind":"confirm","needs":"confirm"}},"toolName":"book","idempotencyKey":"S:cfg:m:c-0.gnl-3wszy0p5-0-0","_v":2}}', 1794225601766, NULL, 722);
INSERT INTO public.gnl_run_journal VALUES ('org:cfg:__metrics__done:k', NULL, NULL, false, '{"json":{"at":1794225601503}}', 1794225601504, NULL, 601);
INSERT INTO public.gnl_run_journal VALUES ('org:cfg:__metrics__run:k', NULL, NULL, false, '{"json":{"runId":"k","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225601482,"durationMs":16,"finalizedAt":1794798357233}}', 1794225601505, NULL, 602);
INSERT INTO public.gnl_run_journal VALUES ('live1:model:0', 'live1', 'model', false, '{"json":{"content":[{"type":"tool-call","toolCallId":"c-0.gnl-9vg5phpl-0-0","toolName":"book","input":"{}"}],"finishReason":{"unified":"tool-calls","raw":"tool-calls"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225601782, NULL, 728);
INSERT INTO public.gnl_run_journal VALUES ('org:lease:__metrics__done:k', NULL, NULL, false, '{"json":{"at":1794225601538}}', 1794225601539, NULL, 615);
INSERT INTO public.gnl_run_journal VALUES ('org:lease:__metrics__run:k', NULL, NULL, false, '{"json":{"runId":"k","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225601517,"durationMs":16,"finalizedAt":1794798357277}}', 1794225601540, NULL, 616);
INSERT INTO public.gnl_run_journal VALUES ('L:m1:outcome', NULL, NULL, false, '{"json":{"status":"running","at":1794798358647,"attempt":1794798358647}}', 1794225601700, NULL, 697);
INSERT INTO public.gnl_run_journal VALUES ('L:m1:input', NULL, NULL, false, '{"json":{"at":1794225601702,"prompt":"ASK","messages":null,"system":null,"ownerKind":"unknown","hash":"39f95e37bb5f31a0","origin":"host","_v":2},"meta":{"values":{"messages":["undefined"],"system":["undefined"]},"v":1}}', 1794225601697, NULL, 696);
INSERT INTO public.gnl_run_journal VALUES ('F:m1:input', NULL, NULL, false, '{"json":{"at":1794225601722,"prompt":"go","messages":null,"system":null,"ownerKind":"unknown","hash":"4667fec31fa17e94","origin":"host","_v":2},"meta":{"values":{"messages":["undefined"],"system":["undefined"]},"v":1}}', 1794225601717, NULL, 703);
INSERT INTO public.gnl_run_journal VALUES ('F:m1:model:1', 'F:m1', 'model', false, '{"json":{"content":[{"type":"text","text":"done"}],"finishReason":{"unified":"stop","raw":"stop"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225601738, NULL, 712);
INSERT INTO public.gnl_run_journal VALUES ('live1:proc:__gnl_model_claim:0', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225601784,"reqHash":"4ba84ade5a48a61b"}}', 1794225601781, NULL, 727);
INSERT INTO public.gnl_run_journal VALUES ('live1:tool:c-0.gnl-9vg5phpl-0-0', 'live1', 'tool', true, '{"json":{"status":"suspended","output":{"__gnl_suspend":{"toolCallId":"c-0.gnl-9vg5phpl-0-0","toolName":"book","args":{},"reason":"''book'' requires explicit confirmation before it runs.","kind":"confirm","needs":"confirm"}},"toolName":"book","idempotencyKey":"live1:c-0.gnl-9vg5phpl-0-0","_v":2}}', 1794225601786, NULL, 729);
INSERT INTO public.gnl_run_journal VALUES ('live1:m1:model:0', 'live1:m1', 'model', false, '{"json":{"content":[{"type":"tool-call","toolCallId":"c-0.gnl-6d9golmf-0-0","toolName":"charge","input":"{}"}],"finishReason":{"unified":"tool-calls","raw":"tool-calls"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225601802, NULL, 735);
INSERT INTO public.gnl_run_journal VALUES ('live1:m1:proc:__gnl_model_claim:0', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225601804,"reqHash":"d9faff5233e72c41"}}', 1794225601801, NULL, 734);
INSERT INTO public.gnl_run_journal VALUES ('live1:m1:tool:c-0.gnl-6d9golmf-0-0', 'live1:m1', 'tool', false, '{"json":{"status":"succeeded","output":{"ok":1},"argsHash":"44136fa355b3678a","toolName":"charge","idempotencyKey":"live1:m1:c-0.gnl-6d9golmf-0-0","resolvedToolCallIds":["c-0.gnl-6d9golmf-0-0"],"resolvedBy":[{"runId":"live1:m1","toolCallId":"c-0.gnl-6d9golmf-0-0"}],"_v":2}}', 1794225601806, NULL, 736);
INSERT INTO public.gnl_run_journal VALUES ('live1:m1:proc:dup-charge-44136fa355b3678a', NULL, NULL, false, '{"json":{"firstToolCallId":"c-0.gnl-6d9golmf-0-0","firstRunId":"live1:m1","at":1794798358771}}', 1794225601808, NULL, 737);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:L:model:0', 'org:acme:L', 'model', false, '{"json":{"content":[{"type":"tool-call","toolCallId":"c-0.gnl-2v2llfzg-0-0","toolName":"book","input":"{}"}],"finishReason":{"unified":"tool-calls","raw":"tool-calls"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225601837, NULL, 749);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:L:proc:__gnl_model_claim:0', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225601839,"reqHash":"4ba84ade5a48a61b"}}', 1794225601836, NULL, 748);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:L:tool:c-0.gnl-2v2llfzg-0-0', 'org:acme:L', 'tool', true, '{"json":{"status":"suspended","output":{"__gnl_suspend":{"toolCallId":"c-0.gnl-2v2llfzg-0-0","toolName":"book","args":{},"reason":"''book'' requires explicit confirmation before it runs.","kind":"confirm","needs":"confirm"}},"toolName":"book","idempotencyKey":"org:acme:L:c-0.gnl-2v2llfzg-0-0","_v":2}}', 1794225601841, NULL, 750);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:L:m1:model:0', 'org:acme:L:m1', 'model', false, '{"json":{"content":[{"type":"tool-call","toolCallId":"c-0.gnl-7w1cr2ec-0-0","toolName":"charge","input":"{}"}],"finishReason":{"unified":"tool-calls","raw":"tool-calls"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225601857, NULL, 756);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:L:m1:proc:__gnl_model_claim:0', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225601859,"reqHash":"d9faff5233e72c41"}}', 1794225601856, NULL, 755);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:L:m1:usage-counted', NULL, NULL, false, '{"json":true}', 1794225601872, NULL, 762);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__done:L:m1', NULL, NULL, false, '{"json":{"at":1794225601873}}', 1794225601874, NULL, 763);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__run:L:m1', NULL, NULL, false, '{"json":{"runId":"L:m1","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225601852,"durationMs":16,"finalizedAt":1794798358841}}', 1794225601875, NULL, 764);
INSERT INTO public.gnl_run_journal VALUES ('org:comp:__metrics__done:k', NULL, NULL, false, '{"json":{"at":1794225601153}}', 1794225601154, NULL, 461);
INSERT INTO public.gnl_run_journal VALUES ('org:comp:__metrics__run:k', NULL, NULL, false, '{"json":{"runId":"k","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225601132,"durationMs":16,"finalizedAt":1794798356788}}', 1794225601155, NULL, 462);
INSERT INTO public.gnl_run_journal VALUES ('org:net:__metrics__done:k', NULL, NULL, false, '{"json":{"at":1794225601188}}', 1794225601189, NULL, 475);
INSERT INTO public.gnl_run_journal VALUES ('org:net:__metrics__run:k', NULL, NULL, false, '{"json":{"runId":"k","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225601167,"durationMs":16,"finalizedAt":1794798356835}}', 1794225601190, NULL, 476);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:L:input', NULL, NULL, false, '{"json":{"at":1794225601832,"prompt":"ASK","messages":null,"system":null,"ownerKind":"unknown","hash":"39f95e37bb5f31a0","origin":"host","_v":2},"meta":{"values":{"messages":["undefined"],"system":["undefined"]},"v":1}}', 1794225601827, NULL, 745);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:L:m1:input', NULL, NULL, false, '{"json":{"at":1794225601852,"prompt":"go","messages":null,"system":null,"ownerKind":"unknown","hash":"4667fec31fa17e94","origin":"host","_v":2},"meta":{"values":{"messages":["undefined"],"system":["undefined"]},"v":1}}', 1794225601847, NULL, 752);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:L:m1:model:1', 'org:acme:L:m1', 'model', false, '{"json":{"content":[{"type":"text","text":"done"}],"finishReason":{"unified":"stop","raw":"stop"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225601868, NULL, 761);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:L:m1:proc:__gnl_model_claim:1', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225601870,"reqHash":"1a87a6bfaec503b2"}}', 1794225601867, NULL, 760);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:L:m1:outcome', NULL, NULL, false, '{"json":{"status":"completed","at":1794798358844,"attempt":1794798358813}}', 1794225601850, NULL, 753);
INSERT INTO public.gnl_run_journal VALUES ('q:swept2:model:0', 'q:swept2', 'model', false, '{"json":{"content":[{"type":"tool-call","toolCallId":"c-0.gnl-3emakdtj-0-0","toolName":"charge","input":"{}"}],"finishReason":{"unified":"tool-calls","raw":"tool-calls"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225601892, NULL, 770);
INSERT INTO public.gnl_run_journal VALUES ('q:swept2:proc:__gnl_model_claim:0', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225601894,"reqHash":"d9faff5233e72c41"}}', 1794225601891, NULL, 769);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:L:outcome', NULL, NULL, false, '{"json":{"status":"running","at":1794798358793,"attempt":1794798358793}}', 1794225601830, NULL, 746);
INSERT INTO public.gnl_run_journal VALUES ('q:swept2:tool:c-0.gnl-3emakdtj-0-0', 'q:swept2', 'tool', false, '{"json":{"status":"succeeded","output":{"ok":1},"argsHash":"44136fa355b3678a","toolName":"charge","idempotencyKey":"q:swept2:c-0.gnl-3emakdtj-0-0","resolvedToolCallIds":["c-0.gnl-3emakdtj-0-0"],"resolvedBy":[{"runId":"q:swept2","toolCallId":"c-0.gnl-3emakdtj-0-0"}],"_v":2}}', 1794225601896, NULL, 771);
INSERT INTO public.gnl_run_journal VALUES ('q:swept2:proc:dup-charge-44136fa355b3678a', NULL, NULL, false, '{"json":{"firstToolCallId":"c-0.gnl-3emakdtj-0-0","firstRunId":"q:swept2","at":1794798358869}}', 1794225601898, NULL, 772);
INSERT INTO public.gnl_run_journal VALUES ('q:sweptlog:input', NULL, NULL, false, '{"json":{"at":1794225601922,"prompt":"go","messages":null,"system":null,"ownerKind":"unknown","hash":"4667fec31fa17e94","origin":"host","_v":2},"meta":{"values":{"messages":["undefined"],"system":["undefined"]},"v":1}}', 1794225601917, NULL, 780);
INSERT INTO public.gnl_run_journal VALUES ('q:sweptlog:model:1', 'q:sweptlog', 'model', false, '{"json":{"content":[{"type":"text","text":"done"}],"finishReason":{"unified":"stop","raw":"stop"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225601938, NULL, 789);
INSERT INTO public.gnl_run_journal VALUES ('q:sweptlog:proc:__gnl_model_claim:1', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225601940,"reqHash":"1a87a6bfaec503b2"}}', 1794225601937, NULL, 788);
INSERT INTO public.gnl_run_journal VALUES ('q:sweptlog:usage-counted', NULL, NULL, false, '{"json":true}', 1794225601942, NULL, 790);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__done:q:sweptlog', NULL, NULL, false, '{"json":{"at":1794225601943}}', 1794225601944, NULL, 791);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__run:q:sweptlog', NULL, NULL, false, '{"json":{"runId":"q:sweptlog","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225601922,"durationMs":16,"finalizedAt":1794798358922}}', 1794225601945, NULL, 792);
INSERT INTO public.gnl_run_journal VALUES ('q:sweptlog:outcome', NULL, NULL, false, '{"json":{"status":"completed","at":1794798358925,"attempt":1794798358892}}', 1794225601920, NULL, 781);
INSERT INTO public.gnl_run_journal VALUES ('a1:m2:model:0', 'a1:m2', 'model', false, '{"json":{"content":[{"type":"tool-call","toolCallId":"c-0.gnl-240d2aqo-0-0","toolName":"charge","input":"{}"}],"finishReason":{"unified":"tool-calls","raw":"tool-calls"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225601962, NULL, 798);
INSERT INTO public.gnl_run_journal VALUES ('a1:m2:proc:__gnl_model_claim:0', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225601964,"reqHash":"d9faff5233e72c41"}}', 1794225601961, NULL, 797);
INSERT INTO public.gnl_run_journal VALUES ('a1:m2:tool:c-0.gnl-240d2aqo-0-0', 'a1:m2', 'tool', false, '{"json":{"status":"succeeded","output":{"ok":1},"argsHash":"44136fa355b3678a","toolName":"charge","idempotencyKey":"a1:m2:c-0.gnl-240d2aqo-0-0","resolvedToolCallIds":["c-0.gnl-240d2aqo-0-0"],"resolvedBy":[{"runId":"a1:m2","toolCallId":"c-0.gnl-240d2aqo-0-0"}],"_v":2}}', 1794225601966, NULL, 799);
INSERT INTO public.gnl_run_journal VALUES ('a1:m2:proc:dup-charge-44136fa355b3678a', NULL, NULL, false, '{"json":{"firstToolCallId":"c-0.gnl-240d2aqo-0-0","firstRunId":"a1:m2","at":1794798358950}}', 1794225601968, NULL, 800);
INSERT INTO public.gnl_run_journal VALUES ('a:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601559, NULL, 627);
INSERT INTO public.gnl_run_journal VALUES ('a:b:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601569, NULL, 632);
INSERT INTO public.gnl_run_journal VALUES ('a:b:c:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601570, NULL, 633);
INSERT INTO public.gnl_run_journal VALUES ('a:bb:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601571, NULL, 634);
INSERT INTO public.gnl_run_journal VALUES ('x:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601579, NULL, 637);
INSERT INTO public.gnl_run_journal VALUES ('x:cfg:1:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601580, NULL, 638);
INSERT INTO public.gnl_run_journal VALUES ('y:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601588, NULL, 641);
INSERT INTO public.gnl_run_journal VALUES ('y:fire:1:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601589, NULL, 642);
INSERT INTO public.gnl_run_journal VALUES ('z:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601597, NULL, 645);
INSERT INTO public.gnl_run_journal VALUES ('z:lease:9:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601598, NULL, 646);
INSERT INTO public.gnl_run_journal VALUES ('w:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601608, NULL, 651);
INSERT INTO public.gnl_run_journal VALUES ('w:comp:2:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601609, NULL, 652);
INSERT INTO public.gnl_run_journal VALUES ('v:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601617, NULL, 655);
INSERT INTO public.gnl_run_journal VALUES ('v:sugg:1:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601618, NULL, 656);
INSERT INTO public.gnl_run_journal VALUES ('u:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601626, NULL, 659);
INSERT INTO public.gnl_run_journal VALUES ('u:task-spec:1:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601627, NULL, 660);
INSERT INTO public.gnl_run_journal VALUES ('p:output:7:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601628, NULL, 661);
INSERT INTO public.gnl_run_journal VALUES ('q:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601636, NULL, 664);
INSERT INTO public.gnl_run_journal VALUES ('q:swept:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601637, NULL, 665);
INSERT INTO public.gnl_run_journal VALUES ('r:input:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601640, NULL, 666);
INSERT INTO public.gnl_run_journal VALUES ('s:lock:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601641, NULL, 667);
INSERT INTO public.gnl_run_journal VALUES ('ev:1:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601642, NULL, 668);
INSERT INTO public.gnl_run_journal VALUES ('tool:abc:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601645, NULL, 669);
INSERT INTO public.gnl_run_journal VALUES ('invoice:outcome:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601648, NULL, 670);
INSERT INTO public.gnl_run_journal VALUES ('L:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601649, NULL, 671);
INSERT INTO public.gnl_run_journal VALUES ('F:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601650, NULL, 672);
INSERT INTO public.gnl_run_journal VALUES ('S:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601651, NULL, 673);
INSERT INTO public.gnl_run_journal VALUES ('e:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601652, NULL, 674);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:a:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601658, NULL, 675);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:a:b:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601659, NULL, 676);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:x:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601665, NULL, 677);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:x:cfg:1:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601666, NULL, 678);
INSERT INTO public.gnl_run_journal VALUES ('org:comp:k:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601667, NULL, 679);
INSERT INTO public.gnl_run_journal VALUES ('net:p1:s1:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601668, NULL, 680);
INSERT INTO public.gnl_run_journal VALUES ('n:comp:2:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601678, NULL, 685);
INSERT INTO public.gnl_run_journal VALUES ('org:lease:k:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601679, NULL, 686);
INSERT INTO public.gnl_run_journal VALUES ('org:net:k:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601680, NULL, 687);
INSERT INTO public.gnl_run_journal VALUES ('wf:p1:c1:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601681, NULL, 688);
INSERT INTO public.gnl_run_journal VALUES ('a1:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601682, NULL, 689);
INSERT INTO public.gnl_run_journal VALUES ('d1:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601690, NULL, 692);
INSERT INTO public.gnl_run_journal VALUES ('d1:m1:s1:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601691, NULL, 693);
INSERT INTO public.gnl_run_journal VALUES ('org:cfg:k:swept', NULL, NULL, false, '{"json":{"at":1794229201543}}', 1794225601692, NULL, 694);
INSERT INTO public.gnl_run_journal VALUES ('L:m1:model:0', 'L:m1', 'model', false, '{"json":{"content":[{"type":"tool-call","toolCallId":"c-0.gnl-7w1cr2ec-0-0","toolName":"book","input":"{}"}],"finishReason":{"unified":"tool-calls","raw":"tool-calls"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225601707, NULL, 700);
INSERT INTO public.gnl_run_journal VALUES ('L:m1:proc:__gnl_model_claim:0', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225601709,"reqHash":"4ba84ade5a48a61b"}}', 1794225601706, NULL, 699);
INSERT INTO public.gnl_run_journal VALUES ('L:m1:tool:c-0.gnl-7w1cr2ec-0-0', 'L:m1', 'tool', true, '{"json":{"status":"suspended","output":{"__gnl_suspend":{"toolCallId":"c-0.gnl-7w1cr2ec-0-0","toolName":"book","args":{},"reason":"''book'' requires explicit confirmation before it runs.","kind":"confirm","needs":"confirm"}},"toolName":"book","idempotencyKey":"L:m1:c-0.gnl-7w1cr2ec-0-0","_v":2}}', 1794225601711, NULL, 701);
INSERT INTO public.gnl_run_journal VALUES ('F:m1:model:0', 'F:m1', 'model', false, '{"json":{"content":[{"type":"tool-call","toolCallId":"c-0.gnl-jc4a2u4m-0-0","toolName":"charge","input":"{}"}],"finishReason":{"unified":"tool-calls","raw":"tool-calls"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225601727, NULL, 707);
INSERT INTO public.gnl_run_journal VALUES ('F:m1:proc:__gnl_model_claim:0', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225601729,"reqHash":"d9faff5233e72c41"}}', 1794225601726, NULL, 706);
INSERT INTO public.gnl_run_journal VALUES ('F:m1:tool:c-0.gnl-jc4a2u4m-0-0', 'F:m1', 'tool', false, '{"json":{"status":"succeeded","output":{"ok":1},"argsHash":"44136fa355b3678a","toolName":"charge","idempotencyKey":"F:m1:c-0.gnl-jc4a2u4m-0-0","resolvedToolCallIds":["c-0.gnl-jc4a2u4m-0-0"],"resolvedBy":[{"runId":"F:m1","toolCallId":"c-0.gnl-jc4a2u4m-0-0"}],"_v":2}}', 1794225601731, NULL, 708);
INSERT INTO public.gnl_run_journal VALUES ('F:m1:proc:dup-charge-44136fa355b3678a', NULL, NULL, false, '{"json":{"firstToolCallId":"c-0.gnl-jc4a2u4m-0-0","firstRunId":"F:m1","at":1794798358686}}', 1794225601733, NULL, 709);
INSERT INTO public.gnl_run_journal VALUES ('S:cfg:m:outcome', NULL, NULL, false, '{"json":{"status":"running","at":1794798358711,"attempt":1794798358711}}', 1794225601755, NULL, 718);
INSERT INTO public.gnl_run_journal VALUES ('S:cfg:m:input', NULL, NULL, false, '{"json":{"at":1794225601757,"prompt":"ASK","messages":null,"system":null,"ownerKind":"unknown","hash":"39f95e37bb5f31a0","origin":"host","_v":2},"meta":{"values":{"messages":["undefined"],"system":["undefined"]},"v":1}}', 1794225601752, NULL, 717);
INSERT INTO public.gnl_run_journal VALUES ('live1:outcome', NULL, NULL, false, '{"json":{"status":"running","at":1794798358735,"attempt":1794798358734}}', 1794225601775, NULL, 725);
INSERT INTO public.gnl_run_journal VALUES ('live1:input', NULL, NULL, false, '{"json":{"at":1794225601777,"prompt":"ASK","messages":null,"system":null,"ownerKind":"unknown","hash":"39f95e37bb5f31a0","origin":"host","_v":2},"meta":{"values":{"messages":["undefined"],"system":["undefined"]},"v":1}}', 1794225601772, NULL, 724);
INSERT INTO public.gnl_run_journal VALUES ('live1:m1:input', NULL, NULL, false, '{"json":{"at":1794225601797,"prompt":"go","messages":null,"system":null,"ownerKind":"unknown","hash":"4667fec31fa17e94","origin":"host","_v":2},"meta":{"values":{"messages":["undefined"],"system":["undefined"]},"v":1}}', 1794225601792, NULL, 731);
INSERT INTO public.gnl_run_journal VALUES ('live1:m1:model:1', 'live1:m1', 'model', false, '{"json":{"content":[{"type":"text","text":"done"}],"finishReason":{"unified":"stop","raw":"stop"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225601813, NULL, 740);
INSERT INTO public.gnl_run_journal VALUES ('live1:m1:proc:__gnl_model_claim:1', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225601815,"reqHash":"1a87a6bfaec503b2"}}', 1794225601812, NULL, 739);
INSERT INTO public.gnl_run_journal VALUES ('live1:m1:usage-counted', NULL, NULL, false, '{"json":true}', 1794225601817, NULL, 741);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__done:live1:m1', NULL, NULL, false, '{"json":{"at":1794225601818}}', 1794225601819, NULL, 742);
INSERT INTO public.gnl_run_journal VALUES ('live1:m1:outcome', NULL, NULL, false, '{"json":{"status":"completed","at":1794798358783,"attempt":1794798358753}}', 1794225601795, NULL, 732);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__run:live1:m1', NULL, NULL, false, '{"json":{"runId":"live1:m1","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225601797,"durationMs":16,"finalizedAt":1794798358781}}', 1794225601820, NULL, 743);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:L:m1:tool:c-0.gnl-7w1cr2ec-0-0', 'org:acme:L:m1', 'tool', false, '{"json":{"status":"succeeded","output":{"ok":1},"argsHash":"44136fa355b3678a","toolName":"charge","idempotencyKey":"org:acme:L:m1:c-0.gnl-7w1cr2ec-0-0","resolvedToolCallIds":["c-0.gnl-7w1cr2ec-0-0"],"resolvedBy":[{"runId":"L:m1","toolCallId":"c-0.gnl-7w1cr2ec-0-0"}],"_v":2}}', 1794225601861, NULL, 757);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:L:m1:proc:dup-charge-44136fa355b3678a', NULL, NULL, false, '{"json":{"firstToolCallId":"c-0.gnl-7w1cr2ec-0-0","firstRunId":"L:m1","at":1794798358830}}', 1794225601863, NULL, 758);
INSERT INTO public.gnl_run_journal VALUES ('q:swept2:input', NULL, NULL, false, '{"json":{"at":1794225601887,"prompt":"go","messages":null,"system":null,"ownerKind":"unknown","hash":"4667fec31fa17e94","origin":"host","_v":2},"meta":{"values":{"messages":["undefined"],"system":["undefined"]},"v":1}}', 1794225601882, NULL, 766);
INSERT INTO public.gnl_run_journal VALUES ('q:swept2:model:1', 'q:swept2', 'model', false, '{"json":{"content":[{"type":"text","text":"done"}],"finishReason":{"unified":"stop","raw":"stop"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225601903, NULL, 775);
INSERT INTO public.gnl_run_journal VALUES ('q:swept2:proc:__gnl_model_claim:1', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225601905,"reqHash":"1a87a6bfaec503b2"}}', 1794225601902, NULL, 774);
INSERT INTO public.gnl_run_journal VALUES ('q:swept2:usage-counted', NULL, NULL, false, '{"json":true}', 1794225601907, NULL, 776);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__done:q:swept2', NULL, NULL, false, '{"json":{"at":1794225601908}}', 1794225601909, NULL, 777);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__run:q:swept2', NULL, NULL, false, '{"json":{"runId":"q:swept2","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225601887,"durationMs":16,"finalizedAt":1794798358879}}', 1794225601910, NULL, 778);
INSERT INTO public.gnl_run_journal VALUES ('q:swept2:outcome', NULL, NULL, false, '{"json":{"status":"completed","at":1794798358882,"attempt":1794798358854}}', 1794225601885, NULL, 767);
INSERT INTO public.gnl_run_journal VALUES ('q:sweptlog:model:0', 'q:sweptlog', 'model', false, '{"json":{"content":[{"type":"tool-call","toolCallId":"c-0.gnl-3rlidvpr-0-0","toolName":"charge","input":"{}"}],"finishReason":{"unified":"tool-calls","raw":"tool-calls"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225601927, NULL, 784);
INSERT INTO public.gnl_run_journal VALUES ('q:sweptlog:proc:__gnl_model_claim:0', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225601929,"reqHash":"d9faff5233e72c41"}}', 1794225601926, NULL, 783);
INSERT INTO public.gnl_run_journal VALUES ('q:sweptlog:tool:c-0.gnl-3rlidvpr-0-0', 'q:sweptlog', 'tool', false, '{"json":{"status":"succeeded","output":{"ok":1},"argsHash":"44136fa355b3678a","toolName":"charge","idempotencyKey":"q:sweptlog:c-0.gnl-3rlidvpr-0-0","resolvedToolCallIds":["c-0.gnl-3rlidvpr-0-0"],"resolvedBy":[{"runId":"q:sweptlog","toolCallId":"c-0.gnl-3rlidvpr-0-0"}],"_v":2}}', 1794225601931, NULL, 785);
INSERT INTO public.gnl_run_journal VALUES ('q:sweptlog:proc:dup-charge-44136fa355b3678a', NULL, NULL, false, '{"json":{"firstToolCallId":"c-0.gnl-3rlidvpr-0-0","firstRunId":"q:sweptlog","at":1794798358910}}', 1794225601933, NULL, 786);
INSERT INTO public.gnl_run_journal VALUES ('a1:m2:input', NULL, NULL, false, '{"json":{"at":1794225601957,"prompt":"go","messages":null,"system":null,"ownerKind":"unknown","hash":"4667fec31fa17e94","origin":"host","_v":2},"meta":{"values":{"messages":["undefined"],"system":["undefined"]},"v":1}}', 1794225601952, NULL, 794);
INSERT INTO public.gnl_run_journal VALUES ('a1:m2:model:1', 'a1:m2', 'model', false, '{"json":{"content":[{"type":"text","text":"done"}],"finishReason":{"unified":"stop","raw":"stop"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225601973, NULL, 803);
INSERT INTO public.gnl_run_journal VALUES ('a1:m2:proc:__gnl_model_claim:1', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225601975,"reqHash":"1a87a6bfaec503b2"}}', 1794225601972, NULL, 802);
INSERT INTO public.gnl_run_journal VALUES ('a1:m2:usage-counted', NULL, NULL, false, '{"json":true}', 1794225601977, NULL, 804);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__done:a1:m2', NULL, NULL, false, '{"json":{"at":1794225601978}}', 1794225601979, NULL, 805);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__run:a1:m2', NULL, NULL, false, '{"json":{"runId":"a1:m2","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225601957,"durationMs":16,"finalizedAt":1794798358960}}', 1794225601980, NULL, 806);
INSERT INTO public.gnl_run_journal VALUES ('a1:m2:outcome', NULL, NULL, false, '{"json":{"status":"completed","at":1794798358965,"attempt":1794798358934}}', 1794225601955, NULL, 795);

INSERT INTO public.gnl_runs VALUES ('S:cfg:m', 1, 1, 1, 'running', 'suspended', 1794225601753, 1794225601767, NULL, '');
INSERT INTO public.gnl_runs VALUES ('live1', 1, 1, 1, 'running', 'suspended', 1794225601773, 1794225601787, NULL, '');
INSERT INTO public.gnl_runs VALUES ('live1:m1', 2, 1, 0, NULL, 'completed', 1794225601793, 1794225601822, NULL, '');
INSERT INTO public.gnl_runs VALUES ('org:acme:L', 1, 1, 1, 'running', 'suspended', 1794225601828, 1794225601842, NULL, '');
INSERT INTO public.gnl_runs VALUES ('org:acme:L:m1', 2, 1, 0, NULL, 'completed', 1794225601848, 1794225601877, NULL, '');
INSERT INTO public.gnl_runs VALUES ('q:sweptlog', 2, 1, 0, NULL, 'completed', 1794225601918, 1794225601947, NULL, '');
INSERT INTO public.gnl_runs VALUES ('L:m1', 1, 1, 1, 'running', 'suspended', 1794225601698, 1794225601712, NULL, '');
INSERT INTO public.gnl_runs VALUES ('F:m1', 2, 1, 0, NULL, 'completed', 1794225601718, 1794225601747, NULL, '');
INSERT INTO public.gnl_runs VALUES ('q:swept2', 2, 1, 0, NULL, 'completed', 1794225601883, 1794225601912, NULL, '');
INSERT INTO public.gnl_runs VALUES ('a1:m2', 2, 1, 0, NULL, 'completed', 1794225601953, 1794225601982, NULL, '');

SELECT pg_catalog.setval('public.gnl_run_journal_ord', 806, true);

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
