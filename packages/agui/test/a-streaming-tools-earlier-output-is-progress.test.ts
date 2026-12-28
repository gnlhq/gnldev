// A tool that yields before it answers has one result. AG-UI wrote each earlier output as a TOOL_CALL_RESULT, so a client
// took the first of them for the tool's answer; it is a `gnl.tool-progress` event, as on the other wires, and the result
// is the last output.
import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { InMemoryStorage } from '@gnldev/durable';
import { createAguiRoute } from '../src/route.js';
import { scriptedModel } from '../../durable/test/scripted-model.js';
import { call } from './call.js';

describe('a streaming tool over AG-UI', () => {
  it('its earlier outputs are progress, and its last one the one result', async () => {
    const look = { description: 'look', inputSchema: z.object({ n: z.number() }), idempotent: true, execute: async function* () { yield 'a third'; yield 'two thirds'; yield 'seen'; } };
    const model = scriptedModel((results) => (results === 0 ? { call: true } : { say: 'done' }));
    const app = createAguiRoute({ storage: new InMemoryStorage(), memory: false, agents: { a: { model, tools: { look } } } } as never, { allowOpenAccess: true, protectionsBanner: false } as never);
    const res = await call(app as never, '/agents/a/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ runId: 'x', prompt: 'p' }) });
    const events = (await res.text()).split('\n\n').filter((f) => f.startsWith('data:')).map((f) => JSON.parse(f.slice(5)));
    const progress = events.filter((e) => e.name === 'gnl.tool-progress');
    expect(JSON.stringify(progress)).toContain('a third');
    expect(JSON.stringify(progress)).toContain('two thirds');
    const results = events.filter((e) => e.type === 'TOOL_CALL_RESULT');
    expect(results).toHaveLength(1);
    expect(JSON.stringify(results[0])).toContain('seen');
    expect(events.indexOf(results[0])).toBeGreaterThan(events.indexOf(progress.at(-1)));
    expect(events.at(-1).type).toBe('RUN_FINISHED');
  });
});
