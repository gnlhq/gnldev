# The table model of gnl's store: one model, five schema files.
# Emits postgres.sql, mysql.sql, mariadb.sql, sqlite.sql and mongodb.js from the same model.
# Run from this directory: python3 -I generate.py .
# The check `node scripts/check-ddl.mjs` regenerates the five files and fails when they differ from the checked-in ones.
# Codes in comments (TC, PL, R, IN ...) name the design decisions each choice follows.
import sys, os

# The store format these files create: STORE_FORMAT in store/schema/types.ts (scripts/check-ddl.mjs compares the two).
STORE_FORMAT = 2

# ---------------------------------------------------------------- column kinds
# id     : id or key text, 191 characters (R0b): PG text COLLATE "C", MySQL VARBINARY(764)
# id320  : staff ids and e-mail keys (§7c): VARBINARY(1280)
# id255  : store_facts.fact_key, staff_audit.id (§7b P9-21): VARBINARY(1020)
# enum   : a short value read to decide, compared byte for byte: VARBINARY(32) on MySQL
# day    : daily_stats.day, '' = all time: VARBINARY(40)
# text   : unbounded text (developer or display): PG text, MySQL LONGBLOB (R0b, "as today")
# opaque : an opaque payload, the payload codec's superjson text (PL132): PG text (jsonb refuses U+0000, even escaped), else as json
# json   : JSON: PG jsonb, MySQL JSON, MariaDB JSON (LONGTEXT + JSON_VALID), SQLite TEXT, MongoDB any
# h32    : a fixed 32-byte digest (sha256 / HMAC-SHA256) as raw bytes (TC11): bytea / BINARY(32) / BLOB / BinData
# hvar   : a digest whose length the design does not fix, raw bytes (TC11): bytea / VARBINARY(64) / BLOB
# h16or32: mcp_pins.description_hash, 8 or 32 bytes (hash_len 16 or 64 hex): bytea / VARBINARY(32) / BLOB
# tok32  : 128 random bits as 32 hex characters (§5 row_id, hold_token): PG text COLLATE "C", MySQL BINARY(32)
# bytes  : opaque bytes (suggestions.vector): bytea / LONGBLOB / BLOB
# ts     : the one time type (§1 THE TIME TYPE): timestamptz / DATETIME(6) UTC / INTEGER ms / Date
# big, int, bool
# small  : observations.level (TC24): smallint / SMALLINT / INTEGER / int
# usd6   : no column uses it since PL111b (27 Nov 2026: budget_usd_limit moved to usd9, the spend's scale); kept as a kind
# usd9   : the spend columns (TC19) and budget_usd_limit (PL111b): NUMERIC(20,9) / DECIMAL(20,9) / INTEGER nano-dollars / Decimal128
# On SQLite every money column is INTEGER nano-dollars (TC19), so one store never compares two units.
# ms     : a duration in milliseconds: bigint
# dbl    : counters.value (PL77a), a double as today's gnl_counters: double precision / DOUBLE / REAL / double
TYPES = {
    'pg': {'id': 'text COLLATE "C"', 'id320': 'text COLLATE "C"', 'id255': 'text COLLATE "C"', 'enum': 'text',
           'day': 'text COLLATE "C"', 'text': 'text', 'json': 'jsonb', 'opaque': 'text', 'h32': 'bytea', 'hvar': 'bytea',
           'h16or32': 'bytea', 'tok32': 'text COLLATE "C"', 'bytes': 'bytea', 'ts': 'timestamptz', 'big': 'bigint',
           'int': 'integer', 'small': 'smallint', 'bool': 'boolean', 'usd6': 'numeric(18,6)', 'usd9': 'numeric(20,9)',
           'ms': 'bigint', 'dbl': 'double precision'},
    'my': {'id': 'VARBINARY(764)', 'id320': 'VARBINARY(1280)', 'id255': 'VARBINARY(1020)', 'enum': 'VARBINARY(32)',
           'day': 'VARBINARY(40)', 'text': 'LONGBLOB', 'json': 'JSON', 'opaque': 'JSON', 'h32': 'BINARY(32)',
           'hvar': 'VARBINARY(64)', 'h16or32': 'VARBINARY(32)', 'tok32': 'BINARY(32)', 'bytes': 'LONGBLOB',
           'ts': 'DATETIME(6)', 'big': 'BIGINT', 'int': 'INT', 'small': 'SMALLINT', 'bool': 'TINYINT(1)',
           'usd6': 'DECIMAL(18,6)', 'usd9': 'DECIMAL(20,9)', 'ms': 'BIGINT', 'dbl': 'DOUBLE'},
    'sq': {'id': 'TEXT', 'id320': 'TEXT', 'id255': 'TEXT', 'enum': 'TEXT', 'day': 'TEXT', 'text': 'TEXT',
           'json': 'TEXT', 'opaque': 'TEXT', 'h32': 'BLOB', 'hvar': 'BLOB', 'h16or32': 'BLOB', 'tok32': 'TEXT', 'bytes': 'BLOB',
           'ts': 'INTEGER', 'big': 'INTEGER', 'int': 'INTEGER', 'small': 'INTEGER', 'bool': 'INTEGER', 'usd6': 'INTEGER',
           'usd9': 'INTEGER', 'ms': 'INTEGER', 'dbl': 'REAL'},
}
TYPES['ma'] = dict(TYPES['my'])
# TC23: times date, digests binData, money decimal, counters and seq long, booleans bool, ids and text string,
# JSON columns no bsonType.
MONGO_TYPE = {'id': 'string', 'id320': 'string', 'id255': 'string', 'enum': 'string', 'day': 'string',
              'text': 'string', 'json': None, 'opaque': None, 'h32': 'binData', 'hvar': 'binData', 'h16or32': 'binData', 'tok32': 'string',
              'bytes': 'binData', 'ts': 'date', 'big': 'long', 'int': 'int', 'small': 'int', 'bool': 'bool',
              'usd6': 'decimal', 'usd9': 'decimal', 'ms': 'long', 'dbl': 'double'}


class C:
    def __init__(self, name, kind, null, default=None, ins=None, ge=None, gt=None, inl=None):
        self.name, self.kind, self.null, self.default = name, kind, null, default
        self.ins, self.ge, self.gt, self.inl = ins, ge, gt, inl   # single-column CHECKs (Mongo can hold them)


def nn(name, kind, default=None, **kw):
    return C(name, kind, False, default, **kw)


def op(name, kind, **kw):
    return C(name, kind, True, None, **kw)


class Ix:
    """pg: columns (+ where). sq: same as pg unless given. my: None = same columns and no predicate
    (only allowed when where is None), a list = the MySQL/MariaDB columns, 'SKIP: reason' = not created there.
    mg: None = MySQL form ascending; dict(keys=[...], partial={...}) = explicit; 'SKIP: reason'."""

    def __init__(self, name, cols, where=None, unique=False, my=None, sq=None, mg=None, note=''):
        self.name, self.cols, self.where, self.unique = name, cols, where, unique
        self.my, self.sq, self.mg, self.note = my, sq, mg, note


class T:
    def __init__(self, name, pkg, sec, cols, pk, checks=(), idx=(), fks=(), gen=None, mysql_only=(), mongo_only=(),
                 mongo_not_held=(), mongo_extra=None, mongo_held=()):
        self.name, self.pkg, self.sec, self.cols, self.pk = name, pkg, sec, cols, pk
        self.checks, self.idx, self.fks, self.gen = list(checks), list(idx), list(fks), gen
        self.mysql_only, self.mongo_only, self.mongo_not_held = list(mysql_only), list(mongo_only), list(mongo_not_held)
        self.mongo_extra, self.mongo_held = mongo_extra, list(mongo_held)


TABLES = []
add = TABLES.append
LIVE_ORG = 'org_id'


def sub_ix(t, col='subject_id'):
    # §9b: the erasure index of every table on R2's list; MySQL/MariaDB and MongoDB the full index (§8b)
    return Ix('%s_%s' % (t, col), ['org_id', col], where='%s IS NOT NULL' % col, my=['org_id', col])


def btw(name, vals):  # nullable IN
    return vals


# R5: a record never admitted with outcome NULL (a birth record opened ahead of its work) derives 'pending';
# an admitted run with outcome NULL derives 'completed' (TC21). A RUN THAT ENDED READS ITS ENDING, whatever still waits under
# it (store format 2; format 1 read `suspended` there): suspended_count and waiting_children say what waits.
STATUS_EXPR = ("CASE WHEN outcome = 'canceled' THEN 'canceled' WHEN outcome = 'failed' THEN 'failed' "
               "WHEN outcome = 'completed' THEN 'completed' WHEN suspended_count > 0 THEN 'suspended' WHEN outcome = 'running' THEN 'running' "
               "WHEN outcome IS NULL AND admitted_at IS NULL THEN 'pending' ELSE 'completed' END")

# ================================================================ §3 people and conversations
add(T('organizations', 'core', '§3', [
    nn('org_id', 'id'), nn('status', 'enum', ins=('active', 'purging', 'purged')),
    nn('created_at', 'ts'), op('purged_at', 'ts'), op('label', 'text'), op('registered_at', 'ts'),
    nn('adopted_root', 'bool', 'false')], ['org_id'],
    idx=[Ix('organizations_purging', ['status'], where="status = 'purging'", my=['status'],
            note='§8b marked parent, global (R3)')]))

add(T('org_settings', 'core', '§3', [
    nn('org_id', 'id'), op('budget_usd_limit', 'usd9'), op('budget_token_limit', 'big')],  # updated_at DROPPED (PL95b, §9g.4: no reader)
    ['org_id']))

add(T('mark_intents', 'core', '§3', [
    nn('org_id', 'id'), nn('subject_id', 'id'), nn('kind', 'enum', ins=('erasing', 'purging')), nn('set_at', 'ts')],
    ['org_id', 'subject_id']))

add(T('subjects', 'core', '§3, §7d', [
    nn('org_id', 'id'), nn('subject_id', 'id'), nn('state', 'enum', ins=('active', 'erasing')),
    nn('created_at', 'ts'), op('erasure_id', 'id'), op('erasing_since', 'ts'), op('erased_by', 'id')],
    ['org_id', 'subject_id'], checks=["(state = 'erasing') = (erasure_id IS NOT NULL)"],
    idx=[Ix('subjects_erasing', ['state'], where="state = 'erasing'", my=['state'], note='§8b marked parent, global')],
    mongo_not_held=["(state = 'erasing') = (erasure_id IS NOT NULL): two fields"]))

add(T('erasures', 'core', '§3, §7d', [
    nn('org_id', 'id'), nn('erasure_id', 'id'), nn('subject_hmac', 'h32'), nn('key_id', 'id'),
    nn('requested_at', 'ts'), nn('finished_at', 'ts'), nn('erased_by', 'id'), nn('counts', 'text')],
    ['org_id', 'erasure_id'], idx=[Ix('erasures_subject_hmac', ['org_id', 'subject_hmac']),
                                   Ix('erasures_key_id', ['key_id'],
                                      note='global, an R3 exception (TC26): the boot check; key_id is NOT NULL here, '
                                           'so the index is plain on every store')]))

