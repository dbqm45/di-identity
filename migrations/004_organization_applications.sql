-- Admin Console, packages (docs/plan-admin-console-packages.md): the applications an organization has turned off. An
-- organization with no row has every application on, as before this table. The console only stops offering the
-- roles of an application that is off; the application itself keeps working on its own (DS2).
CREATE TABLE admin_applications_off (
    organization text NOT NULL,
    client_id text NOT NULL,
    turned_off_at timestamptz NOT NULL DEFAULT now(),
    turned_off_by text NOT NULL,
    PRIMARY KEY (organization, client_id)
);
