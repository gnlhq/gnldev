// The lineage domain's operations (plan A5c, §2.2 `store/<domain>/ops.ts`): THE ORGANIZATION FROM THE BOUND PORT, the
// id gate, the refusal of a person's port (both operations are births), and the dispatch to the one path (paths.ts)
// over the engine family's statements.
import { StoreValueError } from '../errors.js';
import type { Store } from '../port.js';
import { landing } from '../landing.js';
import { gateId } from '../values.js';
import { forkPath, rolloverPath, type LineageEngine } from './paths.js';
import type { LineageOps } from './types.js';

export interface LineageImpl {
  engine(orgId: string): LineageEngine;
}

export function lineageOps(store: () => Store, impl: LineageImpl): LineageOps {
  const at = (i: { via?: unknown; orgId?: string }, where: string) => landing(store(), i, where, true);
  const optId = (field: string, v: string | undefined) => (v === undefined ? undefined : gateId(field, v));
  return {
    async forkRun(i) {
      const { orgId } = at(i, 'forkRun');
      if (!Number.isSafeInteger(i.step) || i.step < 0) throw new StoreValueError('step', `must be a whole number from 0, got ${i.step}`);
      if (typeof i.argsHashOf !== 'function') throw new StoreValueError('argsHashOf', 'must be the engine\'s digest of a tool call\'s input');
      const newRunId = optId('newRunId', i.newRunId);
      return forkPath(impl.engine(orgId), orgId, { ...i, sourceRunId: gateId('sourceRunId', i.sourceRunId), ...(newRunId !== undefined ? { newRunId } : {}) });
    },
    async rolloverRun(i) {
      const { orgId } = at(i, 'rolloverRun');
      if (typeof i.seed !== 'function') throw new StoreValueError('seed', 'must be the engine\'s seed of the next period');
      const newRunId = optId('newRunId', i.newRunId);
      const s = store();
      return rolloverPath(impl.engine(orgId), orgId, { ...i, sourceRunId: gateId('sourceRunId', i.sourceRunId), ...(newRunId !== undefined ? { newRunId } : {}) },
        (runId) => s.steps.readRun({ orgId, runId }));
    },
  };
}
