// A version before this one saved what a failed turn had written so far, under the key of the run's answer. The same run
// again then took the answer for saved already, and the thread never got it. What such a thread holds stays as it is; what
// the answer has beyond it goes after it, once: a finished step's messages are not written twice, half a text is followed
// by the whole one, and a whole answer that is there already is not written again.
// The part is written here as that version wrote it: the store's own write-ahead, under the failed attempt's produced half.
import { describe, it, expect } from 'vitest';
import { readRunOutcome } from '../src/index.js';
import { scopeOf } from '../src/store-scope.js';
import { storeKeptOf } from '../src/memory.js';
import { producedHalfKey } from '../src/store/messages/types.js';
import { STORES } from './cancel-test-stores.js';
import { OWN_DOORS, caught, endingRig, type Turn } from './ending-rig.js';

const say = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] });
const STEP = ['assistant:looking+tool-call', 'tool:tool-result'];

describe.each(STORES)('a thread that holds a part of a failed turn — %s', (_store, make) => {
  describe.each(OWN_DOORS)('%s', (door) => {
    it.each([
      ['its first step', true, STEP, [...STEP, 'assistant:THE ANSWER']],
      ['half of its text', false, ['assistant:THE A'], ['assistant:THE A', 'assistant:THE ANSWER']],
      ['its whole answer', false, ['assistant:THE ANSWER'], ['assistant:THE ANSWER']],
    ] as const)('%s: the part stays and the answer follows it, once', async (_what, twoSteps, part, whole) => {
      let healthy = false;
      const r = await endingRig(make, door, { script: (results): Turn => (twoSteps && results === 0 ? { say: 'looking', call: true } : healthy ? { say: 'THE ANSWER' } : { fails: new Error('declined') }) });
      expect(await caught(r.text())).toMatchObject({ message: 'declined' });

      const s = await scopeOf(r.journal, 'older-version') as any;
      const { attemptEpoch } = await s.store.endings.readCompletion({ ...s.at, runId: 'x' });
      const recorded = JSON.stringify((await r.journal.readRun('x')).filter((e: { kind: string }) => e.kind === 'model'));
      const toolCallId = /"toolCallId":"([^"]+)"/.exec(recorded)?.[1];
      const messages = twoSteps
        ? [{ role: 'assistant', content: [{ type: 'text', text: 'looking' }, { type: 'tool-call', toolCallId, toolName: 'look', input: { n: 1 } }] }, { role: 'tool', content: [{ type: 'tool-result', toolCallId, toolName: 'look', output: { type: 'text', value: 'seen' } }] }]
        : [say(part[0]!.slice('assistant:'.length))];
      const rows = await (storeKeptOf(r.memory) as any).rows(messages);
      await s.store.messages.writeAhead({ ...s.at, runId: 'x', attemptEpoch, threadId: 't', user: { batchKey: producedHalfKey('x'), messages: rows } });
      expect(await r.thread()).toEqual(['user:question', ...part]);

      healthy = true;
      expect(await r.text()).toBe('THE ANSWER');
      expect(await r.thread()).toEqual(['user:question', ...whole]);
      expect(await readRunOutcome(r.journal, 'x')).toMatchObject({ status: 'completed' });
      expect(await r.text()).toBe('THE ANSWER');
      expect(await r.thread()).toEqual(['user:question', ...whole]);
      expect(r.bodies).toHaveLength(twoSteps ? 1 : 0);
    });
  });
});
