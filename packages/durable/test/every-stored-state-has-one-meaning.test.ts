// `@gnldev/durable/states`: every state the store's own schema allows has a kind, no other state has one, and a state no
// table holds is "not known". Reading an unknown or an unfinished state as completed is the fault this table is there for.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { RUN_STATE_KINDS, WORKFLOW_STATE_KINDS, JOB_STATE_KINDS, TRIGGER_STATE_KINDS, stateKindOf } from '../src/states.js';
import { WORKFLOW_RUN_STATUSES } from '../src/index.js';
import { STORED_STATES } from './stored-states.js';

const TABLES: Array<[keyof typeof STORED_STATES, Readonly<Record<string, string>>]> = [
  ['run', RUN_STATE_KINDS], ['workflow', WORKFLOW_STATE_KINDS], ['job', JOB_STATE_KINDS], ['trigger', TRIGGER_STATE_KINDS],
];

describe('what a stored state means', () => {
  it.each(TABLES)('%s: the table holds the states the schema allows, all of them and no other', (what, table) => {
    expect(STORED_STATES[what].length).toBeGreaterThan(1);
    expect(Object.keys(table).sort()).toEqual([...STORED_STATES[what]].sort());
  });

  it('the list a workflow status is filtered by is the same one', () => {
    expect([...WORKFLOW_RUN_STATUSES].sort()).toEqual(Object.keys(WORKFLOW_STATE_KINDS).sort());
  });

  it.each(TABLES)('%s: one state alone is completed', (what, table) => {
    expect(STORED_STATES[what].filter((s) => stateKindOf(table as never, s) === 'completed')).toEqual([what === 'run' || what === 'workflow' ? 'completed' : 'done']);
  });

  it('a state that is in no table is not known: a newer word, another table\'s, an object\'s own names, no text', () => {
    for (const s of ['hibernating', 'done', 'COMPLETED', '', 'constructor', '__proto__', 'toString', undefined, null, 1, {}]) {
      expect(stateKindOf(RUN_STATE_KINDS, s), String(s)).toBeUndefined();
    }
  });

  it('the module loads nothing at run time, so a browser bundle can carry it', () => {
    const source = readFileSync(fileURLToPath(new URL('../src/states.ts', import.meta.url)), 'utf8');
    const imports = source.split('\n').filter((l) => /^import\b|^export .* from /.test(l));
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.filter((l) => !/^(import|export) type /.test(l))).toEqual([]);
  });
});
