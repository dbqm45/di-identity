import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPool } from '../src/db/pool.ts';
import { runMigrations } from '../src/db/migrate.ts';
import { postgresEventStore } from '../src/events/store.ts';
import { postgresAdminStore } from '../src/admin/store.ts';
import { postgresRemovalStore } from '../src/admin/removals.ts';
import { createHash, randomUUID } from 'node:crypto';
import { SUITE_OWNER, inviteFirstAdmin } from '../src/admin/owner-invitation.ts';
import { event } from './helpers.ts';
import { modelStoreScenario } from './model-store-scenario.ts';
import { permissionsStoreScenario } from './permissions-store-scenario.ts';
import { organizationStoreScenario } from './organization-store-scenario.ts';

// Runs against a real Postgres when TEST_DATABASE_URL is set (CI sets it); skipped otherwise.
const url = process.env.TEST_DATABASE_URL;

test('migrations apply once and the event store deduplicates by id', { skip: !url && 'TEST_DATABASE_URL is not set' }, async () => {
  const pool = createPool({ databaseUrl: url!, databaseSsl: false });
  try {
    await pool.query('DROP TABLE IF EXISTS received_events, admin_sessions, admin_events, admin_invitations, admin_applications_off, model_connections, admin_pending_domains, agent_permissions, blocked_organizations, organization_removals, schema_migrations');
    const [first, second] = await Promise.all([runMigrations(pool), runMigrations(pool)]);
    assert.deepEqual([...first!, ...second!], ['001_received_events.sql', '002_admin_console.sql', '003_admin_invitations.sql', '004_organization_applications.sql', '005_admin_session_members.sql', '006_model_connections.sql', '007_pending_domains.sql', '008_agent_permissions.sql', '009_blocked_organizations.sql']);
    const store = postgresEventStore(pool);
    assert.equal(await store.save(event({ id: 'db-1' }) as never), true);
    assert.equal(await store.save(event({ id: 'db-1' }) as never), false);
    const { rows } = await pool.query('SELECT type, payload FROM received_events');
    assert.deepEqual(rows, [{ type: 'gate.decided', payload: { change: 'CHG-1' } }]);
    // The admin console's store (docs/plan-admin-console.md): sessions by hash, expired ones gone, the log per organization.
    const admin = postgresAdminStore(pool);
    const session = { sub: 's-1', name: 'Adm', organizations: ['acme'], memberOf: ['acme', 'globex'], csrf: 'c', expiresAt: new Date(Date.now() + 60_000) };
    await admin.saveSession('h-1', session);
    await admin.saveSession('h-old', { ...session, expiresAt: new Date(Date.now() - 1000) });
    assert.deepEqual(await admin.session('h-1'), session);
    assert.equal(await admin.session('h-old'), null);
    await admin.endSession('h-1');
    assert.equal(await admin.session('h-1'), null);
    await admin.record({ organization: 'acme', actorSub: 's-1', actorName: 'Adm', kind: 'role_granted', subject: 'Ola: di-release:viewer' });
    await admin.record({ organization: 'globex', actorSub: 's-2', actorName: 'Gx', kind: 'person_added', subject: 'X' });
    assert.deepEqual((await admin.latest('acme', 10)).map((e) => [e.kind, e.subject]), [['role_granted', 'Ola: di-release:viewer']]);
    // Invitations by link (docs/plan-admin-console-ac1b.md): by the token's hash, used once, not after revoking or expiry.
    const at = new Date();
    const base = { organization: 'acme', roles: ['di-release:viewer'], createdBySub: 's-1', createdByName: 'Adm', expiresAt: new Date(Date.now() + 60_000) };
    await admin.createInvitation('t-1', { ...base, id: '00000000-0000-4000-8000-000000000001' });
    await admin.createInvitation('t-2', { ...base, id: '00000000-0000-4000-8000-000000000002' });
    await admin.createInvitation('t-3', { ...base, id: '00000000-0000-4000-8000-000000000003', expiresAt: new Date(Date.now() - 1000) });
    const one = await admin.invitationByHash('t-1');
    assert.deepEqual([one?.roles, one?.usedAt], [['di-release:viewer'], null]);
    assert.equal(await admin.useInvitation(one!.id, 'p-1', at), true);
    assert.equal(await admin.useInvitation(one!.id, 'p-2', at), false, 'only once');
    assert.equal((await admin.invitationByHash('t-1'))?.usedBySub, 'p-1');
    assert.equal(await admin.revokeInvitation('globex', '00000000-0000-4000-8000-000000000002', at), false, 'not another organization');
    assert.equal(await admin.revokeInvitation('acme', '00000000-0000-4000-8000-000000000002', at), true);
    assert.equal(await admin.useInvitation('00000000-0000-4000-8000-000000000002', 'p-2', at), false, 'not after revoking');
    assert.equal(await admin.useInvitation('00000000-0000-4000-8000-000000000003', 'p-2', at), false, 'not after expiry');
    assert.equal((await admin.invitations('acme')).length, 3);
    assert.deepEqual(await admin.invitations('globex'), []);
    // Applications turned off per organization (docs/plan-admin-console-packages.md).
    assert.deepEqual(await admin.appsOff('acme'), []);
    await admin.setAppOff('acme', 'di-channels', true, 's-1');
    await admin.setAppOff('acme', 'di-channels', true, 's-1');
    await admin.setAppOff('globex', 'sprintdeck', true, 's-2');
    assert.deepEqual(await admin.appsOff('acme'), ['di-channels']);
    await admin.setAppOff('acme', 'di-channels', false, 's-1');
    assert.deepEqual(await admin.appsOff('acme'), []);
    assert.deepEqual(await admin.appsOff('globex'), ['sprintdeck']);
    // The organization's model connection (AN14 step 2).
    await modelStoreScenario(admin);
    // The organization's agent permissions matrix (AN16 step 2).
    await permissionsStoreScenario(admin);
    // Two organizations side by side (docs/plan-administrator-firmy.md, step 1).
    await organizationStoreScenario(admin);
  } finally {
    await pool.end();
  }
});

