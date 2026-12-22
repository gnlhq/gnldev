// A caller-supplied thread id becomes a key SEGMENT, and `parseJournalKey` claims any key with a
// `:model:` or `:tool:` segment as a run record — whatever namespace it started in. So an id named
// 'model' does not look odd, it RENAMES ITS OWN KEYSPACE, and the next sweep purges that "run" by
// prefix.
//
// The check existed before this file, in exactly one place: memKey. Nothing held it — the guard
// carried a comment citing an audit ("an unrelated user's messages went 1 → 0") and no test — and
// more importantly `mem:` was not the only door. Measured before the rule moved beside the regex
// that creates it:
//
//   rag's SemanticMemory wrote `mem:model:working` by hand   → sweepRuns purged 'mem',  2 users gone
//   durable's own semKey wrote `xthr:model:sem-pay-…`        → sweepRuns purged 'xthr', 2 users' dedup gone
//
// The second one needs no memory configured at all: a deployment using threadId purely for
// idempotency never calls memKey, which is the shape retention.ts names in its own comment.
import { describe, it, expect } from 'vitest';
import { InMemoryStorage, toJournal, assertThreadId, memKey, runKeys } from '../src/index.js';
import { runDurable } from '../src/run.js';
import { semKey } from '../src/semantic-dup.js';
import { sweepRuns } from '../src/retention.js';

const replyModel: any = {
  specificationVersion: 'v4', provider: 'm', modelId: 'm', supportedUrls: {},
  doGenerate: async () => ({
    content: [{ type: 'text', text: 'reply' }], finishReason: { unified: 'stop', raw: 'stop' },
    usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } }, warnings: [],
  }),
  doStream: async () => { throw new Error('not used'); },
};

const POISON = ['model', 'tool', 'a:model', 'model:b', 'x:tool:y'];

// Listed by hand on purpose: a new builder is a new door, and both properties below read this ONE
// list — the guard, and retention's ability to read the key back.
const BUILDERS: Array<[string, (t: string) => string]> = [
  ['memKey', (t) => memKey(t, 'working')],
  ['runKeys.toolThread', (t) => runKeys.toolThread(t, 'pay', 'h')],
  ['semKey', (t) => semKey(t, 'pay', 'h')],
];

describe('a thread id cannot rename its own keyspace', () => {
  it('EVERY key builder that takes a thread id refuses the two reserved words', () => {
    for (const [name, build] of BUILDERS) {
      for (const bad of POISON) {
        expect(() => build(bad), `${name} accepted '${bad}'`).toThrow(/collide with the journal's key schema/);
      }
      // …and the CONTROL half: a guard that refuses everything protects nothing, and an id with a
      // colon in it must still work — sweepThreads' suffix inference has always supported those.
      expect(() => build('alice'), `${name} rejected a sound id`).not.toThrow();
      expect(() => build('acme:alice'), `${name} rejected a colon id`).not.toThrow();
    }
  });

  it('the word must be a whole SEGMENT — a thread called "models" is fine', () => {
    // The hazard is the regex `(^|:)(model|tool)(:|$)`, not the substring. Rejecting 'models' would
    // be a guard that fires on innocent ids, which is how a safety check gets turned off.
    for (const ok of ['models', 'toolbox', 'remodel', 'my-model', 'tooling']) {
      expect(() => assertThreadId(ok), `'${ok}' is not a reserved segment`).not.toThrow();
    }
  });

  it('a run id that would be a reserved key family is refused at the door, so no run can own such a name', async () => {
    // The stamped-`:input` control of the journal days ("a stamped `<id>:input` makes `mem` a run, and it is swept") has no
    // store counterpart: a run is a row, and a run id that starts with a reserved key family ('mem:' …) is refused when
    // the run is started. The ghost case above is the only way such a name appears, and the sweep refuses it by name.
    const j: any = toJournal(new InMemoryStorage().runs);
    await expect(runDurable({ runId: 'mem', journal: j, prompt: 'x', model: replyModel } as any)).rejects.toThrow(/reserved key family/);
    expect(await j.listRuns()).toEqual([]); // the refused id left no run row behind
    const r = await sweepRuns(j, { olderThanMs: 0, now: Date.now() + 10 ** 12 });
    expect(r.purged).toEqual([]);
  });

  it('CONTROL: a real run is still swept — the guard must not stop retention', async () => {
    // A guard that refuses everything is a leak, not a fix: unswept runs grow forever. Every real run is a row on the
    // store, including a run that died before its first step.
    const j: any = toJournal(new InMemoryStorage().runs);
    await runDurable({ runId: 'r-real', journal: j, prompt: 'x', model: replyModel } as any);
    await runDurable({ runId: 'r-early', journal: j, prompt: 'died before step 1',
      model: { ...replyModel, doGenerate: async () => { throw new Error('died before step 1'); } } } as any).catch(() => undefined);

    const r = await sweepRuns(j, { olderThanMs: 0, now: Date.now() + 10 ** 12 });
    expect(r.purged.sort()).toEqual(['r-early', 'r-real']);
    expect(r.skippedGhosts).toBeUndefined();
  });
});