add(T('threads', 'core', '§3, §3b.1', [
    nn('org_id', 'id'), nn('thread_id', 'id'), nn('state', 'enum', "'live'", ins=('building', 'live', 'deleting')),
    nn('owner_kind', 'enum', ins=('user', 'staff', 'anonymous', 'unnamed')), op('owner_subject_id', 'id'),
    nn('owner_backfilled', 'bool'), nn('owner_underivable', 'bool'), nn('owner_assigned', 'bool'),
    op('title', 'text'), op('metadata', 'opaque'), op('parent_thread_id', 'id'), nn('incarnation', 'id'),
    nn('created_at', 'ts'), nn('updated_at', 'ts'),  # PL95d, §9g.3: ThreadRecord.updatedAt, today's meaning
    nn('last_activity_at', 'ts'),
    op('turn_run_id', 'id'), op('turn_parent_run_id', 'id'), op('turn_at', 'ts'),
    nn('next_seq', 'big', '1', ge=1), nn('om_observed_seq', 'big', '0'), nn('om_observe_seq', 'big', '0'),
    nn('om_reflect_seq', 'big', '0'),
    nn('om_next_pos', 'big', '0'),  # PL108d: the observations' position counter (observations.pos)
    op('taint_at', 'ts'), op('taint_source', 'text'), op('taint_tool_call_id', 'id'), op('taint_tool_name', 'id'),
    op('taint_reason', 'text'), op('taint_prov', 'json'), op('taint_prov_overflow', 'bool')], ['org_id', 'thread_id'],
    checks=['om_observed_seq < next_seq'],
    idx=[Ix('threads_owner', ['org_id', 'owner_subject_id', 'last_activity_at', 'thread_id']),
         Ix('threads_activity', ['org_id', 'last_activity_at', 'thread_id']),
         Ix('threads_port_owner', ['org_id', 'owner_subject_id', 'updated_at', 'thread_id'],
            note='PL108c: MemoryStore.listThreads({ resourceId }) ORDER BY updated_at DESC, id'),
         Ix('threads_port_all', ['org_id', 'updated_at', 'thread_id'],
            note='PL108c: MemoryStore.listThreads() with no resourceId'),
         Ix('threads_building', ['org_id', 'last_activity_at'], where="state = 'building'",
            my=['org_id', 'state', 'last_activity_at']),
         Ix('threads_deleting', ['state'], where="state = 'deleting'", my=['state'], note='§8b marked parent, global')],
    mongo_not_held=['om_observed_seq < next_seq: two fields (checked in the transaction, §3b.4 STORES THAT DIFFER)']))

# ================================================================ §3b.2 conversation and memory
add(T('messages', 'memory', '§3b.2', [
    nn('org_id', 'id'), nn('thread_id', 'id'), nn('seq', 'big', ge=1), op('run_id', 'id'), nn('role', 'text'),
    nn('content', 'opaque'), op('text', 'text'), op('embedding', 'json'), op('metadata', 'opaque'), nn('created_at', 'ts')],
    ['org_id', 'thread_id', 'seq'], fks=[(['org_id', 'thread_id'], 'threads', ['org_id', 'thread_id'])]))

add(T('message_batches', 'memory', '§3b.2', [
    nn('org_id', 'id'), nn('thread_id', 'id'), nn('kind', 'enum', ins=('turn', 'import', 'clone')), nn('batch_key', 'id'),
    op('seq_from', 'big'), op('seq_to', 'big'), op('cursor', 'big'), op('source_incarnation', 'id'),
    op('dest_incarnation', 'id'), op('dest_owner_kind', 'enum', ins=('user', 'staff', 'anonymous', 'unnamed')), op('dest_owner_subject_id', 'id'),
    op('finished_at', 'ts'), nn('created_at', 'ts')], ['org_id', 'thread_id', 'kind', 'batch_key'],
    checks=['seq_from <= seq_to + 1',
            "(kind = 'turn') = (seq_from IS NOT NULL AND seq_to IS NOT NULL)",
            "(kind = 'clone') = (source_incarnation IS NOT NULL)",
            "(kind = 'import') = (dest_incarnation IS NOT NULL AND dest_owner_kind IS NOT NULL)"],
    mongo_not_held=['seq_from <= seq_to + 1 and the three kind/column CHECKs: two or more fields']))

add(T('observations', 'memory', '§3b.2', [
    nn('org_id', 'id'), nn('thread_id', 'id'), nn('level', 'small', inl=(0, 1)), nn('seq', 'big'), nn('text', 'text'),
    op('from_seq', 'big'), op('to_seq', 'big'), nn('source_ids', 'json'), nn('condensed', 'bool', 'false'),
    nn('vector_state', 'enum', ins=('pending', 'done')), nn('created_at', 'ts'),
    nn('pos', 'big', ge=1)], ['org_id', 'thread_id', 'level', 'seq'],  # pos: PL108d, today's array position
    checks=['from_seq <= to_seq'],
    idx=[Ix('observations_pos', ['org_id', 'thread_id', 'pos'], unique=True,
            note='PL108d: every read of the observations orders by pos')],
    mongo_not_held=['from_seq <= to_seq: two fields']))

add(T('working_memory', 'memory', '§3b.2', [
    nn('org_id', 'id'), nn('scope_kind', 'enum', ins=('thread', 'subject')), nn('scope_id', 'id'), nn('data', 'opaque'),
    nn('rev', 'big', '1'), nn('updated_at', 'ts')], ['org_id', 'scope_kind', 'scope_id']))

add(T('vectors', 'memory', '§3b.2', [
    nn('org_id', 'id'), nn('vector_id', 'id'), op('namespace', 'id'), op('subject_id', 'id'),  # namespace nullable: PL95e, §9g.3
    nn('shared', 'bool', 'false'), op('thread_id', 'id'), op('doc', 'id'), op('source', 'text'), op('text', 'text'),
    nn('embedding', 'json'), op('metadata', 'opaque'), nn('created_at', 'ts')], ['org_id', 'vector_id'],
    checks=['NOT (thread_id IS NOT NULL AND subject_id IS NOT NULL)', 'NOT (thread_id IS NOT NULL AND shared)'],
    idx=[Ix('vectors_thread', ['org_id', 'thread_id'], where='thread_id IS NOT NULL', my=['org_id', 'thread_id']),
         sub_ix('vectors'),
         Ix('vectors_doc', ['org_id', 'namespace', 'doc'])],
    mongo_extra={'not': {'anyOf': [
        {'required': ['thread_id', 'subject_id'],
         'properties': {'thread_id': {'bsonType': 'string'}, 'subject_id': {'bsonType': 'string'}}},
        {'required': ['thread_id', 'shared'],
         'properties': {'thread_id': {'bsonType': 'string'}, 'shared': {'enum': [True]}}}]}},
    mongo_held=['at most one of thread_id, subject_id: a validator (TC23, $jsonSchema "not" over both strings)',
                'no shared thread vector: a validator (TC28, the same "not" with anyOf: thread_id a string and shared true)']))

# ================================================================ §4.1 runs
# The run status the generated column derives (STATUS_EXPR); org_run_counts counts runs by it (store format 2).
RUN_STATUSES = ('pending', 'running', 'suspended', 'failed', 'completed', 'canceled')
RUN_KINDS = ('agent', 'workflow', 'network', 'batch', 'other')
STARTED_BY = ('direct', 'sub_agent', 'workflow_tool', 'task', 'continuation', 'network_step', 'batch_item', 'fire', 'job',
              'eval', 'fork')
add(T('runs', 'core', '§4.1', [
    nn('org_id', 'id'), nn('run_id', 'id'),
    op('kind', 'enum', ins=RUN_KINDS), nn('started_by', 'enum', ins=STARTED_BY), op('entity_name', 'id'),
    op('parent_run_id', 'id'), op('parent_call_id', 'id'), nn('request_root_id', 'id'), nn('family_root_id', 'id'),
    op('rolled_over_to', 'id'), op('rolled_from_run_id', 'id'),  # source_kind, source_id removed (PL54g)
    op('forked_from_run_id', 'id'),
    nn('owner_kind', 'enum', ins=('user', 'staff', 'unknown')), op('subject_id', 'id'), op('thread_id', 'id'),
    # actor, starter, origin moved to run_details (PL98a)
    'STATUS',
    op('outcome', 'enum', ins=('running', 'completed', 'failed', 'canceled')), op('outcome_attempt', 'ts'),
    op('outcome_at', 'ts'), nn('suspended_count', 'big', ge=0), op('admitted_at', 'ts'),
    # The part of suspended_count its delegated children hold: one per direct child (same organization) whose status
    # is suspended, moved in the transaction that moves the child's status (a parent that has not ended reads suspended
    # while a child waits; one that has ended reads its ending, and this number says how many still wait).
    nn('waiting_children', 'big', '0', ge=0),
    op('canceled_at', 'ts'), op('cancel_reason', 'opaque'), op('canceled_by', 'enum', ins=('caller', 'parent', 'retention', 'scheduler')),
    op('compensated_at', 'ts'),
    op('holder_process_id', 'id'), op('holder_hold_id', 'id'), op('exec_status', 'enum', ins=('running', 'parked', 'ending', 'released')),  # PL57a
    nn('attempt_epoch', 'big', '0'), op('parked_reason', 'text'), op('awaits_call_id', 'id'), op('awaits_asks', 'int'),
    op('awaits_next_at', 'ts'), nn('awaits_person', 'bool'), nn('awaits_woken', 'bool'),
    op('events_from_seq', 'big'), op('exec_at', 'ts'),  # PL95b: the executor record's last write
    op('exec_last_holder', 'text'),  # PL98h: a parked record's last holder, read by pending().owner
    nn('model_steps', 'big'), nn('tool_calls', 'big'), nn('succeeded_tool_calls', 'big'),
    nn('input_tokens', 'big'), nn('output_tokens', 'big'),
    nn('total_tokens', 'big'),  # PL105b: the provider's total per step (else input + output), read for every "tokens" and token limit
    nn('cost_usd', 'usd9'),
    op('loop_last_tool', 'id'), op('loop_last_args_hash', 'hvar'), nn('loop_repeats', 'big'),
    nn('loop_reflected', 'bool'),
    nn('user_append_state', 'enum', ins=('none', 'pending', 'done')),
    nn('produced_append_state', 'enum', ins=('none', 'pending', 'done')),
    op('user_append_at', 'ts'), op('produced_append_at', 'ts'),  # PL95b, §9g.3: the pending claim's time (60 s takeover)
    op('sugg_state', 'enum', ins=('pending', 'none', 'found')), op('sugg_id', 'id'), op('sugg_merged', 'bool'),
    op('outcome_error', 'opaque'), nn('counted_input_tokens', 'big'), nn('counted_output_tokens', 'big'),
    nn('counted_total_tokens', 'big'),  # PL105b
    nn('counted_model_steps', 'big'), nn('counted_tool_calls', 'big'),  # PL111 (9g.4-2): daily_stats moves model_steps, tool_calls by the difference, as the tokens
    nn('counted_cost_usd', 'usd9'), nn('counted_once', 'bool', 'false'),  # counted_once: org_usage.runs' guard only (PL113a)
    op('counted_outcome', 'enum', ins=('completed', 'failed', 'canceled')), op('counted_day', 'day'),  # PL113a: where daily_stats counted the run
    op('counted_agent', 'id'),  # PL115: the daily_stats.agent row that holds the run's 1 (NULL: no agent row)
    op('completion_delivered_at', 'ts'),
    nn('suspend_seq', 'big', '0'), op('scores_counted_at', 'ts'), op('completion_owed_at', 'ts'),  # PL52e, PL55b (bigint), PL53b, PL53c
    nn('next_ord', 'int', '0'),  # PL55a: the run's order counter; its new value is a step's or a call's ord
    op('wf_status', 'enum', ins=('suspended', 'completed', 'canceled', 'forked', 'failed', 'paused')),  # PL56a: today's wfrun: status, stored
    op('wf_step_id', 'id'), op('forked_from_step_id', 'id'),  # PL56a
    nn('created_at', 'ts'), nn('last_activity_at', 'ts'), op('ended_at', 'ts'),
    op('cancel_cascade_at', 'ts'), nn('held_by_owner', 'bool', 'false'),
    nn('owner_recorded', 'bool')], ['org_id', 'run_id'],  # PL99a: today's RunOwner.recorded, written once at insert
    checks=['(counted_outcome IS NULL) = (counted_day IS NULL)',  # PL115 minor 10
            'waiting_children <= suspended_count',  # the children's part is a part of the count
            'counted_agent IS NULL OR counted_outcome IS NOT NULL'],  # PL115: an agent row only for a counted run
    gen=('status', STATUS_EXPR),
    idx=[Ix('runs_subject', ['org_id', 'subject_id', 'created_at', 'run_id']),
         Ix('runs_subject_top', ['org_id', 'subject_id', 'created_at', 'run_id'], where='parent_run_id IS NULL',
            my='SKIP: §8b "runs_subject_top not created" (it repeats runs_subject)',
            mg='SKIP: a partial index is a plain index on MongoDB (§7d rules), which would repeat runs_subject (§8b rule)'),
         Ix('runs_thread', ['org_id', 'thread_id', 'created_at', 'run_id']),
         Ix('runs_created', ['org_id', 'created_at', 'run_id']),
         Ix('runs_parent', ['org_id', 'parent_run_id']),
         Ix('runs_request', ['org_id', 'request_root_id']),
         Ix('runs_entity', ['org_id', 'entity_name', 'created_at', 'run_id']),
         Ix('runs_kind', ['org_id', 'kind', 'created_at', 'run_id'], where='kind IS NOT NULL',
            my=['org_id', 'kind', 'created_at', 'run_id']),
         # The open runs twice, one walk per read shape, each in its page's order: one organization's open-status read
         # (org_id, status, then the listing's order), and the read across organizations (status, then created_at,
         # org_id, run_id). One index cannot serve both: status first makes one organization's read walk every
         # organization's open runs; org_id first leaves the cross-organization read a scan and a sort.
         Ix('runs_open', ['org_id', 'status', 'created_at', 'run_id'],
            where="status <> 'completed'", my=['org_id', 'status', 'created_at', 'run_id']),
         Ix('runs_open_across', ['status', 'created_at', 'org_id', 'run_id'],
            where="status <> 'completed'", my=['status', 'created_at', 'org_id', 'run_id']),
         Ix('runs_live', ['org_id', 'run_id'], where='ended_at IS NULL AND admitted_at IS NOT NULL',
            my=['org_id', 'ended_at', 'run_id']),
         Ix('runs_holder', ['holder_process_id'], note='global (R3)'),
         Ix('runs_parked', ['exec_status', 'awaits_next_at'], note='global (R3)'),
         Ix('runs_cascade', ['org_id', 'run_id'], where='canceled_at IS NOT NULL AND cancel_cascade_at IS NULL',
            my=['org_id', 'cancel_cascade_at', 'canceled_at']),
         Ix('runs_completion_owed', ['org_id', 'completion_owed_at'], where='completion_owed_at IS NOT NULL',
            my=['org_id', 'completion_owed_at'], note='PL53c, PL57a: the executor\'s sweep finds an owed ending (hook and notice)'),
         Ix('runs_ended', ['org_id', 'ended_at', 'run_id'], where='ended_at IS NOT NULL',
            my='SKIP: §4.1, §8b: the MySQL runs_live (org_id, ended_at, run_id) already serves retention by ended_at',
            mg='SKIP: the MongoDB runs_live form (org_id, ended_at, run_id) repeats it (§8b rule)')],
    mongo_not_held=['status: a STORED generated column on the SQL stores; MongoDB computes it in the same write by the '
                    'shared function (§8b)',
                    'counted_outcome / counted_day / counted_agent pairing (PL115): two fields, held by the ending\'s own '
                    'statement']))

