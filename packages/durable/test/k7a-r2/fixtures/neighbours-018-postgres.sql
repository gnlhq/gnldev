-- Written by test/k7a-r2/make-018-neighbours.ts with the 0.18.0 build (main 7cfef901), pg_dump --inserts; psql-only \\restrict lines removed. Do not edit.
--
-- PostgreSQL database dump
--


-- Dumped from database version 16.11
-- Dumped by pg_dump version 16.11

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: gnl_owner_unplace(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.gnl_owner_unplace() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
   BEGIN
     IF NEW.value IS DISTINCT FROM OLD.value AND NEW.owner IS NOT DISTINCT FROM OLD.owner THEN NEW.owner := NULL; END IF;
     RETURN NEW;
   END $$;


--
-- Name: gnl_run_unplace(); Type: FUNCTION; Schema: public; Owner: -
--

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


--
-- Name: gnl_work_ready_rank(text, text, bigint, double precision); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.gnl_work_ready_rank(p_set text, p_ns text, p_now bigint, p_step double precision) RETURNS double precision
    LANGUAGE sql
    AS $$
  SELECT GREATEST(COALESCE((SELECT rnk FROM gnl_work_ready WHERE rset = p_set AND not_before <= p_now AND hold IS NULL ORDER BY rnk, seq LIMIT 1), 0), COALESCE((SELECT rnk FROM gnl_work_ready WHERE rset = p_set AND ns = p_ns ORDER BY rnk DESC LIMIT 1), 0) + p_step) $$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: gnl_cache; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gnl_cache (
    key text NOT NULL,
    value text NOT NULL,
    expires_at bigint
);


--
-- Name: gnl_counters; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gnl_counters (
    key text NOT NULL,
    field text NOT NULL,
    value double precision NOT NULL
);


--
-- Name: gnl_message_batches; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gnl_message_batches (
    thread_id text NOT NULL,
    batch_key text NOT NULL,
    seq_from integer NOT NULL,
    seq_to integer NOT NULL,
    ts bigint NOT NULL
);


--
-- Name: gnl_messages; Type: TABLE; Schema: public; Owner: -
--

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


--
-- Name: gnl_meta; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gnl_meta (
    k text NOT NULL,
    v text NOT NULL
);


--
-- Name: gnl_observations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gnl_observations (
    thread_id text NOT NULL,
    obs text NOT NULL
);


--
-- Name: gnl_run_journal_ord; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.gnl_run_journal_ord
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: gnl_run_journal; Type: TABLE; Schema: public; Owner: -
--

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


--
-- Name: gnl_runs; Type: TABLE; Schema: public; Owner: -
--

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


--
-- Name: gnl_threads; Type: TABLE; Schema: public; Owner: -
--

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


--
-- Name: gnl_vectors; Type: TABLE; Schema: public; Owner: -
--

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


--
-- Name: gnl_work_kv; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gnl_work_kv (
    key text NOT NULL,
    value text NOT NULL
);


--
-- Name: gnl_work_log_ord; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.gnl_work_log_ord
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: gnl_work_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gnl_work_log (
    ns text NOT NULL,
    id text NOT NULL,
    payload text NOT NULL,
    ts bigint NOT NULL,
    seq bigint DEFAULT 0 NOT NULL,
    ord bigint DEFAULT nextval('public.gnl_work_log_ord'::regclass) NOT NULL
);


--
-- Name: gnl_work_ready; Type: TABLE; Schema: public; Owner: -
--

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


--
-- Name: gnl_work_ready_lane; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gnl_work_ready_lane (
    rset text NOT NULL,
    ns text NOT NULL
);


--
-- Name: gnl_work_ready_seq_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.gnl_work_ready_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: gnl_work_ready_seq_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.gnl_work_ready_seq_seq OWNED BY public.gnl_work_ready.seq;


--
-- Name: gnl_work_seq; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gnl_work_seq (
    ns text NOT NULL,
    seq bigint NOT NULL
);


--
-- Name: gnl_working_memory; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gnl_working_memory (
    scope_id text NOT NULL,
    data text NOT NULL,
    updated_at bigint NOT NULL
);


--
-- Name: gnl_work_ready seq; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gnl_work_ready ALTER COLUMN seq SET DEFAULT nextval('public.gnl_work_ready_seq_seq'::regclass);


--
-- Data for Name: gnl_cache; Type: TABLE DATA; Schema: public; Owner: -
--



--
-- Data for Name: gnl_counters; Type: TABLE DATA; Schema: public; Owner: -
--

INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'durMs', 58);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#7', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#7', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#7', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#7', 'durMs', 58);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#7', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#7', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#7', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#7', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'durLt1s', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'durMs', 51);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'durMs', 21);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#13', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#13', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#13', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#13', 'durMs', 21);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#13', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#13', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#13', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#13', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'durMs', 19);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'durMs', 22);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#12', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#12', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#12', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#12', 'durMs', 22);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#12', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#12', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#12', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#12', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#9', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#9', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#9', 'durMs', 21);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#9', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#9', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#9', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#9', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#9', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#9', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#9', 'durMs', 21);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#9', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#9', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#9', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#9', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#3', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#3', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#3', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'durMs', 19);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#6', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#6', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#6', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#6', 'durMs', 19);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#6', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#6', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#6', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#6', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#3', 'durMs', 19);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#3', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#3', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#14', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#14', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#14', 'durMs', 19);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#14', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#14', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#14', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#14', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#14', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#14', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#14', 'durMs', 19);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#14', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#14', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#14', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#14', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('__usage__', 'costUsd', 0);
INSERT INTO public.gnl_counters VALUES ('__usage__', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('__usage__', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'modelSteps', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'runs', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'tokens', 60);
INSERT INTO public.gnl_counters VALUES ('__metrics__:all#4', 'toolCalls', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#4', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#4', 'durLt1s', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#4', 'durMs', 51);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#4', 'modelSteps', 4);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#4', 'runs', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#4', 'tokens', 60);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#4', 'toolCalls', 2);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#3', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('__metrics__:d:2026-11-15#3', 'toolCalls', 1);


--
-- Data for Name: gnl_message_batches; Type: TABLE DATA; Schema: public; Owner: -
--



--
-- Data for Name: gnl_messages; Type: TABLE DATA; Schema: public; Owner: -
--



--
-- Data for Name: gnl_meta; Type: TABLE DATA; Schema: public; Owner: -
--

INSERT INTO public.gnl_meta VALUES ('schema_version', '1');


--
-- Data for Name: gnl_observations; Type: TABLE DATA; Schema: public; Owner: -
--



--
-- Data for Name: gnl_run_journal; Type: TABLE DATA; Schema: public; Owner: -
--

INSERT INTO public.gnl_run_journal VALUES ('d1:m1:s1:swept', NULL, NULL, false, '{"json":{"at":1794789598828}}', 1794785999093, NULL, 127);
INSERT INTO public.gnl_run_journal VALUES ('e1:swept', NULL, NULL, false, '{"json":{"at":1794789598828}}', 1794785999115, NULL, 128);
INSERT INTO public.gnl_run_journal VALUES ('b1:m1:model:0', 'b1:m1', 'model', false, '{"json":{"content":[{"type":"tool-call","toolCallId":"c-0.gnl-5ih7jpai-0-0","toolName":"charge","input":"{}"}],"finishReason":{"unified":"tool-calls","raw":"tool-calls"},"usage":{"inputTokens":{"total":10,"noCache":10,"cacheRead":null,"cacheWrite":null},"outputTokens":{"total":5,"text":5,"reasoning":null}},"warnings":[],"configuredModelId":"mock-model","_v":2},"meta":{"values":{"usage.inputTokens.cacheRead":["undefined"],"usage.inputTokens.cacheWrite":["undefined"],"usage.outputTokens.reasoning":["undefined"]},"v":1}}', 1794785999130, NULL, 134);
INSERT INTO public.gnl_run_journal VALUES ('b1:m1:proc:__gnl_model_claim:0', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794785999132,"reqHash":"d9faff5233e72c41"}}', 1794785999129, NULL, 133);
INSERT INTO public.gnl_run_journal VALUES ('a1:swept', NULL, NULL, false, '{"json":{"at":1794789598828}}', 1794785998890, NULL, 115);
INSERT INTO public.gnl_run_journal VALUES ('a1:m1:swept', NULL, NULL, false, '{"json":{"at":1794789598828}}', 1794785998913, NULL, 116);
INSERT INTO public.gnl_run_journal VALUES ('b1:swept', NULL, NULL, false, '{"json":{"at":1794789598828}}', 1794785998936, NULL, 117);
INSERT INTO public.gnl_run_journal VALUES ('c1:swept', NULL, NULL, false, '{"json":{"at":1794789598828}}', 1794785998958, NULL, 118);
INSERT INTO public.gnl_run_journal VALUES ('d1:swept', NULL, NULL, false, '{"json":{"at":1794789598828}}', 1794785999018, NULL, 123);
INSERT INTO public.gnl_run_journal VALUES ('d1:m1:swept', NULL, NULL, false, '{"json":{"at":1794789598828}}', 1794785999069, NULL, 126);
INSERT INTO public.gnl_run_journal VALUES ('b1:m1:tool:c-0.gnl-5ih7jpai-0-0', 'b1:m1', 'tool', false, '{"json":{"status":"succeeded","output":{"ok":1},"argsHash":"44136fa355b3678a","toolName":"charge","idempotencyKey":"b1:m1:c-0.gnl-5ih7jpai-0-0","resolvedToolCallIds":["c-0.gnl-5ih7jpai-0-0"],"resolvedBy":[{"runId":"b1:m1","toolCallId":"c-0.gnl-5ih7jpai-0-0"}],"_v":2}}', 1794785999135, NULL, 135);
INSERT INTO public.gnl_run_journal VALUES ('b1:m1:proc:dup-charge-44136fa355b3678a', NULL, NULL, false, '{"json":{"firstToolCallId":"c-0.gnl-5ih7jpai-0-0","firstRunId":"b1:m1","at":1794785999141}}', 1794785999137, NULL, 136);
INSERT INTO public.gnl_run_journal VALUES ('c1:m1:outcome', NULL, NULL, false, '{"json":{"status":"running","at":1794785999165,"attempt":1794785999165}}', 1794785999166, NULL, 145);
INSERT INTO public.gnl_run_journal VALUES ('c1:m1:input', NULL, NULL, false, '{"json":{"at":1794785999168,"prompt":"ASK","messages":null,"system":null,"ownerKind":"unknown","hash":"39f95e37bb5f31a0","origin":"host","_v":2},"meta":{"values":{"messages":["undefined"],"system":["undefined"]},"v":1}}', 1794785999163, NULL, 144);
INSERT INTO public.gnl_run_journal VALUES ('b1:m1:input', NULL, NULL, false, '{"json":{"at":1794785999126,"prompt":"go","messages":null,"system":null,"ownerKind":"unknown","hash":"4667fec31fa17e94","origin":"host","_v":2},"meta":{"values":{"messages":["undefined"],"system":["undefined"]},"v":1}}', 1794785999121, NULL, 130);
INSERT INTO public.gnl_run_journal VALUES ('b1:m1:model:1', 'b1:m1', 'model', false, '{"json":{"content":[{"type":"text","text":"done"}],"finishReason":{"unified":"stop","raw":"stop"},"usage":{"inputTokens":{"total":10,"noCache":10,"cacheRead":null,"cacheWrite":null},"outputTokens":{"total":5,"text":5,"reasoning":null}},"warnings":[],"configuredModelId":"mock-model","_v":2},"meta":{"values":{"usage.inputTokens.cacheRead":["undefined"],"usage.inputTokens.cacheWrite":["undefined"],"usage.outputTokens.reasoning":["undefined"]},"v":1}}', 1794785999145, NULL, 139);
INSERT INTO public.gnl_run_journal VALUES ('b1:m1:proc:__gnl_model_claim:1', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794785999147,"reqHash":"1a87a6bfaec503b2"}}', 1794785999144, NULL, 138);
INSERT INTO public.gnl_run_journal VALUES ('b1:m1:usage-counted', NULL, NULL, false, '{"json":true}', 1794785999148, NULL, 140);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__done:b1:m1', NULL, NULL, false, '{"json":{"at":1794785999153}}', 1794785999153, NULL, 141);
INSERT INTO public.gnl_run_journal VALUES ('__metrics__run:b1:m1', NULL, NULL, false, '{"json":{"runId":"b1:m1","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794785999126,"durationMs":19,"finalizedAt":1794785999153}}', 1794785999154, NULL, 142);
INSERT INTO public.gnl_run_journal VALUES ('b1:m1:outcome', NULL, NULL, false, '{"json":{"status":"completed","at":1794785999156,"attempt":1794785999123}}', 1794785999124, NULL, 131);
INSERT INTO public.gnl_run_journal VALUES ('c1:m1:model:0', 'c1:m1', 'model', false, '{"json":{"content":[{"type":"tool-call","toolCallId":"c-0.gnl-480gqsod-0-0","toolName":"book","input":"{}"}],"finishReason":{"unified":"tool-calls","raw":"tool-calls"},"usage":{"inputTokens":{"total":10,"noCache":10,"cacheRead":null,"cacheWrite":null},"outputTokens":{"total":5,"text":5,"reasoning":null}},"warnings":[],"configuredModelId":"mock-model","_v":2},"meta":{"values":{"usage.inputTokens.cacheRead":["undefined"],"usage.inputTokens.cacheWrite":["undefined"],"usage.outputTokens.reasoning":["undefined"]},"v":1}}', 1794785999173, NULL, 148);
INSERT INTO public.gnl_run_journal VALUES ('c1:m1:proc:__gnl_model_claim:0', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794785999174,"reqHash":"4ba84ade5a48a61b"}}', 1794785999172, NULL, 147);
INSERT INTO public.gnl_run_journal VALUES ('c1:m1:tool:c-0.gnl-480gqsod-0-0', 'c1:m1', 'tool', true, '{"json":{"status":"suspended","output":{"__gnl_suspend":{"toolCallId":"c-0.gnl-480gqsod-0-0","toolName":"book","args":{},"reason":"''book'' requires explicit confirmation before it runs.","kind":"confirm","needs":"confirm"}},"toolName":"book","idempotencyKey":"c1:m1:c-0.gnl-480gqsod-0-0","_v":2}}', 1794785999177, NULL, 149);