test('the suite owner\'s link for the first administrator is stored like any invitation (step 7)', { skip: !url && 'TEST_DATABASE_URL is not set' }, async () => {
  const pool = createPool({ databaseUrl: url!, databaseSsl: false });
  try {
    await runMigrations(pool);
    const admin = postgresAdminStore(pool);
    const made = await inviteFirstAdmin({ store: admin, organization: 'owner-db', publicUrl: 'https://identity.example.com', organizationExists: async () => {} });
    const token = made.link.split('/').at(-1)!;
    const stored = await admin.invitationByHash(createHash('sha256').update(token).digest('hex'));
    assert.deepEqual([stored?.organization, stored?.roles, stored?.createdBySub, stored?.usedAt], ['owner-db', ['di-admin:admin'], SUITE_OWNER.sub, null]);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM admin_invitations WHERE token_hash = $1', [token]);
    assert.equal(rows[0].n, 0, 'never the token itself');
    assert.deepEqual((await admin.latest('owner-db', 5)).map((e) => [e.actorName, e.kind]), [[SUITE_OWNER.name, 'invitation_created']]);
  } finally {
    await pool.end();
  }
});

test('domains waiting for their TXT record: per organization, an added one keeps its token (step 6)', { skip: !url && 'TEST_DATABASE_URL is not set' }, async () => {
  const pool = createPool({ databaseUrl: url!, databaseSsl: false });
  try {
    await runMigrations(pool);
    await pool.query("DELETE FROM admin_pending_domains WHERE organization IN ('pd-a', 'pd-b')");
    const admin = postgresAdminStore(pool);
    const by = { createdBySub: 's-1', createdByName: 'Adm' };
    const first = await admin.addPendingDomain({ organization: 'pd-a', domain: 'shared.example', token: 'tok-a', ...by });
    assert.equal((await admin.addPendingDomain({ organization: 'pd-a', domain: 'shared.example', token: 'tok-new', ...by })).token, 'tok-a');
    await admin.addPendingDomain({ organization: 'pd-b', domain: 'shared.example', token: 'tok-b', ...by });
    assert.deepEqual((await admin.pendingDomains('pd-a')).map((d) => [d.domain, d.token]), [['shared.example', 'tok-a']]);
    assert.ok(first.createdAt instanceof Date);
    assert.equal(await admin.removePendingDomain('pd-a', 'shared.example'), true);
    assert.equal(await admin.removePendingDomain('pd-a', 'shared.example'), false);
    assert.deepEqual((await admin.pendingDomains('pd-b')).map((d) => d.token), ['tok-b'], 'the other organization keeps its own');
  } finally {
    await pool.end();
  }
});