add(T('run_holds', 'core', '§4.1', [
    nn('org_id', 'id'), nn('run_id', 'id'), nn('kind', 'enum', ins=('lock', 'lease', 'waker', 'host', 'named')),
    nn('holder_slot', 'id'), nn('owner', 'id'), op('process_id', 'id'), op('hold_id', 'id'), nn('token', 'id'),
    nn('expires_at', 'ts'), nn('acquired_at', 'ts')], ['org_id', 'run_id', 'kind', 'holder_slot'],
    checks=["(kind <> 'host' AND holder_slot = '') OR "
            "(kind = 'host' AND process_id IS NOT NULL AND holder_slot = process_id)"],
    idx=[Ix('run_holds_process', ['process_id'], note='global (R3)'),
         Ix('run_holds_lease_expiry', ['expires_at'], where="kind = 'lease'", my=['kind', 'expires_at'],
            note='global (R3); MySQL puts kind first (R3)')],
    mongo_not_held=['holder_slot by kind (TC20): two or more fields']))

add(T('run_details', 'core', '§4.2', [
    nn('org_id', 'id'), nn('run_id', 'id'), op('input', 'opaque'), op('input_hash', 'hvar'), op('input_hash_form', 'text'),
    op('wf_input_hash', 'hvar'), op('work_key', 'text'), op('work_key_hash', 'h32'), op('work_scope', 'id'),
    op('work_scope_kind', 'enum', ins=('resource', 'org')),  # PL95b: the work scope's kind, read by the tombstone
    op('actor', 'text'), op('starter', 'text'), op('origin', 'enum', ins=('host', 'door')),  # PL95b, moved here by PL98a
    op('input_at', 'ts'),  # PL98b: the store's clock at the freeze (today's :input.at)
    # work_key_hmac removed (PL54g)
    op('max_cost_usd', 'usd9', ge=0), op('max_tokens', 'big', ge=0), op('max_tool_calls', 'int', ge=0),
    op('max_concurrency', 'int', ge=0), op('max_steps', 'int', ge=0), op('loop_max_repeats', 'int', ge=0),
    op('loop_on_repeat', 'enum', ins=('block', 'reflect')),
    op('tainted_side_effects', 'enum', ins=('off', 'warn', 'reflect', 'block', 'suspend', 'approve', 'confirm')),
    op('taint_scope', 'enum', ins=('run', 'thread')), op('taint_lifetime', 'enum', ins=('persistent', 'content-window')),
    op('strict', 'bool'), op('side_effect_duplicates', 'json'), op('tool_policy', 'enum', ins=('strict', 'strict-critical')),
    op('exclusive_model_step_ttl_ms', 'ms', gt=0), op('exclusive_model_step', 'bool'),
    op('replay_disclosure', 'enum', ins=('explain', 'silent')),
    # legacy_unreadable (ruling K2-1, 4 Dec 2026): a 0.18 run whose recorded limits today's reader refuses; every
    # limit column NULL, and every reader of the run's limits refuses it (RunLimitsUnreadableError), never defaults.
    op('limits_source', 'enum', ins=('birth', 'legacy_row', 'legacy_absent', 'legacy_unreadable', 'override', 'tightened')),
    op('limits_version', 'big'), op('recorded_at', 'ts'),
    op('memory_layout', 'json'), op('model_config', 'json'), op('output', 'opaque'), op('lessons', 'json'),
    nn('created_at', 'ts')],  # PL62a: the store's clock at the row's insert; the orphan sweep's age; no index
    # wf_canceled_step_id, forked_from_step_id removed (PL56a: runs.wf_step_id, runs.forked_from_step_id)
    ['org_id', 'run_id'],
    checks=['exclusive_model_step IS NULL OR exclusive_model_step OR exclusive_model_step_ttl_ms IS NULL',
            "limits_source IS NULL OR limits_source NOT IN ('legacy_absent', 'legacy_unreadable') OR (max_cost_usd IS NULL AND max_tokens IS NULL "
            "AND max_tool_calls IS NULL AND max_concurrency IS NULL AND max_steps IS NULL AND loop_max_repeats IS NULL "
            "AND loop_on_repeat IS NULL AND tainted_side_effects IS NULL AND taint_scope IS NULL AND taint_lifetime IS NULL "
            "AND strict IS NULL AND side_effect_duplicates IS NULL AND tool_policy IS NULL "
            "AND exclusive_model_step_ttl_ms IS NULL AND exclusive_model_step IS NULL AND replay_disclosure IS NULL)"],
    idx=[Ix('run_details_work_key', ['org_id', 'work_key_hash'], note='§9b runs by work key')],
    mongo_not_held=['exclusive_model_step false means its ttl is NULL; legacy_absent and legacy_unreadable mean every limit is NULL: two or '
                    'more fields', 'finite: a NaN or an infinity is refused by the door (long cannot hold one; '
                    'Decimal128 can, so the validator does not)']))

add(T('run_taints', 'core', '§4.2', [
    nn('org_id', 'id'), nn('run_id', 'id'), nn('slot', 'enum', ins=('first', 'direct')), nn('at', 'ts'),
    nn('source', 'enum', ins=('tool', 'processor', 'inherited')), nn('tool_call_id', 'id'), nn('tool_name', 'id'),
    op('reason', 'text')], ['org_id', 'run_id', 'slot']))

add(T('judge_slots', 'core', '§4.2', [
    nn('org_id', 'id'), nn('run_id', 'id'), nn('slot_no', 'big'), nn('tool_call_id', 'id'), nn('at', 'ts')],
    ['org_id', 'run_id', 'slot_no']))

# ================================================================ §4.3 history
add(T('steps', 'core', '§4.3', [
    nn('org_id', 'id'), nn('owner_kind', 'enum', ins=('run', 'thread')), nn('owner_id', 'id'), nn('step_key', 'id'),
    nn('kind', 'enum', ins=('model', 'workflow', 'network', 'processor', 'processor_report', 'eval', 'incident')),
    nn('state', 'enum', ins=('running', 'succeeded', 'failed', 'released')), nn('claim_started_at', 'ts'),
    op('renewed_at', 'ts'), op('claim_ttl_ms', 'ms'), op('holder_process_id', 'id'), op('holder_hold_id', 'id'),
    op('req_hash', 'hvar'), nn('attempts', 'big'), op('fallback_step_key', 'id'), op('seq', 'big'), op('payload', 'opaque'),
    op('answered_hold_id', 'id'), op('event_seq', 'big'), op('trigger_run_id', 'id'), nn('created_at', 'ts'),
    op('ord', 'int'),  # PL49, PL55a: the value of runs.next_ord taken at the answer
    nn('partial', 'bool', 'false'),  # PL98f: the payload is a streamed step's partial copy
    nn('estimate_charged', 'bool', 'false')],  # PL99b: the partial copy's estimate is charged once, by the replay
    ['org_id', 'owner_kind', 'owner_id', 'step_key'],
    idx=[Ix('steps_seq', ['org_id', 'owner_kind', 'owner_id', 'seq'], unique=True,
            note='MongoDB: partial on seq present (NULL until the answer)',
            mg=dict(keys=['org_id', 'owner_kind', 'owner_id', 'seq'], partial={'seq': {'$type': 'long'}}))]))

add(T('step_late_reports', 'core', '§4.3', [
    nn('org_id', 'id'), nn('owner_kind', 'enum', ins=('run', 'thread')), nn('owner_id', 'id'), nn('step_run_id', 'id'),
    nn('step_key_hash', 'h32'), nn('step_key', 'text'), nn('claim_no', 'big'), nn('tokens_in', 'big'),
    nn('tokens_out', 'big'), nn('cost', 'usd9'), op('model', 'text'), nn('reported_at', 'ts')],
    ['org_id', 'owner_kind', 'owner_id', 'step_run_id', 'step_key_hash', 'claim_no']))

add(T('run_events', 'core', '§4.3', [
    nn('org_id', 'id'), nn('run_id', 'id'), nn('seq', 'big'), nn('v', 'int'), nn('payload', 'opaque'), nn('created_at', 'ts')],
    ['org_id', 'run_id', 'seq']))

add(T('run_waits', 'core', '§4.3', [
    nn('org_id', 'id'), nn('run_id', 'id'), nn('wait_key', 'id'), nn('state', 'enum', ins=('waiting', 'woken', 'canceled', 'ahead')),
    op('wake_at', 'ts'), op('step_id', 'id'), op('reason', 'opaque'),
    op('wait_kind', 'enum', ins=('time', 'event', 'resume', 'other')),  # PL56d: the waker's wakeEvented reads it
    op('suspend_seq', 'big'), op('resume_payload', 'opaque')],
    ['org_id', 'run_id', 'wait_key'], idx=[Ix('run_waits_due', ['state', 'wake_at'], note='global (R3)')]))

add(T('questions', 'core', '§4.3', [
    nn('org_id', 'id'), nn('run_id', 'id'), nn('call_address_hash', 'h32'), nn('question_no', 'big'),
    nn('call_address', 'text'), nn('question_id', 'id'), nn('call_id', 'id'), op('subject_id', 'id'),
    nn('kind', 'enum', ins=('guard', 'confirm', 'approve', 'duplicate', 'semantic', 'taint', 'outcome', 'nested')),
    nn('status', 'enum', ins=('pending', 'answered', 'closed', 'void')), nn('needs', 'enum', ins=('confirm', 'approve')),
    nn('prompt', 'opaque'), nn('asked_at', 'ts'), op('answer', 'json'), op('answered_by', 'id'),
    op('answerer_erased_at', 'ts'), op('alert_at', 'ts'), nn('created_at', 'ts'), op('answered_at', 'ts'),
    nn('listed', 'bool', 'false'), op('sem_prior_hash', 'hvar'),
    op('twin_standing', 'enum', ins=('none', 'in-flight', 'completed')), op('in_doubt_status', 'text'),
    op('answer_decision', 'bool'), op('answer_grants', 'text'), op('answered_as', 'text'),
    op('answer_request_hash', 'hvar')], ['org_id', 'run_id', 'call_address_hash', 'question_no'],
    # NOT unique: one call can be asked more than once under the same question id (consent, then permission; an
    # approval, then the time-limit or outcome question; a parent's proxy question after its own). Each ask closes the
    # call's open question in the same transaction, under the call row's lock, so at most one is open per id.
    idx=[Ix('questions_question_id', ['org_id', 'run_id', 'question_id']),
         Ix('questions_inbox', ['org_id', 'listed', 'created_at', 'run_id', 'call_address_hash', 'question_no'],
            note='§9b, LD1/LD7'),
         Ix('questions_subject', ['org_id', 'subject_id', 'status', 'created_at', 'run_id', 'call_address_hash',
                                  'question_no']),
         Ix('questions_answered_by', ['org_id', 'answered_by'], where='answered_by IS NOT NULL',
            my=['org_id', 'answered_by'])],
    mongo_not_held=['listed = the LD8 formula: it reads the run row too, never a CHECK on any store']))

