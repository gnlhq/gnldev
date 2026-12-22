// The adoption domain's operation (design §7e; plan B14b, first slice): "adopt the root into an organization" on the
// RAW STORE, over the path (paths.ts) and one engine family's statements (sql.ts, mongo.ts). The checks of today's
// `adoptIntoOrg` that read the engine (registration) stay with its caller (a root run in flight is refused by the path); this operation gates the id,
// refuses a view, and runs the path.
import { StoreValueError, StoreViewRefusedError } from '../errors.js';
import type { Store } from '../port.js';
import { landing } from '../landing.js';
import { portOfGiven } from '../link.js';
import { describeRestriction, shapeOf } from '../restriction.js';
import { gateId } from '../values.js';
import { adoptRootPath, type AdoptionEngine } from './paths.js';
import type { AdoptionOps } from './types.js';

export function adoptionOps(store: () => Store, engine: AdoptionEngine): AdoptionOps {
  return {
    async adoptRoot(i) {
      const where = 'adoption.adoptRoot';
      // The root's rows are read and an organization's written: only the raw store (no binding) may ask.
      const port = portOfGiven(i.via ?? store(), where);
      if (shapeOf(port.restriction) !== 'none') {
        throw new StoreViewRefusedError(where, describeRestriction(port.restriction), "it moves the root scope's rows into an organization, which only the raw store reaches; nothing was read or written.");
      }
      const { orgId } = landing(store(), i, where, true);
      gateId('orgId', orgId);
      if (orgId === '') throw new StoreValueError('orgId', "is the root scope itself (an adoption moves the root's rows into an organization)");
      if (i.dryRun !== undefined && typeof i.dryRun !== 'boolean') throw new StoreValueError('dryRun', 'must be a boolean');
      if (i.allowUnregistered !== undefined && typeof i.allowUnregistered !== 'boolean') throw new StoreValueError('allowUnregistered', 'must be a boolean');
      if (i.allowInFlight !== undefined && typeof i.allowInFlight !== 'boolean') throw new StoreValueError('allowInFlight', 'must be a boolean');
      return adoptRootPath(engine, store().keys, orgId, i.dryRun === true, i.allowUnregistered === true, i.allowInFlight === true);
    },
  };
}
