import { orgScopeOf, toJournal } from '@gnldev/durable';
import { isStorage, orgStorageScopeOf } from '@gnldev/durable/contract';
import type { Journal } from '@gnldev/durable/contract';

/**
 * The scheduler's triggers and the waker's scan live in ONE root log, polled at the root. Handed an
 * organization-scoped journal (`withOrg`), `scheduleWorkflow` filed the trigger under `org:<id>:sched:`,
 * where a root poller never looks — it never fired, and said nothing. A subject view is refused for the
 * same reason, and because a poller must never decide from an end user's filtered view.
 * The queue and the events bus refuse an organization-scoped work store the same way.
 */
export function rootJournal<J extends object = Journal>(arg: unknown, fn: string): J {
  const org = orgScopeOf(arg as object) ?? orgStorageScopeOf(arg);
  if (org !== undefined) {
    throw new Error(
      `@gnldev/scheduler: ${fn} was handed organization '${org}''s journal — triggers live in the ROOT journal, which the poller reads. ` +
        "Pass the root journal and set the trigger's `orgId` (or `caller: user(id, orgId)`) instead.",
    );
  }
  if ((arg as { __gnlSubjectView?: unknown } | null)?.__gnlSubjectView === true) {
    throw new Error(`@gnldev/scheduler: ${fn} was handed an end user's view of the journal — the scheduler reads and writes the raw root journal.`);
  }
  if (arg === null || typeof arg !== 'object') {
    throw new TypeError(`@gnldev/scheduler: ${fn} needs the storage or its journal, got ${arg === null ? 'null' : typeof arg}.`);
  }
  // The storage gives its journal; a journal is taken as it is: the store behind it (its port) is what the scheduler reads.
  return (isStorage(arg) ? toJournal(arg) : arg) as unknown as J;
}