test('deleting an organization: the blocked alias, the trail and this service\'s rows of it, never another\'s', { skip: !url && 'TEST_DATABASE_URL is not set' }, async () => {
  const pool = createPool({ databaseUrl: url!, databaseSsl: false });
  try {
    await runMigrations(pool);
    for (const table of ['admin_events', 'admin_invitations', 'admin_applications_off', 'model_connections', 'admin_pending_domains', 'agent_permissions']) {
      await pool.query(`DELETE FROM ${table} WHERE organization IN ('rm-a', 'rm-b')`);
    }
    await pool.query("DELETE FROM blocked_organizations WHERE alias IN ('rm-a', 'rm-b')");
    await pool.query("DELETE FROM organization_removals WHERE alias IN ('rm-a', 'rm-b')");
    await pool.query("DELETE FROM admin_sessions WHERE sub LIKE 'rm-%'");
    const admin = postgresAdminStore(pool);
    const store = postgresRemovalStore(pool);
    const later = new Date(Date.now() + 86_400_000);
    for (const org of ['rm-a', 'rm-b']) {
      await admin.record({ organization: org, actorSub: 's', actorName: 'A', kind: 'person_added', subject: 'X' });
      await admin.createInvitation(`h-${org}`, { id: randomUUID(), organization: org, roles: ['di-release:viewer'], createdBySub: 's', createdByName: 'A', expiresAt: later });
      await admin.setAppOff(org, 'di-release', true, 'A');
      await admin.addPendingDomain({ organization: org, domain: `${org}.example`, token: 't', createdBySub: 's', createdByName: 'A' });
    }
    const session = { name: 'P', csrf: 'c', expiresAt: later };
    await admin.saveSession('rm-h1', { ...session, sub: 'rm-only', organizations: ['rm-a'], memberOf: ['rm-a'] });
    await admin.saveSession('rm-h2', { ...session, sub: 'rm-both', organizations: ['rm-b'], memberOf: ['rm-a', 'rm-b'] });

    assert.equal(await store.blocked('rm-a'), null);
    await store.freeze('rm-a', ['p1', 'p2']);
    await store.freeze('rm-a', ['p2', 'p3']);
    assert.deepEqual({ ...(await store.blocked('rm-a')), members: (await store.blocked('rm-a'))!.members.sort() }, { state: 'frozen', members: ['p1', 'p2', 'p3'] });
    // At freeze: open invitations revoked, the organization out of every console session.
    assert.equal(await store.closeAccess('rm-a'), 1);
    assert.equal((await admin.invitations('rm-a'))[0]!.revokedAt instanceof Date, true);
    assert.equal((await admin.invitations('rm-b'))[0]!.revokedAt, null);
    assert.deepEqual([(await admin.session('rm-h1'))?.memberOf, (await admin.session('rm-h2'))?.memberOf], [[], ['rm-b']]);

    const expected = { admin_events: 1, admin_invitations: 1, admin_applications_off: 1, model_connections: 0, admin_pending_domains: 1, agent_permissions: 0, admin_sessions: 1 };
    assert.deepEqual(await store.countRows('rm-a', ['rm-only']), expected);
    assert.deepEqual(await store.deleteRows('rm-a', ['rm-only']), expected);
    assert.deepEqual(await store.countRows('rm-a', []), { ...expected, admin_events: 0, admin_invitations: 0, admin_applications_off: 0, admin_pending_domains: 0, admin_sessions: 0 });
    assert.equal(await admin.session('rm-h1'), null, "a deleted person's session goes");
    assert.deepEqual((await admin.session('rm-h2'))?.organizations, ['rm-b'], "anyone else's stays");
    assert.equal((await admin.latest('rm-b', 5)).length, 1, 'the other organization keeps its rows');
    assert.deepEqual(await admin.appsOff('rm-b'), ['di-release']);
    assert.equal((await admin.pendingDomains('rm-b')).length, 1);

    assert.equal(await store.unblock('rm-a'), false, 'frozen, not deleted');
    await store.markDeleted('rm-a');
    assert.deepEqual(await store.blocked('rm-a'), { state: 'deleted', members: [] });
    await assert.rejects(store.freeze('rm-a', []), /already deleted/);
    await store.record({ alias: 'rm-a', action: 'delete', operator: 'ops', counts: { people: 1 } });
    assert.equal(await store.unblock('rm-a'), true);
    assert.equal(await store.blocked('rm-a'), null);
    await store.record({ alias: 'rm-a', action: 'unblock', operator: 'ops', counts: { unblocked: 1 } });
    assert.deepEqual((await store.trail('rm-a')).map((e) => [e.action, e.operator, e.counts]), [['delete', 'ops', { people: 1 }], ['unblock', 'ops', { unblocked: 1 }]]);
  } finally {
    await pool.end();
  }
});