--
-- Data for Name: gnl_runs; Type: TABLE DATA; Schema: public; Owner: -
--

INSERT INTO public.gnl_runs VALUES ('b1:m1', 2, 1, 0, NULL, 'completed', 1794785999121, 1794785999156, NULL, '');
INSERT INTO public.gnl_runs VALUES ('c1:m1', 1, 1, 1, 'running', 'suspended', 1794785999163, 1794785999177, NULL, '');


--
-- Data for Name: gnl_threads; Type: TABLE DATA; Schema: public; Owner: -
--



--
-- Data for Name: gnl_vectors; Type: TABLE DATA; Schema: public; Owner: -
--



--
-- Data for Name: gnl_work_kv; Type: TABLE DATA; Schema: public; Owner: -
--



--
-- Data for Name: gnl_work_log; Type: TABLE DATA; Schema: public; Owner: -
--



--
-- Data for Name: gnl_work_ready; Type: TABLE DATA; Schema: public; Owner: -
--



--
-- Data for Name: gnl_work_ready_lane; Type: TABLE DATA; Schema: public; Owner: -
--



--
-- Data for Name: gnl_work_seq; Type: TABLE DATA; Schema: public; Owner: -
--



--
-- Data for Name: gnl_working_memory; Type: TABLE DATA; Schema: public; Owner: -
--



