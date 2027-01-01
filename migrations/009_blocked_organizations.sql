-- Deleting an organization (dbqm45/pdi docs/plan-usuwanie-organizacji.md, step 1): an alias being deleted or deleted is
-- blocked, so `org create` refuses it and no application can make the organization again from a token. `frozen`:
-- `org freeze` took every member and role away; `members` are the ids of the people it removed, needed once by
-- `org delete` to remove the accounts that are in no other organization, then emptied. `deleted`: `org delete` is
-- done; only `org unblock` takes the row away.
CREATE TABLE blocked_organizations (
    alias text PRIMARY KEY,
    state text NOT NULL CHECK (state IN ('frozen', 'deleted')),
    members text[] NOT NULL DEFAULT '{}',
    frozen_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz
);

-- The trail of every freeze, delete and unblock: when, which alias, who ran it and the counts (numbers only, never the
-- organization's data). It stays after the organization is gone.
CREATE TABLE organization_removals (
    id bigserial PRIMARY KEY,
    alias text NOT NULL,
    action text NOT NULL CHECK (action IN ('freeze', 'delete', 'unblock')),
    operator text NOT NULL,
    counts jsonb NOT NULL,
    at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX organization_removals_alias_at ON organization_removals (alias, at);
