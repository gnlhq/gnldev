# organization_not_found

**HTTP 404 · operator console**

## What happened

`DELETE /organizations/:id` named an organization the store holds no record of (`OrganizationNotFoundError` from
`purgeOrganization`). Nothing was deleted and nothing was written.

## Why

There is nothing to purge. Answering `ok` would report a deletion that did not happen, and a mistyped id would read as
done; a server error would say the console failed when the request was the problem.

## What to do

Check the id against `GET /organizations`. An organization that was already deleted is no longer listed.