add(T('call_denials', 'core', '§4.3', [
    nn('org_id', 'id'), nn('run_id', 'id'), nn('call_address_hash', 'h32'), nn('call_address', 'text'),
    op('denied_by', 'id'), nn('denied_as', 'text'), op('actor', 'id'), op('request_hash', 'hvar'), nn('at', 'ts'),
    op('answerer_erased_at', 'ts')], ['org_id', 'run_id', 'call_address_hash'],
    idx=[Ix('call_denials_denied_by', ['org_id', 'denied_by'], where='denied_by IS NOT NULL', my=['org_id', 'denied_by'])]))

add(T('question_twins', 'core', '§4.3', [
    nn('org_id', 'id'), nn('run_id', 'id'), nn('call_address_hash', 'h32'), nn('question_no', 'big'), nn('twin_no', 'int'),
    op('twin_call_id', 'id'), nn('match', 'text'), nn('state', 'text'), op('prior_hash', 'hvar'),
    op('amounts_differ', 'json'), op('prior_canonical', 'text'), op('twin_label', 'text'), op('twin_subject_id', 'id')],
    ['org_id', 'run_id', 'call_address_hash', 'question_no', 'twin_no'],
    idx=[Ix('question_twins_call', ['org_id', 'run_id', 'call_address_hash', 'question_no', 'twin_call_id'],
            where='twin_call_id IS NOT NULL', unique=True,
            my=['org_id', 'run_id', 'call_address_hash', 'question_no', 'twin_call_id'],
            note='MySQL/MariaDB: a plain UNIQUE, NULLs are distinct there, so it is unique only where not NULL',
            mg=dict(keys=['org_id', 'run_id', 'call_address_hash', 'question_no', 'twin_call_id'],
                    partial={'twin_call_id': {'$type': 'string'}})),
         Ix('question_twins_subject', ['org_id', 'twin_subject_id'], where='twin_subject_id IS NOT NULL',
            my=['org_id', 'twin_subject_id'])]))

# ================================================================ §4.4 exactly-once
# A window's scope kind: call_claims.scope_kind, and the window a call or a late report names (store format 2).
SCOPE_KINDS = ('request', 'run', 'thread', 'subject', 'org')
TC_STATES = ('running', 'succeeded', 'failed', 'denied', 'reflected', 'refused', 'suspended', 'given_back', 'canceled', 'skipped')
add(T('tool_calls', 'core', '§4.4', [
    nn('org_id', 'id'), nn('call_id', 'id'), op('run_id', 'id'), nn('request_root_id', 'id'), nn('call_address', 'text'),
    nn('tool_call_id', 'id'), op('subject_id', 'id'), nn('tool_name', 'id'), op('args_hash', 'hvar'),
    nn('dedupe', 'enum', ins=('call', 'args')),  # PL85a: how today's key shows the call (`<callId>` or `args-<tool>-<hash>`)
    op('idempotency_key', 'text'), nn('state', 'enum', ins=TC_STATES),
    op('holder_process_id', 'id'), op('holder_hold_id', 'id'), nn('claim_epoch', 'big'),
    op('attempt', 'int'),  # PL97 (§4.4 THE MIRROR): NULL = today's record carries no attempts (O9)
    op('claim_ttl_ms', 'ms'), nn('side_effect', 'bool'), nn('delegation', 'bool'),
    op('task_run_id', 'id'), op('task_spec', 'opaque'), op('task_condemned_at', 'ts'), op('ran_by_call_id', 'id'),
    op('concluded_dead_at', 'ts'), op('declared_not_done', 'json'), op('declared_not_done_attempts', 'int'),
    op('result', 'opaque'), op('output_erased_at', 'ts'),
    op('source_claim_kind', 'enum', ins=('idem',)), op('source_scope_kind', 'enum', ins=SCOPE_KINDS), op('source_scope_id', 'id'),
    op('source_tool_name', 'id'), op('source_key_hash', 'h32'), op('source_subject_id', 'id'),
    op('error', 'opaque'), nn('seat_state', 'enum', "'none'", ins=('none', 'held', 'counted')), op('event_seq', 'big'),
    # ruling (4 Dec 2026, the three S2.2 questions, 3): the passes that hold the `held` seat, one token each (the pass's
    # claim hold id); a pass ending before its claim removes only its own token and the seat goes back when none is left.
    # NULL: no pass registered (a 0.18 row, a windowed call): every back flip frees the seat, as before.
    op('seat_holders', 'json'),
    nn('started_at', 'ts'), op('renewed_at', 'ts'), op('settled_at', 'ts'),
    # resolution group (0..1 per call); prior_failure and side_records_due are read to decide (PL54h)
    op('did_not_run', 'bool'), op('declared_by', 'text'),
    op('declared_at', 'ts'), op('declared_note', 'text'),  # PL79h: a person's "it ran" keeps when and why
    op('side_records_due', 'bool'), op('side_records', 'json'), op('answers', 'json'),  # m2 (PL124): today's `sideRecordsDue?: true`, as on call_claims
    op('overruled_answer', 'json'), op('prior_failure', 'json'), op('resolved_call_ids', 'json'),
    op('resolved_by', 'json'),  # PL93c: beside resolved_call_ids, as today's record carries both
    op('override', 'json'),
    # compensation group
    op('comp_state', 'enum', ins=('running', 'compensated', 'comp-failed')), op('comp_holder_process_id', 'id'),
    op('comp_claim_epoch', 'big'), op('comp_attempts', 'int'), op('comp_provider_key', 'text'), op('comp_result', 'opaque'),
    op('comp_error', 'json'), op('comp_started_at', 'ts'), op('comp_settled_at', 'ts'),
    op('ord', 'int'),  # PL49, PL55a, PL57c: runs.next_ord + 1 at today's first write of the call's record
    # PL97 (§4.4 THE MIRROR): today's pointer, and a mirror's copy of ranBy as two text values (PL102d)
    nn('window_pointed', 'bool', 'false'), op('ran_by_run_id', 'id'), op('ran_by_tool_call_id', 'id')],
    ['org_id', 'call_id'],
    checks=["(ran_by_run_id IS NULL) = (ran_by_tool_call_id IS NULL)"],
    mongo_not_held=["(ran_by_run_id IS NULL) = (ran_by_tool_call_id IS NULL): two fields"],
    mongo_only=[('fence', 'long', "PL61a: $inc by a task's admission on its launcher's call, never read")],
    idx=[Ix('tool_calls_run_tool_call', ['org_id', 'run_id', 'tool_call_id'], unique=True,
            mg=dict(keys=['org_id', 'run_id', 'tool_call_id'], partial={'run_id': {'$type': 'string'}}),
            note='m8 (PL124): MongoDB counts a NULL run_id as one value; partial, so two run-less winners never collide, as on SQL'),
         Ix('tool_calls_run', ['org_id', 'run_id']),
         Ix('tool_calls_state', ['org_id', 'state', 'started_at']),
         Ix('tool_calls_source_subject', ['org_id', 'source_subject_id'], where='source_subject_id IS NOT NULL',
            my=['org_id', 'source_subject_id']),
         Ix('tool_calls_task_run', ['org_id', 'task_run_id'], where='task_run_id IS NOT NULL',
            my=['org_id', 'task_run_id'], note='PL59h: runCompensated and forkRun find a never-born task\'s launcher call'),
         sub_ix('tool_calls')]))

add(T('tool_call_late_reports', 'core', '§4.4', [
    # PL122a: keyed by report_id (unique within an organization by construction); call_id nullable
    nn('org_id', 'id'), op('call_id', 'id'), nn('report_id', 'id'), op('attempt', 'int'),  # m6 (PL124): today's `LateReport.attempt` is optional
   
    nn('outcome', 'enum', ins=('succeeded', 'failed')), op('result', 'opaque'), op('same_as_settled', 'bool'),
    nn('reported_at', 'ts'), op('run_id', 'id'), op('claim_kind', 'enum', ins=('idem',)), op('scope_kind', 'enum', ins=SCOPE_KINDS), op('scope_id', 'id'),
    op('claim_tool_name', 'id'), op('claim_key_hash', 'h32'), op('subject_id', 'id'), op('writer_subject_id', 'id'),
    op('erased_at', 'ts')], ['org_id', 'report_id'],
    idx=[Ix('tool_call_late_reports_call', ['org_id', 'call_id'], where='call_id IS NOT NULL', my=['org_id', 'call_id'],
            note="PL122a: a run's call's reports by call"),
         Ix('tool_call_late_reports_run', ['org_id', 'run_id'], where='run_id IS NOT NULL', my=['org_id', 'run_id']),
         Ix('tool_call_late_reports_scope', ['org_id', 'scope_kind', 'scope_id', 'claim_tool_name', 'claim_key_hash',
                                             'claim_kind'], where='scope_kind IS NOT NULL',
            my=['org_id', 'scope_kind', 'scope_id', 'claim_tool_name', 'claim_key_hash', 'claim_kind']),
         sub_ix('tool_call_late_reports'),
         Ix('tool_call_late_reports_writer', ['org_id', 'writer_subject_id'], where='writer_subject_id IS NOT NULL',
            my=['org_id', 'writer_subject_id'])]))

# PL97, PL119 (§4.4 THE WINDOW'S ROW): kind 'idem' is today's window record whole; one state column per kind
CC_IDEM_STATES = ('running', 'suspended', 'succeeded', 'failed', 'denied', 'reflected', 'released', 'refused')  # PL127b: refused only by W1's adoption
CC_SIDE_STATES = ('in_flight', 'provisional', 'succeeded', 'released', 'erased')
CC_IDEM_ONLY = ('attempts', 'result', 'error', 'args_hash', 'idempotency_key', 'ran_by_run_id', 'ran_by_tool_call_id',
                'side_effect', 'did_not_run', 'concluded_dead_at', 'declared_not_done', 'declared_not_done_attempts',
                'declared_by', 'declared_at', 'declared_note', 'answers', 'overruled_answer', 'prior_failure',
                'side_records', 'side_records_due', 'suspend_kind', 'suspend_call_id', 'suspend_in_doubt', 'record_rest')
