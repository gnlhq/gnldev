# batch_plan_mismatch

**HTTP 409 · no `resumable`**

## What happened

A `batchId` carries one plan. The items in this request do not match the plan that was approved for
that id.

## Why

This is the batch form of [`run_input_mismatch`](./run_input_mismatch.md), and it exists for the same
reason: an approval is an approval *of something*. If the item list can change after the plan was
approved, then approving a batch approves whatever arrives next under that id — which is not what the
approver agreed to, and no record anywhere would show the difference.

`detail.expectedToken` is the `planToken` the caller passed; `detail.actualToken` is the token the current items and
policy give. Tokens only — the items themselves are not echoed.

## What to do

**Send the batch that was approved.** If your client rebuilds the item list before re-posting, rebuild
it deterministically: same items, same order, same shape.

**If the work genuinely changed**, it needs a new `batchId` and a new approval. Reusing the id would
carry the old decision onto new work.

**If you never ran a preflight**, the `planToken` you passed is not the one for this list: take it from the
batch's plan (`createBatch`) for the current items and policy. The token is recorded with the batch when it is first
planned, and the first plan wins: a second plan under the same `batchId` with another token is refused the same way.
