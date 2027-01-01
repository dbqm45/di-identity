import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { keycloakAdmin, type Admin } from '../src/keycloak/admin.ts';
import { createAgent, createOrganization } from '../src/keycloak/agents.ts';
import { configure, loadSuite } from '../src/keycloak/configure.ts';
import { ensureModelScope, modelScopeName } from '../src/keycloak/model-scopes.ts';
import { grantOrgRole } from '../src/keycloak/org-roles.ts';
import { addMember } from '../src/keycloak/people.ts';
import {
  assertAgentOrganizationOn, assertNotBlocked, assertOrganizationOn, deleteOrganization, findOrganization, freezeOrganization, parseAppCounts,
  unblockOrganization,
} from '../src/keycloak/organization-removal.ts';
import { memoryRemovalStore } from '../src/admin/removals.ts';

// Deleting an organization (dbqm45/pdi docs/plan-usuwanie-organizacji.md, step 1).

const noKeycloak: Admin = {
  url: 'http://none',
  call: () => Promise.reject(new Error('no Keycloak call expected')),
  create: () => Promise.reject(new Error('no Keycloak call expected')),
  form: () => Promise.reject(new Error('no Keycloak call expected')),
};

test('every command refuses the default organization, a missing default and a confirmation of another alias', async () => {
  const deps = { admin: noKeycloak, suite: loadSuite(), store: memoryRemovalStore(), defaultOrganization: 'home' };
  const confirm = (alias: string) => ({ confirm: alias, operator: 'ops' });
  for (const run of [freezeOrganization, deleteOrganization, unblockOrganization]) {
    await assert.rejects(run(deps, 'home', { dryRun: true }), /default organization/);
    await assert.rejects(run(deps, 'home', confirm('home')), /default organization/);
    await assert.rejects(run(deps, 'acme', confirm('acm')), /--confirm must repeat the alias: --confirm acme/);
    await assert.rejects(run(deps, 'Acme', { dryRun: true }), /lowercase/);
    await assert.rejects(run({ ...deps, defaultOrganization: '' }, 'acme', { dryRun: true }), /SUITE_ORGANIZATION is not set/);
  }
  await assert.rejects(freezeOrganization(deps, 'acme', { confirm: 'acme', operator: ' ' }), /operator/);
});

test('delete needs a freeze first, unblock a finished delete; a finished delete runs again as nothing to do', async () => {
  const store = memoryRemovalStore();
  const deps = { admin: noKeycloak, suite: loadSuite(), store, defaultOrganization: 'home' };
  await assert.rejects(deleteOrganization(deps, 'acme', { dryRun: true }), /not frozen: run org freeze acme first/);
  await assert.rejects(unblockOrganization(deps, 'acme', { dryRun: true }), /not blocked/);
  await store.freeze('acme', ['p1']);
  await assert.rejects(unblockOrganization(deps, 'acme', { confirm: 'acme', operator: 'ops' }), /frozen, not deleted to the end/);
  await assert.rejects(assertNotBlocked(store, 'acme'), /being deleted/);
  await store.markDeleted('acme');
  assert.deepEqual(await store.blocked('acme'), { state: 'deleted', members: [] });
  await assert.rejects(assertNotBlocked(store, 'acme'), /org unblock acme --confirm acme/);
  assert.equal((await deleteOrganization(deps, 'acme', { confirm: 'acme', operator: 'ops' })).nothingToDo, true);
  await assert.rejects(freezeOrganization(deps, 'acme', { confirm: 'acme', operator: 'ops' }), /already deleted/);
  await assert.doesNotReject(assertNotBlocked(store, 'globex'));
});

test('the applications counts for the trail are numbers only', () => {
  assert.deepEqual(parseAppCounts('{"di-release":{"workspaces":1,"users":3},"pdi":{}}'), { 'di-release': { workspaces: 1, users: 3 }, pdi: {} });
  for (const bad of ['[]', '{"x":1}', '{"x":{"y":-1}}', '{"x":{"y":1.5}}', '{"x":{"y":"name"}}', '{"a b":{}}', 'nope']) assert.throws(() => parseAppCounts(bad), /--counts/, bad);
});