add(T('call_claims', 'core', '§4.4', [
    nn('org_id', 'id'), nn('kind', 'enum', ins=('idem', 'dup', 'xid', 'sem', 'declined', 'dup_nudge', 'taint_nudge')),
    nn('scope_kind', 'enum', ins=SCOPE_KINDS), nn('scope_id', 'id'),
    nn('tool_name', 'id'), nn('key_hash', 'h32'),
    nn('state', 'enum'),  # per kind: the table's first CHECK (PL97, replaces the one value list)
    op('holder_call_id', 'id'),  # PL100a, PL122c: nullable on every kind; NULL where none is known
    op('holder_claim_epoch', 'big'), op('holder_process_id', 'id'), op('holder_hold_id', 'id'), op('claim_ttl_ms', 'ms'),
    op('renewed_at', 'ts'), nn('at', 'ts'), op('settled_at', 'ts'), op('expires_at', 'ts'),
    nn('committed', 'bool'), nn('nudged', 'bool'), nn('not_started', 'bool'),
    op('windowed_call', 'bool'),  # PL128d: NOT NULL on dup/xid/sem (whether the row's call ran under a window key), NULL on idem and the marks
    op('completed_by_call_id', 'id'), op('completed_by_at', 'ts'), op('completed_by_nonce', 'text'),
    op('completed_by_amounts', 'json'), op('completed_by_channel', 'text'), op('prior_holder_call_id', 'id'),
    op('prior_holder_at', 'ts'), nn('digest_alg', 'enum', ins=('hmac-sha256',)),
    op('owner_kind', 'enum', ins=('user', 'staff', 'unknown', 'system')),  # NULL only on a cross-run idem row
    op('subject_id', 'id'), op('owner_org_id', 'id'),  # PL128c: the cross-run owner companion's orgId, cross-run idem only
    op('thread_id', 'id'),
    op('run_id', 'id'), op('channel', 'text'), op('identity', 'json'), op('amounts', 'json'), op('discriminators', 'json'),
    op('canonical', 'text'), op('embedding', 'json'), op('embed_model_id', 'text'), op('template_version', 'text'),
    op('resolved_call_ids', 'json'), op('resolved_by', 'json'),  # PL93b: the window's lists live on the claim
    # PL124a: first_run_id / first_tool_call_id dropped; the side and mark rows' plain fields live in record_rest
    # the window's record (idem only; NULL on every other kind)
    op('attempts', 'int'), op('result', 'opaque'), op('error', 'opaque'), op('args_hash', 'hvar'),
    op('idempotency_key', 'text'), op('ran_by_run_id', 'id'), op('ran_by_tool_call_id', 'id'),
    op('side_effect', 'bool'), op('did_not_run', 'bool'), op('concluded_dead_at', 'ts'),
    op('declared_not_done', 'json'), op('declared_not_done_attempts', 'int'),
    op('declared_by', 'text'), op('declared_at', 'ts'), op('declared_note', 'text'),
    op('answers', 'json'), op('overruled_answer', 'json'), op('prior_failure', 'json'), op('side_records', 'json'),
    op('side_records_due', 'bool'), op('suspend_kind', 'enum'), op('suspend_call_id', 'id'),
    op('suspend_in_doubt', 'enum'), op('record_rest', 'json'),
    nn('rev', 'big', gt=0)],  # PL114c: no default; every insert binds a random positive 62-bit start
    ['org_id', 'kind', 'scope_kind', 'scope_id', 'tool_name', 'key_hash'],
    checks=["(kind = 'idem' AND state IN (%s)) OR (kind IN ('dup', 'xid', 'sem') AND state IN (%s)) "
            "OR (kind IN ('declined', 'dup_nudge', 'taint_nudge') AND state = kind)"
            % (', '.join("'%s'" % v for v in CC_IDEM_STATES), ', '.join("'%s'" % v for v in CC_SIDE_STATES)),
            "owner_kind IS NOT NULL OR (kind = 'idem' AND scope_kind = 'org')",
            "kind = 'idem' OR (%s)" % ' AND '.join('%s IS NULL' % c for c in CC_IDEM_ONLY if c != 'record_rest'),  # PL124a: record_rest on every kind
            "state = 'suspended' OR (suspend_kind IS NULL AND suspend_call_id IS NULL AND suspend_in_doubt IS NULL)",
            "(ran_by_run_id IS NULL) = (ran_by_tool_call_id IS NULL)",
            "kind <> 'idem' OR settled_at IS NULL",
            "owner_org_id IS NULL OR (kind = 'idem' AND scope_kind = 'org')",  # PL128c
            "(kind IN ('dup', 'xid', 'sem')) = (windowed_call IS NOT NULL)"],  # PL128d
    mongo_not_held=["state by kind (the per-kind value list): two fields",
                    "owner_kind NULL only on kind 'idem' AND scope_kind 'org': three fields",
                    "the window's record columns NULL unless kind 'idem': many fields",
                    "suspend_* NULL unless state 'suspended': two or more fields",
                    "(ran_by_run_id IS NULL) = (ran_by_tool_call_id IS NULL): two fields",
                    "settled_at NULL on kind 'idem': two fields",
                    "owner_org_id NULL unless kind 'idem' AND scope_kind 'org': three fields",
                    "windowed_call set exactly on kinds dup, xid, sem: two fields"],
    mongo_only=[('fence', 'long', "PL110g: $inc by every shared read of a window's row, never read; not rev")],
    idx=[Ix('call_claims_scope', ['org_id', 'scope_kind', 'scope_id']), sub_ix('call_claims')]))

add(T('semantic_pairs', 'core', '§4.4, §7d', [
    nn('org_id', 'id'), nn('thread_id', 'id'), nn('tool_name', 'id'), nn('kind', 'enum', ins=('tomb', 'judge')),
    nn('prior_digest', 'h32'), nn('new_digest', 'h32'), nn('digest_alg', 'enum', ins=('hmac-sha256',)), op('verdict', 'text'),
    op('judge_model', 'text'), op('judge_prompt_version', 'text'), op('ruleset_version', 'text'),  # PL54d; embed_model removed (PL54g)
    op('by_call_ref', 'id'), nn('at', 'ts')],
    ['org_id', 'thread_id', 'tool_name', 'kind', 'prior_digest', 'new_digest']))

add(T('request_totals', 'core', '§4.4', [
    nn('org_id', 'id'), nn('request_root_id', 'id'), nn('total_tokens', 'big'), nn('cost_usd', 'usd9'),
    nn('succeeded_tool_calls', 'big'), nn('seats', 'big'), nn('slot_version', 'big')],
    ['org_id', 'request_root_id']))

add(T('request_slots', 'core', '§4.4', [
    nn('org_id', 'id'), nn('request_root_id', 'id'), nn('holder_call_id', 'id'), nn('run_id', 'id'), nn('taken_at', 'ts'),
    nn('expires_at', 'ts')], ['org_id', 'request_root_id', 'holder_call_id']))

# ================================================================ §5 work: queue
JOB_STATUS = ('waiting', 'pending', 'running', 'done', 'failed', 'in-doubt', 'cancelled', 'moved')
add(T('jobs', 'queue', '§5', [
    nn('org_id', 'id'), nn('owner_key', 'id'), nn('job_id', 'id'), nn('owner_kind', 'enum', ins=('user', 'staff', 'unknown')),
    nn('kind', 'id'), nn('payload', 'opaque'), op('payload_fp', 'hvar'), nn('run_id', 'id'),
    op('last_error', 'text'),  # restored (PL101e): the operator's only view of why a job is a dead letter
    nn('status', 'enum', ins=JOB_STATUS),  # moved_to_job_id dropped (PL95b, §9g.2); retry_of_job_id dropped (PL107 minor 2)
    op('finished_at', 'ts'), nn('attempts', 'int'), nn('due_at', 'ts'), nn('order_at', 'ts'), nn('seq', 'big'),
    nn('enqueued_at', 'ts'),  # PL95b, §9g.2: the immutable enqueue time; listAllJobs' snapshot bound
    op('run_at', 'ts'), op('backoff_until', 'ts')],  # PL95b/PL95e, §9g.2: JobStatus.notBefore and its absence
    ['org_id', 'owner_key', 'job_id'],
    checks=["(finished_at IS NULL) = (status IN ('waiting', 'pending', 'running'))"],
    idx=[Ix('jobs_claim_pending', ['status', 'org_id', 'order_at', 'seq'], note='L2/OQ15/OQ20: R3 stated exception'),
         Ix('jobs_claim_waiting', ['status', 'org_id', 'due_at', 'seq'], note='OQ20: R3 stated exception'),
         Ix('jobs_run', ['org_id', 'run_id'], where="status IN ('waiting', 'pending', 'running')",
            my=['org_id', 'run_id', 'status'],
            mg=dict(keys=['org_id', 'run_id'], partial={'status': {'$in': ['waiting', 'pending', 'running']}})),
         Ix('jobs_retention', ['org_id', 'status', 'finished_at'], where='finished_at IS NOT NULL',
            my=['org_id', 'status', 'finished_at']),
         Ix('jobs_listing', ['org_id', 'seq'])],
    mongo_not_held=['finished_at IS NULL exactly when the status is live: two fields']))

add(T('job_lanes', 'queue', '§5', [
    nn('org_id', 'id'), nn('next_seq', 'big', '1'), op('next_due_at', 'ts')], ['org_id'],
    mysql_only=[('has_due', 'next_due_at IS NOT NULL')],
    idx=[Ix('job_lanes_due', ['next_due_at', 'org_id'], where='next_due_at IS NOT NULL',
            my=['has_due', 'next_due_at', 'org_id'],
            mg=dict(keys=['next_due_at', 'org_id'], partial={'next_due_at': {'$exists': True}}),
            note='global (R3), OQ2; name gnl_job_lanes_due as in the design')]))

add(T('job_type_slots', 'queue', '§5', [
    nn('kind', 'id'), nn('slot_no', 'int'), nn('lease_org_id', 'id'), nn('lease_run_id', 'id'), nn('token', 'id'),
    nn('owner', 'id'), op('process_id', 'id'), op('hold_id', 'id'), nn('acquired_at', 'ts')], ['kind', 'slot_no']))

# PL101b (27 Nov 2026): worker presence, as today's platform key __qworkers__; no org_id (process state)
add(T('queue_workers', 'queue', '§5', [
    nn('owner', 'id'), nn('at', 'ts'), nn('ttl_ms', 'ms'), nn('package_version', 'int')], ['owner']))

# ================================================================ §5 scheduler
add(T('triggers', 'scheduler', '§5', [
    nn('org_id', 'id'), nn('owner_key', 'id'), nn('trigger_id', 'id'),
    nn('owner_kind', 'enum', ins=('user', 'staff', 'unknown')), nn('workflow_name', 'id'), nn('input', 'opaque'),
    nn('kind', 'enum', ins=('at', 'every', 'cron')), op('at_time', 'ts'), op('every_ms', 'ms'), op('cron_expr', 'text'),
    op('tz', 'text'), nn('max_attempts', 'int', ge=1), op('misfire', 'enum', ins=('latest', 'earliest', 'none', 'catchup')),
    op('max_catchup', 'int', ge=1), nn('definition_hash', 'h32'),
    nn('status', 'enum', ins=('pending', 'paused', 'done', 'failed', 'removed', 'canceled')), op('finished_at', 'ts'),
    nn('next_run_at', 'ts'), op('slot', 'ts'), op('resume_at', 'ts'), nn('slot_born', 'bool', 'false'),
    op('born_next', 'enum', ins=('continue', 'retry')), nn('attempts', 'int', ge=0),
    nn('fire_entries', 'int', '0', ge=0), op('entry_epoch', 'big'), nn('fire_count', 'big', ge=0),
    op('fire_run_id', 'id'), op('fire_process_id', 'id'), op('fire_hold_id', 'id'), op('fire_token', 'id'),
    op('fire_expires_at', 'ts'),
    nn('deferrals', 'big', '0'), op('last_deferral_at', 'ts'),  # last_busy_skip, last_budget_skip dropped (PL95b, §9g.2: no reader)
    op('last_error', 'text'), op('last_error_at', 'ts'), nn('fires_given_up', 'big', '0'),
    nn('created_at', 'ts'), nn('updated_at', 'ts')], ['org_id', 'owner_key', 'trigger_id'],
    checks=["(kind = 'at') = (at_time IS NOT NULL)", "(kind = 'every') = (every_ms IS NOT NULL)",
            "(kind = 'cron') = (cron_expr IS NOT NULL)", "tz IS NULL OR kind = 'cron'",
            'NOT slot_born OR slot IS NOT NULL', 'slot_born = (born_next IS NOT NULL)',
            '(fire_token IS NULL) = (fire_run_id IS NULL)', '(fire_token IS NULL) = (fire_expires_at IS NULL)'],
    idx=[Ix('triggers_due_new', ['next_run_at'], where="status = 'pending' AND fire_token IS NULL",
            my=['status', 'fire_token', 'next_run_at'],
            mg=dict(keys=['fire_token', 'next_run_at'], partial={'status': 'pending'}), note='global (R3), arm 1'),
         Ix('triggers_due_paused', ['next_run_at'],
            where="status = 'paused' AND born_next = 'continue' AND fire_token IS NULL",
            my=['status', 'born_next', 'fire_token', 'next_run_at'],
            mg=dict(keys=['fire_token', 'next_run_at'], partial={'status': 'paused', 'born_next': 'continue'}),
            note='global (R3), arm 2'),
         Ix('triggers_fire_process', ['fire_process_id'], where='fire_process_id IS NOT NULL',
            my=['fire_process_id', 'fire_expires_at'],
            mg=dict(keys=['fire_process_id', 'fire_expires_at'], partial={'fire_expires_at': {'$type': 'date'}}),
            note='global (R3); MySQL and MongoDB: one index serves both fire-hold reads'),
         Ix('triggers_fire_expiry', ['fire_expires_at'], where='fire_expires_at IS NOT NULL AND fire_process_id IS NULL',
            my='SKIP: §5 "MySQL one index (fire_process_id, fire_expires_at) serves both" (gnl_triggers_fire_process)',
            mg='SKIP: §5 MongoDB one index {fire_process_id, fire_expires_at} serves all three (gnl_triggers_fire_process)'),
         Ix('triggers_retention', ['org_id', 'status', 'finished_at'], where='finished_at IS NOT NULL',
            my=['org_id', 'status', 'finished_at'])],
    mongo_not_held=['exactly the column of kind is set; tz only with cron; NOT slot_born OR slot set; '
                    'slot_born = (born_next set); the fire hold all set or all NULL: two or more fields']))

