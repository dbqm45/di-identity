-- Step 6 of docs/plan-administrator-firmy.md (D4): a domain an organization's admin added in the console, waiting for
-- its TXT record `_di-suite.<domain>` = `di-suite-domain=<token>`. Only a confirmed domain goes to Keycloak; then its
-- row here goes. The token is published in DNS, so it is no secret. Several organizations may wait for the same
-- domain: only the one that controls its DNS can confirm it.
CREATE TABLE admin_pending_domains (
    organization text NOT NULL,
    domain text NOT NULL,
    token text NOT NULL,
    created_by_sub text NOT NULL,
    created_by_name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (organization, domain)
);
