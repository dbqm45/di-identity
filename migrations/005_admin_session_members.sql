-- The suite's start page (docs/plan-admin-console-wyglad.md, decision 6): a session for every member of an
-- organization. `organizations` stays the organizations the person administers (every page and change of the console
-- checks it); `member_of` are all the person's organizations, for the start page.
ALTER TABLE admin_sessions ADD COLUMN member_of text[] NOT NULL DEFAULT '{}';