--
-- Name: gnl_run_journal_ord; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.gnl_run_journal_ord', 149, true);


--
-- Name: gnl_work_log_ord; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.gnl_work_log_ord', 1, false);


--
-- Name: gnl_work_ready_seq_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.gnl_work_ready_seq_seq', 1, false);


--
-- Name: gnl_cache gnl_cache_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gnl_cache
    ADD CONSTRAINT gnl_cache_pkey PRIMARY KEY (key);


--
-- Name: gnl_counters gnl_counters_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gnl_counters
    ADD CONSTRAINT gnl_counters_pkey PRIMARY KEY (key, field);


--
-- Name: gnl_message_batches gnl_message_batches_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gnl_message_batches
    ADD CONSTRAINT gnl_message_batches_pkey PRIMARY KEY (thread_id, batch_key);


--
-- Name: gnl_messages gnl_messages_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gnl_messages
    ADD CONSTRAINT gnl_messages_pkey PRIMARY KEY (thread_id, seq);


--
-- Name: gnl_meta gnl_meta_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gnl_meta
    ADD CONSTRAINT gnl_meta_pkey PRIMARY KEY (k);


--
-- Name: gnl_observations gnl_observations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gnl_observations
    ADD CONSTRAINT gnl_observations_pkey PRIMARY KEY (thread_id);


