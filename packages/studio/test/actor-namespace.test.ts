// Staff and end users share one id string space (a basic-auth login, a token's `sub`). The engine's
// actor lock compares names, so Studio hands it a kind-qualified one: staff `ayse` is `operator:ayse`,
// and cannot answer a refusal meant for the end user `ayse`. Measured before: actor=ayse, 200.
import { describe, it, expect, vi } from 'vitest';
import { InMemoryJournal, RunActorMismatchError, user } from '@gnldev/durable';
import { roleAuth } from '@gnldev/auth';
import { seedModelStep } from '../../durable/test/store-seed.js';
import { createStudioApi } from '../src/server.js';

// ONE copy of durable: the journal made here (and the helper that seeds it) and the code under test share one store link.
vi.mock('@gnldev/durable', async () => await import('../../durable/src/index.js'));

/** A run the end user `actor` owns, suspended on a person's answer (its tool call `c1`), written through the store. */
async function seed(journal: InMemoryJournal, runId: string, actor: string) {
  await seedModelStep(journal, runId, { content: [{ type: 'text', text: 'x' }], finishReason: 'stop' }, { end: 'suspended', caller: user(actor) });
}

describe('actor lock: staff login vs end-user id', () => {
  it('staff "ayse" is not the end user "ayse": Studio hands the engine a kind-qualified actor', async () => {
    const journal = new InMemoryJournal();
    await seed(journal, 'r-user', 'ayse'); // a run the END USER ayse owns (stamp = her subject id)
    let seen: string | undefined;
    const api = createStudioApi({
      reader: journal,
      auth: roleAuth({ admin: { user: 'ayse', pass: 'pw' } }),
      // The engine's lock, as run.ts applies it: two names, and they must match.
      resume: async (_r, _a, ctx) => {
        seen = ctx.actor;
        const frozen = 'ayse';
        if (ctx.actor && frozen !== ctx.actor) throw new RunActorMismatchError(`run belongs to actor '${frozen}'`, { runId: 'r-user', ownerActor: frozen, requestedActor: ctx.actor });
        return { text: 'ok' };
      },
    } as never) as unknown as (r: Request) => Promise<Response>;
    const res = await api(new Request('http://s/runs/r-user/resume', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Basic ' + Buffer.from('ayse:pw').toString('base64') },
      body: JSON.stringify({ approvals: { 'c1': true } }),
    }));
    expect(seen).toBe('operator:ayse');
    expect(res.status).toBe(409);
  });
});