add(T('trigger_fires', 'scheduler', '§5', [
    nn('org_id', 'id'), nn('owner_key', 'id'), nn('trigger_id', 'id'), nn('fire_no', 'big'), nn('run_id', 'id'),
    nn('scheduled_for', 'ts'), nn('created_at', 'ts')], ['org_id', 'owner_key', 'trigger_id', 'fire_no'],
    idx=[Ix('trigger_fires_run', ['org_id', 'run_id'])]))

# ================================================================ §5 batches (core)
add(T('batches', 'core', '§5', [
    nn('org_id', 'id'), nn('batch_id', 'id'), op('subject_id', 'id'), nn('owner_kind', 'enum', ins=('user', 'staff', 'unknown')),
    op('token', 'id'), nn('state', 'enum', "'live'", ins=('live', 'purging')),  # plan, report dropped (PL95b, §9g.2: no reader)
    nn('created_at', 'ts'), nn('updated_at', 'ts')], ['org_id', 'batch_id'],
    checks=["state = 'purging' OR token IS NOT NULL"],
    mongo_only=[('fence', 'long', 'QC5: incremented by purgeBatch at every write')],
    idx=[sub_ix('batches'),
         Ix('batches_purging', ['org_id', 'batch_id'], where="state = 'purging'", my=['org_id', 'state'],
            mg=dict(keys=['org_id', 'batch_id'], partial={'state': 'purging'}))],
    mongo_not_held=["state = 'purging' OR token set (TC16, PL95b): two fields"]))

add(T('batch_items', 'core', '§5', [
    nn('org_id', 'id'), nn('batch_id', 'id'), nn('item_key', 'id'), nn('run_id', 'id'), op('subject_id', 'id'),
    op('preflight', 'json'),
    op('outcome', 'enum', ins=('done', 'replayed', 'skipped', 'denied', 'suspended', 'failed', 'not-run', 'in-doubt', 'canceled')),
    op('detail', 'text'), nn('updated_at', 'ts')], ['org_id', 'batch_id', 'item_key'], idx=[sub_ix('batch_items')]))

add(T('batch_tombstones', 'core', '§5, §7d', [
    nn('org_id', 'id'), nn('batch_digest', 'h32'), nn('digest_alg', 'enum', ins=('hmac-sha256',)), op('key_id', 'id'), nn('at', 'ts'),
    op('expires_at', 'ts')], ['org_id', 'batch_digest'],
    idx=[Ix('batch_tombstones_key_id', ['key_id'], where='key_id IS NOT NULL', my=['key_id'],
            note='global, an R3 exception (TC26): the boot check'),
         Ix('batch_tombstones_expires', ['expires_at'], where='expires_at IS NOT NULL', my=['expires_at'],
            note='global, an R3 exception (TC26): the tombstone sweep')]))

# ================================================================ §5 events
add(T('events', 'events', '§5', [
    nn('topic', 'id'), nn('org_id', 'id'), nn('owner_key', 'id'), nn('event_id', 'id'), op('seq', 'big'),
    nn('payload', 'opaque'), nn('created_at', 'ts')], ['topic', 'org_id', 'owner_key', 'event_id'],
    mongo_only=[('fence', 'long', 'E4: $inc by a delivery insert and a release, never read')],
    idx=[Ix('events_seq', ['topic', 'seq'], unique=True, note='R3 exception; NULLs are distinct on the SQL stores',
            mg=dict(keys=['topic', 'seq'], partial={'seq': {'$type': 'long'}})),
         Ix('events_unnumbered', ['topic', 'created_at'], where='seq IS NULL', my=['topic', 'seq', 'created_at'],
            note='R3 exception'),
         Ix('events_backlog', ['org_id', 'topic', 'seq'], note='F5'),
         Ix('events_owner', ['org_id', 'owner_key', 'topic', 'seq'], where="owner_key <> ''",
            my=['org_id', 'owner_key', 'topic', 'seq'], note='§9b erasure')]))

add(T('event_topics', 'events', '§5', [nn('topic', 'id'), nn('last_seq', 'big')], ['topic'],
      mongo_only=[('fence', 'long', 'I1: $inc by every sweep batch, never read')]))

add(T('event_consumers', 'events', '§5', [
    nn('topic', 'id'), nn('consumer', 'id'), nn('cursor_seq', 'big', '0'),
    nn('status', 'enum', ins=('active', 'retired')), nn('last_polled_at', 'ts'), op('retired_at', 'ts'),
    nn('catch_up_seq', 'big'), op('caught_up_at', 'ts')], ['topic', 'consumer']))

add(T('event_deliveries', 'events', '§5', [
    nn('topic', 'id'), nn('consumer', 'id'), nn('seq', 'big'),
    nn('status', 'enum', ins=('pending', 'held', 'delivered', 'quarantined', 'released')), nn('is_open', 'bool'),
    nn('row_id', 'tok32'), nn('attempts', 'big', '0'), op('hold_token', 'tok32'), op('lease_until', 'ts'),
    op('next_at', 'ts'), op('first_at', 'ts'), op('dead_error', 'text'), op('dead_at', 'ts'), op('dead_attempts', 'big'),
    nn('releases', 'big', '0'), op('released_at', 'ts')], ['topic', 'consumer', 'seq'],
    checks=["is_open = (status IN ('pending', 'held', 'released'))", "(status = 'held') = (lease_until IS NOT NULL)"],
    idx=[Ix('event_deliveries_event', ['topic', 'seq'], note='F6, OE5; R3 exception'),
         Ix('event_deliveries_open', ['topic', 'consumer', 'seq'], where='is_open',
            my=['topic', 'consumer', 'is_open', 'seq'], note='E5; R3 exception'),
         Ix('event_deliveries_dead', ['topic', 'consumer', 'dead_at', 'seq'], where='dead_at IS NOT NULL',
            my=['topic', 'consumer', 'dead_at', 'seq'], note='OE8: one shape on every store; R3 exception')],
    mongo_not_held=["is_open = (status IN open): two fields (§5: the door writes both together)",
                    "(status = 'held') = (lease_until IS NOT NULL): two fields"]))

# ================================================================ §6 totals
add(T('org_usage', 'core', '§6', [
    nn('org_id', 'id'), nn('runs', 'big'), nn('input_tokens', 'big'), nn('output_tokens', 'big'),
    nn('total_tokens', 'big'),  # PL105b
    nn('cost_usd', 'usd9')], ['org_id']))  # updated_at DROPPED (PL95b, §9g.4: no reader)

add(T('daily_stats', 'core', '§6', [
    nn('org_id', 'id'), nn('agent', 'id'), nn('day', 'day'), nn('shard', 'int')] +
    [nn(c, 'big') for c in ('runs', 'completed', 'failed', 'canceled', 'input_tokens', 'output_tokens',
                             'total_tokens')] +  # PL105b
    [nn('cost_usd', 'usd9')] +
    [nn(c, 'big') for c in ('tool_calls', 'model_steps', 'dur_ms', 'dur_lt1s', 'dur_lt5s', 'dur_lt15s', 'dur_lt60s',
                             'dur_gte60s')], ['org_id', 'agent', 'day', 'shard']))

add(T('daily_scores', 'core', '§6', [
    nn('org_id', 'id'), nn('agent', 'id'), nn('day', 'day'), nn('shard', 'int'), nn('score_name', 'id')] +
    [nn(c, 'big') for c in ('sum_milli', 'count', 'lt25', 'lt50', 'lt75', 'gte75')],
    ['org_id', 'agent', 'day', 'shard', 'score_name']))

add(T('org_run_counts', 'core', '§6', [
    nn('org_id', 'id'), nn('status', 'enum', ins=RUN_STATUSES), nn('shard', 'int'), nn('count', 'big')], ['org_id', 'status', 'shard']))

# ================================================================ §7 tombstones, audit, people
add(T('run_tombstones', 'core', '§7, §7d', [
    nn('org_id', 'id'), nn('run_digest', 'h32'), nn('kind', 'enum', ins=('swept', 'erased')), nn('digest_alg', 'enum', ins=('hmac-sha256', 'sha256')),
    op('key_id', 'id'), nn('at', 'ts'), op('expires_at', 'ts'), op('work_scope', 'id'), op('work_key_hash', 'h32')],
    ['org_id', 'run_digest'],
    idx=[Ix('run_tombstones_key_id', ['key_id'], where='key_id IS NOT NULL', my=['key_id'],
            note='global, an R3 exception (TC26): the boot check'),
         Ix('run_tombstones_expires', ['expires_at'], where='expires_at IS NOT NULL', my=['expires_at'],
            note='global, an R3 exception (TC26): the tombstone sweep')]))

add(T('audit_log', 'core', '§7d', [
    nn('org_id', 'id'), nn('audit_id', 'id'), nn('at', 'ts'), nn('actor', 'id'), nn('action', 'text'),
    nn('target_kind', 'text'), nn('target_id', 'id'), op('reason', 'text'), op('acting_as', 'id'), op('subject_id', 'id'),
    op('detail', 'text')], ['org_id', 'audit_id'],
    idx=[Ix('audit_log_at', ['org_id', 'at', 'audit_id']),
         Ix('audit_log_subject', ['org_id', 'subject_id', 'audit_id'], where='subject_id IS NOT NULL',
            my=['org_id', 'subject_id', 'audit_id'], note='LD4'),
         Ix('audit_log_actor', ['org_id', 'actor', 'audit_id'], note='LD5'),
         Ix('audit_log_acting_as', ['org_id', 'acting_as', 'audit_id'], note='LD5')]))

add(T('person_records', 'core', '§7d', [
    nn('org_id', 'id'), nn('subject_id', 'id'), nn('namespace', 'id'), nn('record_key', 'id'), nn('value', 'text')],
    ['org_id', 'subject_id', 'namespace', 'record_key'],
    idx=[Ix('person_records_key', ['org_id', 'namespace', 'record_key'], note='IN2: one namespace across persons')]))

# ================================================================ §7b package 9
add(T('suggestions', 'core', '§7b', [
    nn('org_id', 'id'), nn('sugg_id', 'id'), nn('scope', 'enum', ins=('personal', 'org')), op('owner_subject_id', 'id'),
    nn('type', 'enum', ins=('memory-lesson',)), nn('status', 'enum', ins=('pending', 'approved', 'rejected')),
    nn('rule', 'text'), nn('mechanism', 'text'), op('vector', 'bytes'), op('embed_model_id', 'text'),
    nn('created_at', 'ts'), op('decided_at', 'ts'), op('decided_by', 'id')], ['org_id', 'sugg_id'],
    checks=["(scope = 'personal') = (owner_subject_id IS NOT NULL)"],
    idx=[Ix('suggestions_owner', ['org_id', 'owner_subject_id'], where='owner_subject_id IS NOT NULL',
            my=['org_id', 'owner_subject_id']),
         Ix('suggestions_decided_by', ['org_id', 'decided_by'], where='decided_by IS NOT NULL', my=['org_id', 'decided_by']),
         Ix('suggestions_pending', ['org_id', 'created_at', 'sugg_id'], where="status = 'pending'",
            my=['org_id', 'status', 'created_at', 'sugg_id'])],
    mongo_not_held=["(scope = 'personal') = (owner_subject_id IS NOT NULL): two fields"]))