--
-- Name: gnl_run_journal gnl_run_journal_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gnl_run_journal
    ADD CONSTRAINT gnl_run_journal_pkey PRIMARY KEY (key);


--
-- Name: gnl_runs gnl_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gnl_runs
    ADD CONSTRAINT gnl_runs_pkey PRIMARY KEY (run_id);


--
-- Name: gnl_threads gnl_threads_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gnl_threads
    ADD CONSTRAINT gnl_threads_pkey PRIMARY KEY (id);


--
-- Name: gnl_vectors gnl_vectors_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gnl_vectors
    ADD CONSTRAINT gnl_vectors_pkey PRIMARY KEY (id);


--
-- Name: gnl_work_kv gnl_work_kv_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gnl_work_kv
    ADD CONSTRAINT gnl_work_kv_pkey PRIMARY KEY (key);


--
-- Name: gnl_work_log gnl_work_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gnl_work_log
    ADD CONSTRAINT gnl_work_log_pkey PRIMARY KEY (ns, id);


--
-- Name: gnl_work_ready_lane gnl_work_ready_lane_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gnl_work_ready_lane
    ADD CONSTRAINT gnl_work_ready_lane_pkey PRIMARY KEY (rset, ns);


--
-- Name: gnl_work_ready gnl_work_ready_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gnl_work_ready
    ADD CONSTRAINT gnl_work_ready_pkey PRIMARY KEY (rset, id);


