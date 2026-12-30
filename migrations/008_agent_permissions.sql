-- AN16 step 2 (dbqm45/pdi docs/plan-an16-uprawnienia-agentow.md, contract 0.45.0): each organization's agent
-- permissions matrix, agent → system → level (none, read, propose, execute). One row per organization; no row means
-- the organization has no matrix and works as before AN16. `updated_at` is the contract's stamp (UTC, whole seconds)
-- and guards against a change made meanwhile.
CREATE TABLE agent_permissions (
    organization text PRIMARY KEY,
    agents jsonb NOT NULL,
    updated_at text NOT NULL,
    updated_by jsonb NOT NULL
);
