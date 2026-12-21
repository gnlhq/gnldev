// THE ORGANIZATION FROM THE BOUND PORT (plan A2; ruling (c) on A3, 28 Nov 2026: one module for every domain's ops).
// Where a domain's call lands: the port of `via` (the store itself when absent) must be one of this store's; a port
// bound to an organization or to the root decides the organization, and a different `orgId` beside it is refused;
// the raw store takes the call's `orgId`, which it requires. A port that reads through a person reads nothing of an
// organization's own rows (`person`), and its persons narrow a run's reads (`persons`).
import { StoreValueError, StoreViewRefusedError } from './errors.js';
import { portOfGiven } from './link.js';
import type { Store } from './port.js';
import { describeRestriction, hasPerson, readScope, refuseDecision, writeOrg } from './restriction.js';
import { gateId } from './values.js';

/** Where a call lands: its organization, whether the port reads through a person, and that port's persons. */
export interface Landing {
  readonly orgId: string;
  readonly person: boolean;
  readonly persons: readonly string[];
}

/**
 * The landing of a call on `store`. `decides`: the operation decides something (an admission), so a port that may
 * not decide is refused first (`refuseDecision`), before its organization is read.
 */
export function landing(store: Store, i: { readonly via?: unknown; readonly orgId?: string }, where: string, decides = false): Landing {
  const port = portOfGiven(i.via ?? store, where);
  const r = port.restriction;
  if (port.store !== store) throw new StoreViewRefusedError(where, describeRestriction(r), 'it is a view of another store.');
  if (decides) refuseDecision(r, where);
  const w = writeOrg(r);
  const persons = readScope(r).persons;
  if (w.kind === 'bound') {
    if (i.orgId !== undefined && i.orgId !== w.orgId) {
      throw new StoreViewRefusedError(where, describeRestriction(r), `the call names organization '${i.orgId}', and this port is bound to '${w.orgId}'; nothing was read or written.`);
    }
    // Two read bindings that disagree reach nothing; a write still lands in the innermost binding's organization.
    return { orgId: w.orgId, person: hasPerson(r) || readScope(r).org.kind === 'nothing', persons };
  }
  if (i.orgId === undefined) throw new StoreValueError('orgId', `is required by ${where} on the raw store (a view would bind it)`);
  return { orgId: gateId('orgId', i.orgId), person: hasPerson(r), persons };
}