--
-- Name: gnl_work_seq gnl_work_seq_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gnl_work_seq
    ADD CONSTRAINT gnl_work_seq_pkey PRIMARY KEY (ns);


--
-- Name: gnl_working_memory gnl_working_memory_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gnl_working_memory
    ADD CONSTRAINT gnl_working_memory_pkey PRIMARY KEY (scope_id);


--
-- Name: gnl_run_journal_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gnl_run_journal_owner ON public.gnl_run_journal USING btree (owner, key) WHERE (key ~~ '%thread:%:owner'::text);


--
-- Name: gnl_run_journal_run; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gnl_run_journal_run ON public.gnl_run_journal USING btree (run_id, created_at);


--
-- Name: gnl_runs_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gnl_runs_created ON public.gnl_runs USING btree (created_at, run_id);


--
-- Name: gnl_runs_open; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gnl_runs_open ON public.gnl_runs USING btree (created_at, run_id) WHERE (status <> 'completed'::text);


--
-- Name: gnl_runs_resource; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gnl_runs_resource ON public.gnl_runs USING btree (resource_id, created_at, run_id);


--
-- Name: gnl_runs_status; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gnl_runs_status ON public.gnl_runs USING btree (status, created_at, run_id) WHERE (status <> 'completed'::text);


--
-- Name: gnl_runs_thread; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gnl_runs_thread ON public.gnl_runs USING btree (thread_id, created_at, run_id);


--
-- Name: gnl_runs_updated; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gnl_runs_updated ON public.gnl_runs USING btree (updated_at);


--
-- Name: gnl_threads_res; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gnl_threads_res ON public.gnl_threads USING btree (resource_id, updated_at);


--
-- Name: gnl_vectors_doc; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gnl_vectors_doc ON public.gnl_vectors USING btree (doc);


--
-- Name: gnl_work_log_ns; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gnl_work_log_ns ON public.gnl_work_log USING btree (ns, ts);


--
-- Name: gnl_work_log_seq; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gnl_work_log_seq ON public.gnl_work_log USING btree (ns, seq, ts, id);


--
-- Name: gnl_work_ready_held; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gnl_work_ready_held ON public.gnl_work_ready USING btree (rset, hold);


--
-- Name: gnl_work_ready_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gnl_work_ready_id ON public.gnl_work_ready USING btree (id);


--
-- Name: gnl_work_ready_ns; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gnl_work_ready_ns ON public.gnl_work_ready USING btree (rset, ns, rnk);


--
-- Name: gnl_work_ready_take; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gnl_work_ready_take ON public.gnl_work_ready USING btree (rset, rnk, seq) WHERE (hold IS NULL);


--
-- Name: gnl_run_journal gnl_owner_unplace; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER gnl_owner_unplace BEFORE UPDATE ON public.gnl_run_journal FOR EACH ROW WHEN ((old.owner IS NOT NULL)) EXECUTE FUNCTION public.gnl_owner_unplace();


--
-- Name: gnl_run_journal gnl_run_unplace; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER gnl_run_unplace AFTER INSERT OR UPDATE OF value ON public.gnl_run_journal FOR EACH ROW WHEN ((new.key ~~ '%:input'::text)) EXECUTE FUNCTION public.gnl_run_unplace();


--
-- PostgreSQL database dump complete
--


