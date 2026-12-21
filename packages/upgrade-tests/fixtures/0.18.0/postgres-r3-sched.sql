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

INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#4', 'durMs', 48);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#4', 'modelSteps', 4);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#4', 'runs', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#11', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#11', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#11', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#11', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#11', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#11', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#11', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#11', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#11', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#11', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#11', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#11', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#11', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#11', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#8', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#8', 'durLt1s', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#8', 'durMs', 44);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#14', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#14', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#14', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#14', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#14', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#14', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#14', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#14', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#14', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#14', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#14', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#14', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#14', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#14', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#8', 'modelSteps', 4);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#8', 'runs', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#8', 'tokens', 60);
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
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#8', 'toolCalls', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#8', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#8', 'durLt1s', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#8', 'durMs', 44);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#8', 'modelSteps', 4);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#8', 'runs', 2);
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
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#8', 'tokens', 60);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#8', 'toolCalls', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#4', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#4', 'durLt1s', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#4', 'tokens', 60);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#4', 'toolCalls', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#4', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#4', 'durLt1s', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#4', 'durMs', 48);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#4', 'modelSteps', 4);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#4', 'runs', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#4', 'tokens', 60);
INSERT INTO public.gnl_counters VALUES ('org:acme:__usage__', 'costUsd', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__usage__', 'runs', 9);
INSERT INTO public.gnl_counters VALUES ('org:acme:__usage__', 'tokens', 270);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#15', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#15', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#15', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#15', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#15', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#15', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:all#15', 'toolCalls', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#15', 'costUsdMicros', 0);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#15', 'durLt1s', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#15', 'durMs', 16);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#15', 'modelSteps', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#4', 'toolCalls', 2);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#15', 'runs', 1);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#15', 'tokens', 30);
INSERT INTO public.gnl_counters VALUES ('org:acme:__metrics__:d:2026-11-16#15', 'toolCalls', 1);

INSERT INTO public.gnl_meta VALUES ('schema_version', '1');

INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__done:sched:~o~acme::tick:0', NULL, NULL, false, '{"json":{"at":1794225600035}}', 1794225600036, NULL, 17);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__run:sched:~o~acme::tick:0', NULL, NULL, false, '{"json":{"runId":"sched:~o~acme::tick:0","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225600014,"durationMs":16,"finalizedAt":1794798426714}}', 1794225600037, NULL, 18);
INSERT INTO public.gnl_run_journal VALUES ('sched:~o~acme::tick:0:fire:lock', NULL, NULL, false, '{"json":{"owner":"sched-cx4dcp","expires":0,"token":"00000000-0000-4000-8000-000000000002"}}', 1794225600002, NULL, 3);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__done:sched:~o~acme::tick:1', NULL, NULL, false, '{"json":{"at":1794225600073}}', 1794225600074, NULL, 33);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__run:sched:~o~acme::tick:1', NULL, NULL, false, '{"json":{"runId":"sched:~o~acme::tick:1","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225600052,"durationMs":16,"finalizedAt":1794798426856}}', 1794225600075, NULL, 34);
INSERT INTO public.gnl_run_journal VALUES ('sched:~o~acme::tick:1:fire:lock', NULL, NULL, false, '{"json":{"owner":"sched-2oh2vc","expires":0,"token":"00000000-0000-4000-8000-000000000006"}}', 1794225600040, NULL, 19);
INSERT INTO public.gnl_run_journal VALUES ('sched:~o~acme::tick:2:fire:lock', NULL, NULL, false, '{"json":{"owner":"sched-6g0as2","expires":0,"token":"00000000-0000-4000-8000-000000000009"}}', 1794225600078, NULL, 35);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__done:sched:~o~acme::tick:2', NULL, NULL, false, '{"json":{"at":1794225600111}}', 1794225600112, NULL, 49);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__run:sched:~o~acme::tick:2', NULL, NULL, false, '{"json":{"runId":"sched:~o~acme::tick:2","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225600090,"durationMs":16,"finalizedAt":1794798427024}}', 1794225600113, NULL, 50);
INSERT INTO public.gnl_run_journal VALUES ('sched:~o~acme::tick:4:fire:lock', NULL, NULL, false, '{"json":{"owner":"sched-ea8wnt","expires":0,"token":"00000000-0000-4000-8000-00000000000f"}}', 1794225600154, NULL, 67);
INSERT INTO public.gnl_run_journal VALUES ('sched:def:~o~acme::tick:6:cfg', NULL, NULL, false, '{"json":{"name":"wf","input":null,"kind":"at","value":1800000020000,"maxAttempts":5,"orgId":"acme"},"meta":{"values":{"input":["undefined"]},"v":1}}', 1794225600230, NULL, 99);
INSERT INTO public.gnl_run_journal VALUES ('sched:def:~o~acme::tick:8:fire', NULL, NULL, false, '{"json":{"name":"wf","input":null,"kind":"at","value":1800000020000,"maxAttempts":5,"orgId":"acme"},"meta":{"values":{"input":["undefined"]},"v":1}}', 1794225600232, NULL, 101);
INSERT INTO public.gnl_run_journal VALUES ('sched:~o~acme::tick:6:cfg:0:fire:lock', NULL, NULL, false, '{"json":{"owner":"sched-3poqht","expires":0,"token":"00000000-0000-4000-8000-000000000015"}}', 1794225600234, NULL, 103);
INSERT INTO public.gnl_run_journal VALUES ('sched:state:~o~acme::tick:6:cfg', NULL, NULL, false, '{"json":{"nextRunAt":1800000020000,"attempts":0,"fireCount":0,"status":"done","of":"0afbffd95f21fdcb","slot":1800000020000,"resumeAt":1800000020000}}', 1794225600231, NULL, 100);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__done:sched:~o~acme::tick:8:fire:0', NULL, NULL, false, '{"json":{"at":1794225600292}}', 1794225600294, NULL, 128);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__run:sched:~o~acme::tick:8:fire:0', NULL, NULL, false, '{"json":{"runId":"sched:~o~acme::tick:8:fire:0","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225600255,"durationMs":28,"finalizedAt":1794798428131}}', 1794225600295, NULL, 129);
INSERT INTO public.gnl_run_journal VALUES ('sched:state:~o~acme::tick:8:fire', NULL, NULL, false, '{"json":{"nextRunAt":1800000020000,"attempts":0,"fireCount":0,"status":"done","of":"0afbffd95f21fdcb","slot":1800000020000,"resumeAt":1800000020000}}', 1794225600233, NULL, 102);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:sched:~o~acme::tick:7:0:tool:c-0.gnl-f4gr3e23-0-0', 'org:acme:sched:~o~acme::tick:7:0', 'tool', false, '{"json":{"status":"succeeded","output":{"ok":1},"argsHash":"44136fa355b3678a","toolName":"charge","idempotencyKey":"org:acme:sched:~o~acme::tick:7:0:c-0.gnl-f4gr3e23-0-0","resolvedToolCallIds":["c-0.gnl-f4gr3e23-0-0"],"resolvedBy":[{"runId":"sched:~o~acme::tick:7:0","toolCallId":"c-0.gnl-f4gr3e23-0-0"}],"_v":2}}', 1794225600342, NULL, 153);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:sched:~o~acme::tick:7:0:proc:dup-charge-44136fa355b3678a', NULL, NULL, false, '{"json":{"firstToolCallId":"c-0.gnl-f4gr3e23-0-0","firstRunId":"sched:~o~acme::tick:7:0","at":1794798428973}}', 1794225600344, NULL, 154);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__done:sched:~o~acme::tick:4', NULL, NULL, false, '{"json":{"at":1794225600187}}', 1794225600188, NULL, 81);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__run:sched:~o~acme::tick:4', NULL, NULL, false, '{"json":{"runId":"sched:~o~acme::tick:4","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225600166,"durationMs":16,"finalizedAt":1794798427487}}', 1794225600189, NULL, 82);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__done:sched:~o~acme::tick:3', NULL, NULL, false, '{"json":{"at":1794225600149}}', 1794225600150, NULL, 65);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__run:sched:~o~acme::tick:3', NULL, NULL, false, '{"json":{"runId":"sched:~o~acme::tick:3","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225600128,"durationMs":16,"finalizedAt":1794798427257}}', 1794225600151, NULL, 66);
INSERT INTO public.gnl_run_journal VALUES ('sched:~o~acme::tick:3:fire:lock', NULL, NULL, false, '{"json":{"owner":"sched-lwbr30","expires":0,"token":"00000000-0000-4000-8000-00000000000c"}}', 1794225600116, NULL, 51);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__done:sched:~o~acme::tick:5', NULL, NULL, false, '{"json":{"at":1794225600225}}', 1794225600226, NULL, 97);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__run:sched:~o~acme::tick:5', NULL, NULL, false, '{"json":{"runId":"sched:~o~acme::tick:5","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225600204,"durationMs":16,"finalizedAt":1794798427698}}', 1794225600227, NULL, 98);
INSERT INTO public.gnl_run_journal VALUES ('sched:~o~acme::tick:5:fire:lock', NULL, NULL, false, '{"json":{"owner":"sched-vsuaud","expires":0,"token":"00000000-0000-4000-8000-000000000012"}}', 1794225600192, NULL, 83);
INSERT INTO public.gnl_run_journal VALUES ('sched:~o~acme::tick:8:fire:0:fire:lock', NULL, NULL, false, '{"json":{"owner":"sched-3poqht","expires":0,"token":"00000000-0000-4000-8000-000000000017"}}', 1794225600238, NULL, 105);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:sched:~o~acme::tick:7:0:model:0', 'org:acme:sched:~o~acme::tick:7:0', 'model', false, '{"json":{"content":[{"type":"tool-call","toolCallId":"c-0.gnl-f4gr3e23-0-0","toolName":"charge","input":"{}"}],"finishReason":{"unified":"tool-calls","raw":"tool-calls"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225600338, NULL, 152);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:sched:~o~acme::tick:7:0:proc:__gnl_model_claim:0', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225600340,"reqHash":"458126a1b8d3ac5e"}}', 1794225600337, NULL, 151);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:sched:~o~acme::tick:7:0:model:1', 'org:acme:sched:~o~acme::tick:7:0', 'model', false, '{"json":{"content":[{"type":"text","text":"done"}],"finishReason":{"unified":"stop","raw":"stop"},"usage":{"inputTokens":{"total":10,"noCache":10},"outputTokens":{"total":5,"text":5}},"warnings":[],"configuredModelId":"mock","_v":2}}', 1794225600349, NULL, 157);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:sched:~o~acme::tick:7:0:proc:__gnl_model_claim:1', NULL, NULL, false, '{"json":{"status":"succeeded","startedAt":1794225600351,"reqHash":"0cb0b53f6937d66d"}}', 1794225600348, NULL, 156);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:sched:~o~acme::tick:7:0:usage-counted', NULL, NULL, false, '{"json":true}', 1794225600353, NULL, 158);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__done:sched:~o~acme::tick:7:0', NULL, NULL, false, '{"json":{"at":1794225600354}}', 1794225600355, NULL, 159);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__run:sched:~o~acme::tick:7:0', NULL, NULL, false, '{"json":{"runId":"sched:~o~acme::tick:7:0","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225600333,"durationMs":16,"finalizedAt":1794798429051}}', 1794225600356, NULL, 160);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__done:sched:~o~acme::tick:6:cfg:0', NULL, NULL, false, '{"json":{"at":1794225600305}}', 1794225600306, NULL, 133);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:__metrics__run:sched:~o~acme::tick:6:cfg:0', NULL, NULL, false, '{"json":{"runId":"sched:~o~acme::tick:6:cfg:0","status":"completed","costUsd":0,"totalTokens":30,"modelSteps":2,"toolCalls":1,"startTs":1794225600267,"durationMs":32,"finalizedAt":1794798428199}}', 1794225600307, NULL, 134);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:sched:~o~acme::tick:0:swept', NULL, NULL, false, '{"json":{"at":1794312000310}}', 1794225600311, NULL, 135);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:sched:~o~acme::tick:1:swept', NULL, NULL, false, '{"json":{"at":1794312000310}}', 1794225600312, NULL, 136);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:sched:~o~acme::tick:2:swept', NULL, NULL, false, '{"json":{"at":1794312000310}}', 1794225600313, NULL, 137);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:sched:~o~acme::tick:3:swept', NULL, NULL, false, '{"json":{"at":1794312000310}}', 1794225600314, NULL, 138);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:sched:~o~acme::tick:4:swept', NULL, NULL, false, '{"json":{"at":1794312000310}}', 1794225600315, NULL, 139);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:sched:~o~acme::tick:5:swept', NULL, NULL, false, '{"json":{"at":1794312000310}}', 1794225600316, NULL, 140);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:sched:~o~acme::tick:8:fire:0:swept', NULL, NULL, false, '{"json":{"at":1794312000310}}', 1794225600317, NULL, 141);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:sched:~o~acme::tick:6:cfg:0:swept', NULL, NULL, false, '{"json":{"at":1794312000310}}', 1794225600318, NULL, 142);
INSERT INTO public.gnl_run_journal VALUES ('sched:def:~o~acme::tick:7', NULL, NULL, false, '{"json":{"name":"wf","input":null,"kind":"at","value":1800000030000,"maxAttempts":5,"orgId":"acme"},"meta":{"values":{"input":["undefined"]},"v":1}}', 1794225600319, NULL, 143);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:sched:~o~acme::tick:7:0:fire:at', NULL, NULL, false, '{"json":1800000030000}', 1794225600328, NULL, 148);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:sched:~o~acme::tick:7:0:input', NULL, NULL, false, '{"json":{"at":1794225600333,"prompt":"fire","messages":null,"system":null,"ownerKind":"unknown","hash":"d28f17ba61f3001c","origin":"host","_v":2},"meta":{"values":{"messages":["undefined"],"system":["undefined"]},"v":1}}', 1794225600326, NULL, 147);
INSERT INTO public.gnl_run_journal VALUES ('org:acme:sched:~o~acme::tick:7:0:outcome', NULL, NULL, false, '{"json":{"status":"completed","at":1794798429062,"attempt":1794798428854}}', 1794225600331, NULL, 149);
INSERT INTO public.gnl_run_journal VALUES ('sched:state:~o~acme::tick:7', NULL, NULL, false, '{"json":{"nextRunAt":1800000030000,"attempts":0,"fireCount":0,"status":"done","of":"443e2e73ce967354","slot":1800000030000,"resumeAt":1800000030000}}', 1794225600320, NULL, 144);
INSERT INTO public.gnl_run_journal VALUES ('sched:~o~acme::tick:7:0:fire:lock', NULL, NULL, false, '{"json":{"owner":"sched-3a148w","expires":0,"token":"00000000-0000-4000-8000-00000000001b"}}', 1794225600321, NULL, 145);

INSERT INTO public.gnl_runs VALUES ('org:acme:sched:~o~acme::tick:7:0', 2, 1, 0, NULL, 'completed', 1794225600327, 1794225600358, NULL, '');

SELECT pg_catalog.setval('public.gnl_run_journal_ord', 160, true);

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