add(T('suggestion_evidence', 'core', '§7b', [
    nn('org_id', 'id'), nn('sugg_id', 'id'), nn('evidence_id', 'id'), op('run_id', 'id'), op('source_suggestion_id', 'id'),
    op('subject_id', 'id'), op('thread_id', 'id'), nn('tainted', 'bool'), nn('added_at', 'ts')],
    ['org_id', 'sugg_id', 'evidence_id'],
    checks=['(run_id IS NULL) <> (source_suggestion_id IS NULL)'],
    idx=[Ix('suggestion_evidence_run_once', ['org_id', 'sugg_id', 'run_id'], unique=True,
            note='NULL run_id is distinct (promotion rows)',
            mg=dict(keys=['org_id', 'sugg_id', 'run_id'], partial={'run_id': {'$type': 'string'}})),
         Ix('suggestion_evidence_source_once', ['org_id', 'sugg_id', 'source_suggestion_id'], unique=True,
            mg=dict(keys=['org_id', 'sugg_id', 'source_suggestion_id'],
                    partial={'source_suggestion_id': {'$type': 'string'}})),
         sub_ix('suggestion_evidence'),
         Ix('suggestion_evidence_run', ['org_id', 'run_id'], where='run_id IS NOT NULL', my=['org_id', 'run_id']),
         Ix('suggestion_evidence_thread', ['org_id', 'thread_id'], where='thread_id IS NOT NULL', my=['org_id', 'thread_id'])],
    mongo_not_held=['exactly one of run_id, source_suggestion_id: two fields']))

add(T('cache', 'cache', '§7b', [
    nn('org_id', 'id'), nn('cache_key', 'id'), nn('value', 'text'), op('expires_at', 'ts')], ['org_id', 'cache_key'],
    idx=[Ix('cache_expiry', ['org_id', 'expires_at'], where='expires_at IS NOT NULL', my=['org_id', 'expires_at'])]))

# THE WORK HANDLE'S RECORDS (B18, lead ruling; design §9f item 2, D:7860-7871: the kept `WorkStore` members
# append/list/read/appendReady/appendMany/deferReady/dropReady/ackOnce/deleteIdPrefix/listNamespaces), in the
# organization the handle names. 0.18's gnl_work_log/_seq/_ready/_kv (ackOnce marks) by organization, under names 0.18 did not use.
add(T('work_records', 'queue', 'B18', [
    nn('org_id', 'id'), nn('ns', 'id'), nn('record_id', 'id'), nn('seq', 'big'), nn('payload', 'opaque'), nn('ts', 'big')], ['org_id', 'ns', 'record_id'],
    idx=[Ix('work_records_order', ['org_id', 'ns', 'seq', 'ts', 'record_id'])]))

add(T('work_record_seq', 'queue', 'B18', [
    nn('org_id', 'id'), nn('ns', 'id'), nn('seq', 'big')], ['org_id', 'ns']))

add(T('work_ready_set', 'queue', 'B18', [
    nn('org_id', 'id'), nn('rset', 'id'), nn('record_id', 'id'), nn('ns', 'id'), nn('kind', 'id'), nn('not_before', 'big'), nn('rnk', 'dbl'),
    nn('entry_seq', 'big'),  # the set's append order: ties of rank are taken in it, as 0.18's (rnk, seq)
    op('hold', 'id'), op('hproc', 'id'), op('hat', 'big'), op('httl', 'big')], ['org_id', 'rset', 'record_id'],
    idx=[Ix('work_ready_set_take', ['org_id', 'rset', 'rnk', 'entry_seq']), Ix('work_ready_set_seq', ['org_id', 'rset', 'entry_seq'])]))

add(T('work_acks', 'queue', 'B18', [
    nn('org_id', 'id'), nn('ack_key', 'id')], ['org_id', 'ack_key']))

add(T('mcp_pins', 'extension', '§7b', [
    nn('org_id', 'id'), nn('server', 'id'), nn('tool', 'id'), nn('description_hash', 'h16or32'),
    nn('hash_len', 'int', inl=(16, 64)), op('unparsed_key', 'text')], ['org_id', 'server', 'tool'],  # pinned_at DROPPED (PL95b, §9g.4: no reader)
    checks=['OCTETLEN(description_hash) * 2 = hash_len'],
    mongo_not_held=['the hash length equals hash_len: two fields']))

add(T('store_facts', 'core', '§7b', [
    nn('fact_key', 'id255'), op('value', 'text'), op('value_number', 'big'), nn('updated_at', 'ts')], ['fact_key'],
    checks=['(value IS NULL) <> (value_number IS NULL)'], mongo_not_held=['exactly one of value, value_number: two fields']))

add(T('schema_migrations', 'core', '§7b', [
    nn('step', 'id'), nn('state', 'enum', ins=('done', 'failed', 'blocked')), nn('attempts', 'int'),
    op('last_error', 'text'), op('blocked_by', 'text'), op('register', 'text'), op('data_version', 'text'),
    op('package_version', 'text'), op('detail', 'text'), nn('started_at', 'ts'), op('finished_at', 'ts')], ['step']))

add(T('ext_records', 'core', '§7b', [
    nn('org_id', 'id'), nn('namespace', 'id'), nn('record_key', 'id'), op('subject_id', 'id'), op('thread_id', 'id'),
    op('run_id', 'id'), op('family_root_id', 'id'), nn('value', 'text'), nn('rev', 'big'), nn('created_at', 'ts'),
    nn('updated_at', 'ts')],
    ['org_id', 'namespace', 'record_key'],
    idx=[Ix('ext_records_created', ['org_id', 'namespace', 'created_at', 'record_key']),
         sub_ix('ext_records'),
         Ix('ext_records_thread', ['org_id', 'thread_id'], where='thread_id IS NOT NULL', my=['org_id', 'thread_id']),
         Ix('ext_records_run', ['org_id', 'run_id'], where='run_id IS NOT NULL', my=['org_id', 'run_id']),
         Ix('ext_records_family', ['org_id', 'family_root_id'], where='family_root_id IS NOT NULL',
            my=['org_id', 'family_root_id'])]))

# PL77a (27 Nov 2026): the developer's counters (namespace 'user') and every other number the design adds to
# (namespace 'suggstats'); one row per (key, field); the hashes are sha256 of the full text, raw bytes, as
# step_key_hash (TC15). getCounters(key) reads the primary key's prefix (org_id, namespace, key_hash).
# PL78b (27 Nov 2026): subject_id (nullable; set for a counter kept for a person, NULL for a developer's counter)
# and the erasure index (org_id, subject_id) over rows where it is set, as ext_records has.
add(T('counters', 'core', '§7b', [
    nn('org_id', 'id'), nn('namespace', 'enum', ins=('user', 'suggstats')), nn('key_hash', 'h32'), nn('field_hash', 'h32'),
    nn('counter_key', 'text'), nn('field', 'text'), op('subject_id', 'id'), nn('value', 'dbl'),
    nn('updated_at', 'ts')],
    ['org_id', 'namespace', 'key_hash', 'field_hash'],
    idx=[sub_ix('counters')]))

# ================================================================ §7c staff
add(T('staff_users', 'staff', '§7c', [
    nn('id', 'id320'), op('email', 'text'), op('email_key', 'id320'), op('name', 'text'), op('org_id', 'id'),
    op('kind', 'text'), nn('created_at', 'ts'), op('expires_at', 'ts'), op('last_used_at', 'ts'),
    nn('revoked', 'bool', 'false')], ['id'],
    idx=[Ix('staff_users_email_key', ['email_key'], unique=True,
            mg=dict(keys=['email_key'], partial={'email_key': {'$type': 'string'}})), Ix('staff_users_org', ['org_id'])]))

add(T('staff_tokens', 'staff', '§7c', [nn('token_hash', 'h32'), nn('user_id', 'id320')], ['token_hash'],
      idx=[Ix('staff_tokens_user', ['user_id'])]))

add(T('staff_user_roles', 'staff', '§7c', [nn('user_id', 'id320'), nn('role', 'id'), nn('ord', 'small')], ['user_id', 'role']))  # ord: PL95b, §9g.4 (today's order)
add(T('staff_user_permissions', 'staff', '§7c', [nn('user_id', 'id320'), nn('permission', 'id'), nn('ord', 'small')], ['user_id', 'permission']))  # ord: PL95b, §9g.4
add(T('staff_seats', 'staff', '§7c', [nn('slot', 'int'), nn('user_id', 'id320')], ['slot'],
      idx=[Ix('staff_seats_user', ['user_id'], unique=True)]))
add(T('licence', 'staff', '§7c', [nn('name', 'id'), op('seats', 'int')], ['name']))

add(T('staff_audit', 'staff', '§7c', [
    nn('id', 'id255'), nn('writer', 'id'), nn('seq', 'big'), nn('ts', 'ms'), op('principal_id', 'id320'), op('kind', 'text'),
    op('org_id', 'id'), op('subject_ref', 'id320'), nn('path', 'text'), nn('method', 'text'), nn('action', 'text'),
    op('permission', 'text'), nn('allowed', 'bool'), op('reason', 'text'), op('detail', 'text'), op('status', 'int'),
    nn('tampered_before_erasure', 'bool', 'false'), op('anonymised_by', 'id'), op('key_id', 'id'), op('mac', 'text')],
    ['id'],
    idx=[Ix('staff_audit_org_ts', ['org_id', 'ts']), Ix('staff_audit_principal', ['principal_id']),
         Ix('staff_audit_subject_ref', ['subject_ref']), Ix('staff_audit_writer_seq', ['writer', 'seq'], unique=True)]))

# ================================================================ §9b package 5
add(T('run_changes', 'core', '§9b package 5', [nn('org_id', 'id'), nn('run_id', 'id'), nn('changed_at', 'ts')],
      ['org_id', 'run_id'], idx=[Ix('run_changes_changed', ['org_id', 'changed_at', 'run_id'])]))

assert len(TABLES) == 69, len(TABLES)  # 65 + the four work tables (B18)

# R13 on MongoDB: a FOR UPDATE read is a write of the document's `fence` (`$inc: 1`), so a concurrent writer conflicts.
# The store layer writes it on these collections (sql-helpers.ts mongoLockedRead/mongoFenceMany); declared as a long.
FENCED_BY_LOCKED_READ = ('runs', 'run_holds', 'run_details', 'threads', 'subjects', 'organizations',
                         'run_tombstones', 'schema_migrations', 'mark_intents', 'store_facts',
                         'semantic_pairs', 'questions', 'request_totals', 'staff_users', 'staff_seats', 'licence',
                         'jobs', 'job_lanes', 'job_type_slots', 'batch_items',
                         'mcp_pins', 'suggestions', 'suggestion_evidence', 'person_records', 'ext_records',
                         'event_consumers', 'triggers', 'trigger_fires', 'message_batches', 'steps', 'audit_log')
for _t in TABLES:
    if _t.name in FENCED_BY_LOCKED_READ and not any(f[0] == 'fence' for f in _t.mongo_only):
        _t.mongo_only.append(('fence', 'long', 'R13: $inc by a FOR UPDATE read on MongoDB, never read'))

# ================================================================ emitters
def q(d, n):
    return '`%s`' % n if d in ('my', 'ma') else '"%s"' % n


def default_sql(d, c):
    v = c.default
    if v is None:
        return ''
    if c.kind == 'bool':
        v = {'pg': v, 'my': 'FALSE' if v == 'false' else 'TRUE', 'ma': 'FALSE' if v == 'false' else 'TRUE',
             'sq': '0' if v == 'false' else '1'}[d]
    return ' DEFAULT %s' % v


def col_checks(c):
    out = []
    n = c.name
    if c.ins:
        lst = ', '.join("'%s'" % v for v in c.ins)
        out.append(('%s IN (%s)' % (n, lst)) if not c.null else ('%s IS NULL OR %s IN (%s)' % (n, n, lst)))
    if c.inl:
        lst = ', '.join(str(v) for v in c.inl)
        out.append(('%s IN (%s)' % (n, lst)) if not c.null else ('%s IS NULL OR %s IN (%s)' % (n, n, lst)))
    if c.ge is not None:
        out.append(('%s >= %s' % (n, c.ge)) if not c.null else ('%s IS NULL OR %s >= %s' % (n, n, c.ge)))
    if c.gt is not None:
        out.append(('%s > %s' % (n, c.gt)) if not c.null else ('%s IS NULL OR %s > %s' % (n, n, c.gt)))
    return out


