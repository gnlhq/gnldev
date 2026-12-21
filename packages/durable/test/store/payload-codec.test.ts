// THE PAYLOAD CODEC (PL132): only what today's 0.18 suite cannot catch on the new store: the exact stored text of a
// value with U+0000 (TC10: superjson escapes it, a Postgres `jsonb` column refuses even the escape), the round trip
// of Date, `undefined` inside an object, Map, BigInt and U+0000 through a domain's own write and read, and the
// server-free MongoDB check that every opaque payload field's validator accepts the codec's text (a string).
import { readFileSync } from 'node:fs';
import { describe, expect, it as plainIt } from 'vitest';
import { payloadOf, payloadOrAbsent, payloadText, payloadTextOrNull } from '../../src/store/values.js';

const VALUE = { at: new Date('2026-11-29T10:00:00.000Z'), gone: undefined, m: new Map([['k', 1]]), n: 12345678901234567890n, s: 'a\u0000b' };

describe('the payload codec', () => {
  plainIt('writes U+0000 escaped, exactly as superjson does, and reads every value back as it went in', () => {
    expect(payloadText('a\u0000b')).toBe('{"json":"a\\u0000b"}');
    const back = payloadOf<typeof VALUE>(payloadText(VALUE));
    expect(back).toEqual(VALUE);
    expect('gone' in back).toBe(true);
    expect(back.at).toBeInstanceOf(Date);
    expect(back.m).toBeInstanceOf(Map);
    expect(typeof back.n).toBe('bigint');
    expect(payloadOf(payloadText(undefined))).toBeUndefined();
    expect(payloadTextOrNull(undefined)).toBeNull();
    expect(payloadOrAbsent(null)).toBeUndefined();
    expect(payloadOf(Buffer.from(payloadText(VALUE), 'utf8'))).toEqual(VALUE);
    expect(() => payloadOf(null)).toThrow();
  });

  plainIt('MongoDB: every opaque payload field\'s validator accepts the codec\'s text (no bsonType restriction)', () => {
    const js = readFileSync(new URL('../../src/store/ddl/mongodb.js', import.meta.url), 'utf8');
    const fields: Record<string, string[]> = {
      gnl_steps: ['payload'], gnl_run_events: ['payload'], gnl_run_waits: ['reason', 'resume_payload'], gnl_runs: ['cancel_reason', 'outcome_error'],
      gnl_run_details: ['input', 'output'], gnl_messages: ['content', 'metadata'], gnl_threads: ['metadata'], gnl_working_memory: ['data'], gnl_vectors: ['metadata'],
      gnl_events: ['payload'], gnl_jobs: ['payload'], gnl_triggers: ['input'], gnl_questions: ['prompt'], gnl_tool_call_late_reports: ['result'],
      gnl_tool_calls: ['result', 'error', 'task_spec', 'comp_result'], gnl_call_claims: ['result', 'error'],
    };
    for (const [coll, cols] of Object.entries(fields)) {
      const line = js.split('\n').find((l) => l.includes(`db.createCollection("${coll}"`));
      expect(line, coll).toBeDefined();
      const schema = JSON.parse(line!.slice(line!.indexOf('$jsonSchema: ') + 13, line!.lastIndexOf('} },') + 1)) as { properties: Record<string, { bsonType?: unknown }> };
      for (const c of cols) {
        const t = schema.properties[c]?.bsonType;
        expect(t === undefined || t === 'string' || (Array.isArray(t) && t.includes('string')), `${coll}.${c}`).toBe(true);
      }
    }
  });

  plainIt('Postgres: the opaque payload columns are text, never jsonb (jsonb refuses U+0000 even escaped)', () => {
    const sql = readFileSync(new URL('../../src/store/ddl/postgres.sql', import.meta.url), 'utf8');
    const cols: Record<string, string[]> = {
      gnl_steps: ['payload'], gnl_run_events: ['payload'], gnl_run_waits: ['reason', 'resume_payload'], gnl_runs: ['cancel_reason', 'outcome_error'],
      gnl_run_details: ['input', 'output'], gnl_messages: ['content', 'metadata'], gnl_threads: ['metadata'], gnl_working_memory: ['data'], gnl_vectors: ['metadata'],
      gnl_events: ['payload'], gnl_jobs: ['payload'], gnl_triggers: ['input'], gnl_questions: ['prompt'], gnl_tool_call_late_reports: ['result'],
      gnl_tool_calls: ['result', 'error', 'task_spec', 'comp_result'], gnl_call_claims: ['result', 'error'],
    };
    for (const [coll, cs] of Object.entries(cols)) {
      const body = sql.slice(sql.indexOf(`CREATE TABLE "${coll}" (`)).split('\n);')[0]!;
      for (const c of cs) expect(body, `${coll}.${c}`).toMatch(new RegExp(`^ {2}"${c}" text\\b`, 'm'));
    }
  });
});
