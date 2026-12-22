# run_ending_not_recorded

**HTTP 500**

## What happened

A run's stream reached its end, but the store refused the write that records the ending (or did not settle it in
time). The run ends `failed` with this code in its error. Nothing claims the run `completed`: its callers are told it
failed.

## Why

An ending is recorded before it is published. Publishing `completed` while the store holds no ending would leave two
truths: a caller who saw the run finish, and a store that still lists it as running, so a takeover would run it again.
The status is 500 because the caller did nothing wrong; the store did not accept the write.

## What to do

Check the store (its connection, disk, or the error carried in `cause`/`detail`). Once it answers, start the work
again under the same id, or read the run's record to see what it holds; the store's record is the truth.