def fix_check(d, s):
    if 'OCTETLEN(' in s:
        fn = {'pg': 'octet_length', 'my': 'LENGTH', 'ma': 'LENGTH', 'sq': 'length'}[d]
        s = s.replace('OCTETLEN(', fn + '(')
    return s


def quote_expr(d, s, cols):
    # quote reserved column names inside expressions (count, key, rule, type, cursor, ...)
    import re
    reserved = {'key', 'count', 'rule', 'type', 'cursor', 'match', 'register', 'status', 'kind', 'state', 'slot', 'value',
                'text', 'level', 'name', 'source', 'owner', 'at', 'v', 'seq', 'scope', 'strict', 'reason', 'action',
                'override', 'answers', 'identity', 'channel', 'path', 'method', 'permission', 'ts', 'id'}
    def rep(m):
        w = m.group(0)
        return q(d, w) if w in cols and w in reserved else w
    return re.sub(r'(?<![\'"`\w])[a-z_][a-z0-9_]*(?![\'"`\w])', rep, s)


def emit_sql(d):
    T_ = TYPES[d]
    out = []
    head = {'pg': 'Postgres 16', 'my': 'MySQL 8.4', 'ma': 'MariaDB 11.4', 'sq': 'SQLite (3.37 or later, STRICT tables)'}[d]
    out.append('-- gnl store format %d, generated by generate.py: do not edit by hand. '
               '%s. %d tables.' % (STORE_FORMAT, head, len(TABLES)))
    out.append('-- A column has a DEFAULT only where the design states one (TC25); a write that omits another column fails.')
    out.append('-- Generated by generate.py from one table model; every table and index is named gnl_<name> (R0).')
    if d in ('my', 'ma'):
        out.append('-- Ids and keys are VARBINARY(4 x limit) (R0b); free text is LONGBLOB; times are DATETIME(6) in UTC.')
        out.append('-- A partial index of the design is the full index with org_id first and the predicate columns (§8b).')
        out.append('SET NAMES utf8mb4;')
    if d == 'ma':
        out.append('-- MariaDB: JSON is an alias of LONGTEXT with a JSON_VALID check; STORED generated columns as MySQL;')
        out.append('-- no partial or functional index is used by this schema on either MySQL or MariaDB.')
    if d == 'sq':
        out.append('-- Times are INTEGER milliseconds since the Unix epoch (§1 THE TIME TYPE); booleans are INTEGER 0/1;')
        out.append('-- EVERY money column, budget_usd_limit included, is INTEGER nano-dollars (x 10^9; TC19 amends TC11),')
        out.append('-- so one store never compares two units.')
        out.append('PRAGMA foreign_keys = ON;')
    if d == 'pg':
        out.append('-- Ids and keys are text COLLATE "C" (byte order, R0b, P9-24); digests are bytea (TC11).')
    out.append('')
    for t in TABLES:
        cols = [c for c in t.cols if c != 'STATUS']
        names = set(c.name for c in cols) | ({'status'} if t.gen else set())
        out.append('-- %s  [%s]  package: %s' % (t.name, t.sec, t.pkg))
        if t.gen:
            out.append("--   status (R5): never admitted with outcome NULL derives 'pending'; admitted with outcome NULL 'completed' (TC21).")
        lines = []
        checks = []
        for c in t.cols:
            if c == 'STATUS':
                g = t.gen[1]
                if d == 'pg':
                    lines.append('  %s text GENERATED ALWAYS AS (%s) STORED' % (q(d, 'status'), g))
                elif d in ('my', 'ma'):
                    lines.append('  %s VARBINARY(32) GENERATED ALWAYS AS (%s) STORED' % (q(d, 'status'), g))
                else:
                    lines.append('  %s TEXT GENERATED ALWAYS AS (%s) STORED' % (q(d, 'status'), g))
                continue
            typ = T_[c.kind]
            lines.append('  %s %s%s%s' % (q(d, c.name), typ, '' if c.null else ' NOT NULL', default_sql(d, c)))
            checks += col_checks(c)
        for name, expr in t.mysql_only:
            if d in ('my', 'ma'):
                lines.append('  %s TINYINT(1) GENERATED ALWAYS AS (%s) STORED' % (q(d, name), expr))
        checks += t.checks
        lines.append('  CONSTRAINT %s PRIMARY KEY (%s)' % (q(d, 'gnl_%s_pkey' % t.name), ', '.join(q(d, c) for c in t.pk)))
        for i, ck in enumerate(checks, 1):
            ck = fix_check(d, ck)
            ck = quote_expr(d, ck, names)
            lines.append('  CONSTRAINT %s CHECK (%s)' % (q(d, 'gnl_%s_ck%d' % (t.name, i)), ck))
        for cols_, ref, rcols in t.fks:
            lines.append('  CONSTRAINT %s FOREIGN KEY (%s) REFERENCES %s (%s)' % (
                q(d, 'gnl_%s_%s_fk' % (t.name, ref)), ', '.join(q(d, c) for c in cols_), q(d, 'gnl_' + ref),
                ', '.join(q(d, c) for c in rcols)))
        tail = ')'
        if d in ('my', 'ma'):
            tail = ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 ROW_FORMAT=DYNAMIC'
        if d == 'sq':
            tail = ') STRICT'
        out.append('CREATE TABLE %s (\n%s\n%s;' % (q(d, 'gnl_' + t.name), ',\n'.join(lines), tail))
        for ix in t.idx:
            r = ix_form(d, ix)
            if isinstance(r, str):
                out.append('-- index gnl_%s: not created here. %s' % (ix.name, r[5:].strip()))
                continue
            cols_, where = r
            s = 'CREATE %sINDEX %s ON %s (%s)' % ('UNIQUE ' if ix.unique else '', q(d, 'gnl_' + ix.name),
                                                   q(d, 'gnl_' + t.name), ', '.join(q(d, c) for c in cols_))
            if where:
                s += ' WHERE ' + quote_expr(d, where, names)
            out.append(s + ';')
        out.append('')
    return '\n'.join(out) + '\n'


def ix_form(d, ix):
    if d in ('pg',):
        return ix.cols, ix.where
    if d == 'sq':
        return (ix.sq or ix.cols), ix.where
    # MySQL / MariaDB
    if isinstance(ix.my, str):
        return ix.my
    if ix.where and ix.my is None:
        raise SystemExit('partial index without MySQL form: ' + ix.name)
    return (ix.my or ix.cols), None


def mongo_form(ix):
    if isinstance(ix.mg, str):
        return ix.mg
    if isinstance(ix.mg, dict):
        return ix.mg['keys'], ix.mg.get('partial')
    r = ix_form('my', ix)
    if isinstance(r, str):
        return r
    return r[0], None


def js(v):
    import json
    return json.dumps(v)


def emit_mongo():
    out = ['// gnl store format %d, generated by generate.py: do not edit by hand. MongoDB' % STORE_FORMAT,
           '// (replica set). %d collections.' % len(TABLES),
           '// Generated by generate.py. Every statement sits in one function, createGnlSchema(db), and nothing runs when the',
           '// file is loaded: the package is "sideEffects": false, and the store calls the function with a recorder in',
           '// place of mongosh\'s db (store/schema/ddl.ts). By hand, against the target database:',
           '//   mongosh "<uri>/<db>" --eval \'load("mongodb.js"); createGnlSchema(db)\'',
           '// The body is not indented, so each statement starts its line (the schema tests read it that way).',
           '// Each table is a collection gnl_<name>; its key is a unique index gnl_<name>_pkey on the key fields.',
           '// A partial index of the design is a plain index on MongoDB (§7d rules) unless the design gives a MongoDB',
           '// partial filter (job_lanes, jobs run lookup, triggers, batches, events, steps). Every collection has a',
           '// validator (TC23): "required" lists every NOT NULL field, and every field has its bsonType (a nullable',
           '// field accepts its type or null): times date, digests binData, money decimal, whole numbers int or long (TC28;',
           '// steps.seq and events.seq long only: a partial unique index filters them by $type long),',
           '// booleans bool, ids and text string; a JSON column has no bsonType. The single-field CHECKs are enum /',
           '// minimum. A CHECK over two fields that $jsonSchema cannot say is held by the write\'s own condition in its',
           '// transaction (§3b.4 STORES THAT DIFFER); each one is listed per collection below as "not held by a validator".',
           '// Times are BSON Date; budget_usd_limit and the spend columns Decimal128 (TC11, TC19); digests BinData (TC11).',
           '',
           'function createGnlSchema(db) {',
           '']
    for t in TABLES:
        props = {}
        required = []
        for c in t.cols:
            if c == 'STATUS':
                # the derived status is written by the shared function in the same write (§8b); never NULL
                props['status'] = {'bsonType': 'string'}
                required.append('status')
                continue
            p = {}
            bt = MONGO_TYPE[c.kind]
            if bt is not None:
                # TC28: a whole-number field accepts int or long; a seq under a $type 'long' partial index stays long
                if bt in ('int', 'long') and not (t.name in ('steps', 'events') and c.name == 'seq'):
                    bt = ['int', 'long']
                p['bsonType'] = (bt if isinstance(bt, list) else [bt]) + ['null'] if c.null else bt
            if not c.null:
                required.append(c.name)
            if c.ins:
                p['enum'] = list(c.ins) + ([None] if c.null else [])
            if c.inl:
                p['enum'] = list(c.inl) + ([None] if c.null else [])
            if c.ge is not None:
                p['minimum'] = c.ge
            elif c.gt is not None:
                p['minimum'] = c.gt
                p['exclusiveMinimum'] = True
            props[c.name] = p
        for name, typ, why in t.mongo_only:
            props[name] = {'bsonType': ['int', 'long'] if typ in ('int', 'long') else typ}
        schema = {'bsonType': 'object', 'required': required, 'properties': props}
        if t.mongo_extra:
            schema.update(t.mongo_extra)
        out.append('// %s  [%s]  package: %s' % (t.name, t.sec, t.pkg))
        if t.gen:
            out.append("//   status (R5): never admitted with outcome NULL derives 'pending'; admitted with outcome NULL 'completed' (TC21).")
        for n in t.mongo_held:
            out.append('//   held by the validator: ' + n)
        for n in t.mongo_not_held:
            out.append('//   not held by a validator: ' + n)
        for name, typ, why in t.mongo_only:
            out.append('//   MongoDB-only field %s (%s, not required): %s' % (name, typ, why))
        out.append("db.createCollection(%s, { validator: { $jsonSchema: %s }, "
                   "validationLevel: 'strict', validationAction: 'error' });" % (js('gnl_' + t.name), js(schema)))
        keys = {c: 1 for c in t.pk}
        out.append('db.getCollection(%s).createIndex(%s, { name: %s, unique: true });' % (
            js('gnl_' + t.name), js(keys), js('gnl_%s_pkey' % t.name)))
        for ix in t.idx:
            r = mongo_form(ix)
            if isinstance(r, str):
                out.append('// index gnl_%s: not created here. %s' % (ix.name, r[5:].strip()))
                continue
            cols_, partial = r
            opts = {'name': 'gnl_' + ix.name}
            if ix.unique:
                opts['unique'] = True
            if partial:
                opts['partialFilterExpression'] = partial
            out.append('db.getCollection(%s).createIndex(%s, %s);' % (js('gnl_' + t.name), js({c: 1 for c in cols_}), js(opts)))
        out.append('')
    out.append('}')
    return '\n'.join(out) + '\n'


if __name__ == '__main__':
    outd = sys.argv[1] if len(sys.argv) > 1 else '.'
    for d, f in (('pg', 'postgres.sql'), ('my', 'mysql.sql'), ('ma', 'mariadb.sql'), ('sq', 'sqlite.sql')):
        open(os.path.join(outd, f), 'w').write(emit_sql(d))
    open(os.path.join(outd, 'mongodb.js'), 'w').write(emit_mongo())
    ni = sum(len(t.idx) for t in TABLES)
    print('tables', len(TABLES), 'design indexes', ni)
