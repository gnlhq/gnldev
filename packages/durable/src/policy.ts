// Data-driven guard: policy rules live in the store (editable from Studio),
// policyGuard reads them LIVE on every call and turns them into a Guard decision → a rule change
// doesn't require a deploy. Since the document is small, simplicity without caching was preferred.
import type { Journal } from './journal.js';
import type { Guard, GuardDecision } from './guard.js';
import { refuseUnknownNames } from '@gnldev/options';
import { POLICY_GUARD_NAMES } from './option-names.js';
import { scopeOf } from './store-scope.js';

export interface PolicyRule {
  /** Tool name (exact match) or '*' (all). Exact match is evaluated BEFORE the wildcard. */
  tool: string;
  /** `confirm` asks consent (the requester answers), `approve` asks permission (only an authorised person says yes); `require-approval` is the older name of `approve`. */
  action: 'allow' | 'deny' | 'confirm' | 'approve' | 'require-approval';
  reason?: string;
}

/** The policy document in the journal: every write increments the version number (full history via audit). */
export interface PolicyDoc {
  version: number;
  rules: PolicyRule[];
  updatedAt?: number;
}

/** The record key of the policy document: one row of `ext_records` `registry:policy` on the journal's own store. */
export const POLICY_KEY = '__policy__';

/**
 * Reads the policy document of the journal's scope (the root's, or the organization's of a `withOrg` journal);
 * undefined if there is none. A journal with no port is refused (StorePortMissingError).
 * @internal — plumbing between `policyGuard`, Studio's policy editor and the store, not a host API.
 */
export async function readPolicy(journal: unknown, key: string = POLICY_KEY): Promise<PolicyDoc | undefined> {
  const s = await scopeOf(journal, 'readPolicy');
  return (await s.store.owners.getRecord<PolicyDoc>({ ...s.at, namespace: 'registry:policy', key }))?.value;
}

/** Replaces the policy document of the journal's scope. @internal — see `readPolicy`. */
export async function writePolicy(journal: unknown, doc: PolicyDoc, key: string = POLICY_KEY): Promise<void> {
  const s = await scopeOf(journal, 'writePolicy');
  await s.store.owners.putRecord({ ...s.at, namespace: 'registry:policy', key, value: doc });
}

/** Rule evaluation (pure): exact tool match first, then the '*' wildcard; falls back if no match. */
export function evaluatePolicy(
  doc: PolicyDoc | undefined,
  toolName: string,
  fallback: GuardDecision['action'] = 'allow',
): GuardDecision {
  const rules = doc?.rules ?? [];
  const rule = rules.find((r) => r.tool === toolName) ?? rules.find((r) => r.tool === '*');
  const action = rule?.action ?? fallback;
  if (action === 'allow') return { action: 'allow' };
  return { action, reason: rule?.reason } as GuardDecision;
}

/**
 * A Guard that applies the policy document from the journal. If there's no rule, `fallback` (default
 * 'allow') applies — i.e. behavior is unchanged while policyGuard is wired in but the document is
 * empty; rules take effect immediately (on the next tool call) as they're added from Studio.
 */
export function policyGuard(journal: Journal, opts: { key?: string; fallback?: GuardDecision['action'] } = {}): Guard {
  refuseUnknownNames('policyGuard', opts, POLICY_GUARD_NAMES);
  const key = opts.key ?? POLICY_KEY;
  return async ({ toolName }) => {
    const doc = await readPolicy(journal, key);
    return evaluatePolicy(doc, toolName, opts.fallback);
  };
}