// Against a real Keycloak 26 when KEYCLOAK_URL is set (CI starts one), in a realm of its own deleted afterwards.
const url = process.env.KEYCLOAK_URL;
const run = `r${Date.now().toString(36)}`;
const suite = { ...loadSuite(), realm: `suite-removal-${run}` };
const admin = keycloakAdmin({ url: url ?? 'http://localhost', username: process.env.KEYCLOAK_ADMIN_USERNAME ?? 'admin', password: process.env.KEYCLOAK_ADMIN_PASSWORD ?? 'admin' });
const R = `/${suite.realm}`;

test('freeze, delete and unblock an organization on a real Keycloak; the other organization keeps its people', { skip: !url && 'KEYCLOAK_URL is not set' }, async (t) => {
  t.after(() => admin.call('DELETE', R));
  await configure(admin, suite, {});
  const acme = `acme-${run}`;
  const globex = `globex-${run}`;
  await createOrganization(admin, { realm: suite.realm, alias: acme, name: 'Acme', domain: `${acme}.test` });
  await createOrganization(admin, { realm: suite.realm, alias: globex, name: 'Globex' });
  await ensureModelScope(admin, suite, acme);
  const person = (name: string) => admin.create(`${R}/users`, { username: `${name}-${run}`, email: `${name}@${run}.test`, emailVerified: true, firstName: name, lastName: 'T', enabled: true });
  const only = await person('ola');
  const both = await person('ben');
  const other = await person('gx');
  for (const [org, who] of [[acme, only], [acme, both], [globex, both], [globex, other]] as const) await addMember(admin, { realm: suite.realm, organization: org, who });
  await grantOrgRole(admin, { realm: suite.realm, organization: acme, who: only, role: 'di-admin:admin' });
  await grantOrgRole(admin, { realm: suite.realm, organization: acme, who: both, role: 'di-release:editor' });
  await grantOrgRole(admin, { realm: suite.realm, organization: globex, who: both, role: 'di-release:viewer' });
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = (kid: string) => ({ ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid });
  const agent = await createAgent(admin, {
    realm: suite.realm, organization: acme, persona: 'tomasz', owner: only, purpose: 'removal test', publicJwk: jwk('a'), roles: ['di-decision:viewer'], tokenSeconds: 600,
  });
  const theirs = await createAgent(admin, {
    realm: suite.realm, organization: globex, persona: 'tomasz', owner: other, purpose: 'removal test', publicJwk: jwk('g'), roles: [], tokenSeconds: 600,
  });

  const store = memoryRemovalStore();
  const deps = { admin, suite, store, defaultOrganization: `home-${run}` };
  const confirm = { confirm: acme, operator: 'ops' };
  const clientOf = async (clientId: string) => (await admin.call<{ id: string; enabled: boolean }[]>('GET', `${R}/clients?clientId=${clientId}`))[0];
  const orgsOf = async (id: string) => (await admin.call<{ alias: string }[]>('GET', `${R}/organizations/members/${id}/organizations`)).map((o) => o.alias).sort();

  await t.test('a dry run only counts', async () => {
    const dry = await freezeOrganization(deps, acme, { dryRun: true });
    assert.deepEqual(dry.counts, { people: 2, agents: 1, agentsOn: 1, roleMemberships: 3, invitations: 0 });
    assert.equal(await store.blocked(acme), null);
    assert.equal((await findOrganization(admin, suite.realm, acme))?.enabled, true);
    await assert.rejects(deleteOrganization(deps, acme, { dryRun: true }), /not frozen/);
  });

  await t.test('freeze blocks the alias, turns the organization and its agents off and takes every member and role away', async () => {
    const done = await freezeOrganization(deps, acme, confirm);
    assert.equal(done.dryRun, false);
    assert.equal((await store.blocked(acme))?.state, 'frozen');
    assert.deepEqual((await store.blocked(acme))?.members.sort(), [only, both].sort());
    assert.equal((await findOrganization(admin, suite.realm, acme))?.enabled, false);
    const org = (await findOrganization(admin, suite.realm, acme))!;
    assert.deepEqual(await admin.call('GET', `${R}/organizations/${org.id}/members`), []);
    assert.equal((await clientOf(agent.clientId))?.enabled, false);
    assert.equal((await clientOf(theirs.clientId))?.enabled, true, "another organization's agent stays on");
    assert.deepEqual(await orgsOf(both), [globex]);
    // Nobody is added back, no role or agent is given in it, and its agents stay off.
    await assert.rejects(assertNotBlocked(store, acme), /being deleted/);
    await assert.rejects(assertOrganizationOn(admin, suite.realm, acme), /turned off/);
    await assert.rejects(assertAgentOrganizationOn(admin, suite.realm, agent.clientId), /turned off/);
    await assert.doesNotReject(assertOrganizationOn(admin, suite.realm, globex));
    await assert.doesNotReject(assertAgentOrganizationOn(admin, suite.realm, theirs.clientId));
    // Again after a partial failure: nothing left to take away, the block stays.
    assert.deepEqual((await freezeOrganization(deps, acme, confirm)).counts, { people: 0, agents: 1, agentsOn: 0, roleMemberships: 0, invitations: 0 });
    assert.deepEqual((await store.blocked(acme))?.members.sort(), [only, both].sort());
  });

  await t.test('delete removes the organization, its provider-less domain, model scope and agents, and the accounts in no other organization', async () => {
    const dry = await deleteOrganization(deps, acme, { dryRun: true });
    assert.deepEqual({ ...dry.counts, rows: undefined }, {
      organization: 1, domains: 1, roleGroups: 3, provider: 0, modelScope: 1, agents: 1, people: 1, peopleKept: 1, rows: undefined,
    });
    assert.ok(await findOrganization(admin, suite.realm, acme), 'a dry run deletes nothing');

    const done = await deleteOrganization(deps, acme, { ...confirm }, { 'di-release': { workspaces: 1 } });
    assert.equal(done.counts.people, 1);
    assert.equal(await findOrganization(admin, suite.realm, acme), null);
    assert.equal(await clientOf(agent.clientId), undefined);
    assert.ok(await clientOf(theirs.clientId));
    assert.ok(!(await admin.call<{ name: string }[]>('GET', `${R}/client-scopes`)).some((s) => s.name === modelScopeName(acme)));
    await assert.rejects(admin.call('GET', `${R}/users/${only}`), /HTTP 404/);
    assert.deepEqual(await orgsOf(both), [globex], 'in another organization: the account and that membership stay');
    assert.deepEqual(await orgsOf(other), [globex]);
    assert.deepEqual(await store.blocked(acme), { state: 'deleted', members: [] });
    assert.equal((await deleteOrganization(deps, acme, confirm)).nothingToDo, true);
    assert.deepEqual(store.entries.map((e) => e.action), ['freeze', 'freeze', 'delete']);
    assert.deepEqual(store.entries[2]!.counts.applications, { 'di-release': { workspaces: 1 } });
    assert.ok(store.entries.every((e) => e.operator === 'ops' && !JSON.stringify(e.counts).includes('@')));
  });

  await t.test('unblock frees only a deleted alias; org create then makes the organization from nothing', async () => {
    await assert.rejects(assertNotBlocked(store, acme), /deleted organization/);
    assert.deepEqual((await unblockOrganization(deps, acme, { dryRun: true })).counts, { unblocked: 1 });
    assert.equal((await store.blocked(acme))?.state, 'deleted');
    await unblockOrganization(deps, acme, confirm);
    assert.equal(await store.blocked(acme), null);
    await assertNotBlocked(store, acme);
    await createOrganization(admin, { realm: suite.realm, alias: acme, name: 'Acme again' });
    const org = (await findOrganization(admin, suite.realm, acme))!;
    assert.equal(org.enabled, true);
    assert.deepEqual(await admin.call('GET', `${R}/organizations/${org.id}/members`), []);
    assert.deepEqual(store.entries.map((e) => e.action), ['freeze', 'freeze', 'delete', 'unblock']);
    await assert.rejects(unblockOrganization(deps, acme, confirm), /not blocked/);
    await assert.rejects(unblockOrganization(deps, `none-${randomUUID().slice(0, 8)}`, { dryRun: true }), /not blocked/);
  });
});
