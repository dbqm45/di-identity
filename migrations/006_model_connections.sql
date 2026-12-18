-- AN14 step 2 (decision DS5 in dbqm45/pdi docs/decyzje.md, contract 0.40.0): each organization's connection to its
-- own model gateway or a provider's API. Never a key or any other secret (DS2): the address, how applications
-- authenticate, the detected protocol, the chosen models, the last listing and the last check of each chosen model.
-- `updated_at` is the contract's stamp (UTC, whole seconds) and guards against a change made meanwhile.
CREATE TABLE model_connections (
    organization text PRIMARY KEY,
    base_url text NOT NULL,
    auth text NOT NULL CHECK (auth IN ('suite_token', 'app_key')),
    protocol text CHECK (protocol IN ('openai', 'anthropic')),
    default_model text,
    fast_model text,
    listing jsonb,
    checks jsonb NOT NULL DEFAULT '[]',
    updated_at text NOT NULL,
    updated_by jsonb NOT NULL
);
