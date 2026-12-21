// The events domain's own refusals (plan A12). Their published names are the events package's (phase B maps them);
// the store layer keeps them here, beside the domain.

/**
 * An `emit` for an owner whose mark is set (design §5 EMIT step 1, I4): a person being erased (`erasing`), or an
 * organization being purged (`purging`) or purged (`purged`). PERMANENT, NOT RETRYABLE: a retry after the erasure
 * ended would store the event again, with the erased person's payload, as a new life of the person (case (f)).
 * Nothing was written. The name is the design's (CHOSEN BY THE WRITER there).
 */
export class EventOwnerDeletedError extends Error {
  override readonly name = 'EventOwnerDeletedError';
  readonly retryable = false;
  constructor(readonly reason: 'erasing' | 'purging' | 'purged', readonly owner: { readonly orgId: string; readonly subjectId: string }) {
    const who = owner.subjectId === '' ? `organization '${owner.orgId}'` : owner.orgId === '' ? `the end user '${owner.subjectId}'` : `the end user '${owner.subjectId}' of organization '${owner.orgId}'`;
    super(`@gnldev/events: ${who} is ${reason === 'erasing' ? 'being erased' : reason === 'purging' ? 'being purged' : 'purged'}, so the event is refused. `
      + 'Nothing was written. Do not retry it: a retry after the erasure ends stores the event again as a new record of that owner.');
  }
}

/**
 * An `emit` with `maxDepth` REFUSED (design §5 EMIT step 3, U3, E2, E3, H5, U-C): the organization's backlog on the
 * topic, counted after the insert in two bounded counts, is over the cap. The message names the consumer that holds
 * `maxDepth`'s floor and its last poll, or says there is none, and how many counted rows are not numbered yet.
 * `detail.depth` is the count (at most `maxDepth + 1`), as today's `EventDepthExceededError.detail`.
 */
export class EventBacklogRefusedError extends Error {
  override readonly name = 'EventBacklogRefusedError';
  constructor(readonly detail: {
    readonly topic: string;
    readonly orgId: string;
    readonly depth: number;
    readonly maxDepth: number;
    readonly unnumbered: number;
    readonly floor?: { readonly consumer: string; readonly cursorSeq: number; readonly lastPolledAt: number };
    readonly noFloor?: 'no-consumer' | 'none-caught-up';
  }) {
    const d = detail;
    const why = d.floor
      ? `the slowest caught-up consumer is '${d.floor.consumer}' (cursor ${d.floor.cursorSeq}, last poll ${new Date(d.floor.lastPolledAt).toISOString()}); remove it with removeConsumer if it is renamed, undeployed or mistyped`
      : d.noFloor === 'no-consumer' ? 'the topic has no consumer, so every retained event counts' : 'no consumer of the topic has caught up yet, so every retained event counts';
    super(`@gnldev/events: topic depth limit exceeded (${d.depth} > ${d.maxDepth}) — event rejected (topic='${d.topic}'${d.orgId === '' ? '' : `, organization='${d.orgId}'`}); `
      + `${why}; ${d.unnumbered} of the counted events are not numbered yet${d.unnumbered > d.maxDepth ? ' (numbering lags: no consumer has polled them yet)' : ''}. Nothing was written.`);
  }
}
