import assert from 'node:assert/strict';
import { test } from 'node:test';
import { suiteApplications } from '../src/admin/apps.ts';
import { appsOn, suiteOrganizationOf, unavailableIn } from '../src/admin/packages.ts';
import { applicationsFor } from '../src/applications-api.ts';
import { loadSuite } from '../src/keycloak/configure.ts';
import { PUBLIC, adminToken, setup, signIn } from './admin-fixtures.ts';

// Step 4 of docs/plan-administrator-firmy.md (D2, D3): an application marked `singleOrganization` in keycloak/suite.json
// serves only SUITE_ORGANIZATION. Another organization cannot turn it on, grant its roles or invite to it; the
// Applications page says why and the applications list leaves it out. Without SUITE_ORGANIZATION nothing changes.

const APPS = suiteApplications(loadSuite(), {});
// As suite.json was on 2026-12-24, before DI Definition served many organizations: both applications DI Channels needs
// serve one, so the rule that DI Channels comes with the first of them is still checked.
const BOTH = APPS.map((a) => (a.clientId === 'di-definition' ? { ...a, singleOrganization: true } : a));
const ALL = APPS.map((a) => a.clientId);
const PRODUCTS = { 'di-release': ['viewer', 'editor', 'admin'], 'di-decision': ['viewer', 'editor', 'admin'], 'di-channels': ['viewer', 'admin'], 'di-admin': ['admin'] };
const names = (id: string) => APPS.find((a) => a.clientId === id)?.name ?? id;
const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '';

test('AV-01: unavailable only outside SUITE_ORGANIZATION; DI Channels with them, since both applications it needs are', () => {
  assert.deepEqual([...unavailableIn('acme', BOTH, undefined, names).keys()], [], 'no SUITE_ORGANIZATION: as today');
  assert.deepEqual([...unavailableIn('acme', BOTH, 'acme', names).keys()], [], 'the suite organization has everything');
  const other = unavailableIn('globex', BOTH, 'acme', names);
  assert.deepEqual([...other.keys()].sort(), ['di-channels', 'di-decision', 'di-definition']);
  assert.match(other.get('di-decision')!, /^DI Decision serves one organization of this suite for now; it is not available to globex yet\./);
  assert.match(other.get('di-channels')!, /^DI Channels needs DI Definition or DI Decision, and neither is available to globex yet\./);
  // One of the two ready for many organizations, as suite.json has it now: DI Channels comes with it (D3).
  assert.deepEqual([...unavailableIn('globex', APPS, 'acme', names).keys()], ['di-decision']);
  // The console is never unavailable, or nobody could change anything.
  assert.equal(unavailableIn('globex', APPS.map((a) => ({ ...a, singleOrganization: true })), 'acme', names).has('di-admin'), false);
});

test('AV-02: what is on leaves out the unavailable; SUITE_ORGANIZATION must be an organization alias', () => {
  const off = unavailableIn('globex', BOTH, 'acme', names).keys();
  assert.deepEqual([...appsOn(ALL, ['sprintdeck'], off)].sort(), ['di-admin', 'di-quality', 'di-release', 'di-release-control']);
  assert.deepEqual([...appsOn(ALL, [])], ALL, 'without a third argument: as today');
  assert.equal(suiteOrganizationOf({}), undefined);
  assert.equal(suiteOrganizationOf({ SUITE_ORGANIZATION: '  ' }), undefined);
  assert.equal(suiteOrganizationOf({ SUITE_ORGANIZATION: ' acme ' }), 'acme');
  assert.throws(() => suiteOrganizationOf({ SUITE_ORGANIZATION: 'Acme Corp' }), /SUITE_ORGANIZATION must be an organization alias/);
});

test('AV-03: the applications list of another organization leaves the unavailable out; its shape stays', () => {
  const list = (applications: typeof APPS, organization: string, suiteOrganization?: string) =>
    applicationsFor({ applications, consoleUrl: null, off: [], roles: ['di-decision:viewer'], organization, ...(suiteOrganization ? { suiteOrganization } : {}) });
  const today = list(APPS, 'globex');
  assert.deepEqual(today.map((a) => a.app), ['di-admin', ...ALL.filter((a) => a !== 'di-admin')]);
  assert.deepEqual(list(APPS, 'acme', 'acme'), today, 'the suite organization: as today');
  const other = list(BOTH, 'globex', 'acme');
  assert.deepEqual(other.map((a) => a.app), ['di-admin', 'di-release', 'di-release-control', 'sprintdeck', 'di-quality']);
  assert.deepEqual(Object.keys(other[1]!).sort(), ['access', 'app', 'name', 'url']);
  // suite.json now: only DI Decision is left out.
  assert.deepEqual(list(APPS, 'globex', 'acme').map((a) => a.app), today.map((a) => a.app).filter((a) => a !== 'di-decision'));
});

/** An admin of acme and globex, signed in; the console with SUITE_ORGANIZATION (or without it). */
async function console(suiteOrganization?: string, applications = BOTH) {
  const t = setup({ applications, products: PRODUCTS, ...(suiteOrganization ? { suiteOrganization } : {}) });
  t.people.get('globex')!.push({ id: '11111111-1111-4111-8111-111111111111', name: 'Adm Test', email: 'adm@acme.test', roles: ['di-admin:admin'], legacyRoles: [] });
  t.issuer.state.next = adminToken(['admin'], ['acme', 'globex']);
  const { session } = await signIn(t.app, t.issuer);
  const get = (url: string) => t.app.inject({ url, headers: { cookie: session! } });
  const csrf = csrfOf((await get('/admin/o/globex/apps')).body);
  const post = (url: string, form: Record<string, string> = {}) =>
    t.app.inject({ method: 'POST', url, headers: { cookie: session!, 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC }, payload: new URLSearchParams({ csrf, ...form }).toString() });
  return { ...t, get, post };
}

const card = (html: string, app: string) => new RegExp(`<section class="app" data-app="${app}"[^>]*>[\\s\\S]*?</section>`).exec(html)?.[0] ?? '';

test('AV-04: another organization: the Applications page says why; turning on, granting and inviting are refused', async () => {
  const t = await console('acme');
  t.store.off.add('globex\ndi-decision');
  const page = (await t.get('/admin/o/globex/apps')).body;
  const decision = card(page, 'di-decision');
  assert.match(decision, /data-on="false" data-available="false"/);
  assert.match(decision, /Not available/);
  assert.match(decision, /DI Decision serves one organization of this suite for now; it is not available to globex yet\./);
  assert.doesNotMatch(decision, /turn-on|turn-off/, 'no button to press');
  assert.match(card(page, 'di-channels'), /neither is available to globex yet/);
  assert.match(card(page, 'di-release'), /data-on="true">[\s\S]*turn-off/);

  for (const res of [
    await t.post('/admin/o/globex/apps/di-decision/turn-on'),
    await t.post('/admin/o/globex/apps/di-channels/turn-on'),
    await t.post('/admin/o/globex/people/p-gx/grant', { role: 'di-decision:viewer' }),
    await t.post('/admin/o/globex/invitations', { role: 'di-decision:viewer' }),
  ]) {
    assert.equal(res.statusCode, 409);
    assert.match(res.body, /available to globex yet\./);
  }
  assert.deepEqual(await t.store.appsOff('globex'), ['di-decision']);
  assert.deepEqual(t.grantLog, []);
  assert.deepEqual(await t.store.invitations('globex'), []);
  assert.deepEqual(t.store.events, []);

  // Not offered either: the people and invitation forms, and the start page.
  for (const section of ['people', 'invitations']) assert.doesNotMatch((await t.get(`/admin/o/globex/${section}`)).body, /<option>di-(decision|definition|channels):/);
  const home = (await t.get('/admin/o/globex')).body;
  assert.doesNotMatch(home, /data-app="di-decision"/);
  // A role there from before is still taken away.
  t.people.get('globex')![0]!.roles.push('di-decision:viewer');
  assert.equal((await t.post('/admin/o/globex/people/p-gx/revoke', { role: 'di-decision:viewer' })).statusCode, 303);
});

test('AV-05: one organization works as today: SUITE_ORGANIZATION itself, and any organization without it', async () => {
  for (const [suiteOrganization, org] of [['acme', 'acme'], [undefined, 'globex']] as const) {
    const t = await console(suiteOrganization);
    const page = (await t.get(`/admin/o/${org}/apps`)).body;
    assert.doesNotMatch(page, /Not available|data-available="false"/, org);
    assert.match(card(page, 'di-decision'), /data-on="true">[\s\S]*turn-off/);
    const person = org === 'acme' ? 'p-ola' : 'p-gx';
    assert.equal((await t.post(`/admin/o/${org}/people/${person}/grant`, { role: 'di-decision:viewer' })).statusCode, 303, org);
    assert.equal((await t.post(`/admin/o/${org}/invitations`, { role: 'di-decision:viewer' })).statusCode, 200, org);
    assert.equal((await t.post(`/admin/o/${org}/apps/di-channels/turn-off`)).statusCode, 303, org);
    assert.equal((await t.post(`/admin/o/${org}/apps/di-channels/turn-on`)).statusCode, 303, org);
    assert.match((await t.get(`/admin/o/${org}`)).body, /data-app="di-decision"/, org);
  }
});

test('AV-06: suite.json marks DI Decision only (DI Definition serves many organizations since 0.5.0), never the console; Keycloak never sees the field', () => {
  const suite = loadSuite();
  assert.deepEqual(suite.clients.filter((c) => c.singleOrganization).map((c) => c.clientId), ['di-decision']);
  for (const c of suite.clients) if (c.singleOrganization !== undefined) assert.equal(typeof c.singleOrganization, 'boolean', c.clientId);
  assert.notEqual(suite.clients.find((c) => c.clientId === 'di-admin')?.singleOrganization, true);
  assert.notEqual(suite.clients.find((c) => c.clientId === 'di-identity')?.singleOrganization, true);
  const byId = Object.fromEntries(suiteApplications(suite, {}).map((a) => [a.clientId, a.singleOrganization]));
  for (const c of suite.clients.filter((x) => x.clientId !== 'di-identity')) assert.equal(byId[c.clientId], c.singleOrganization === true, c.clientId);
});

test('AV-07: with suite.json as it is, another organization turns on DI Definition and DI Channels and grants a DI Channels role; DI Decision stays unavailable', async () => {
  const t = await console('acme', APPS);
  t.store.off.add('globex\ndi-definition');
  t.store.off.add('globex\ndi-channels');
  const page = (await t.get('/admin/o/globex/apps')).body;
  assert.match(card(page, 'di-decision'), /data-available="false"/);
  for (const app of ['di-definition', 'di-channels']) {
    assert.doesNotMatch(card(page, app), /Not available|data-available="false"/, app);
    assert.equal((await t.post(`/admin/o/globex/apps/${app}/turn-on`)).statusCode, 303, app);
  }
  assert.deepEqual(await t.store.appsOff('globex'), []);
  assert.equal((await t.post('/admin/o/globex/people/p-gx/grant', { role: 'di-channels:viewer' })).statusCode, 303);
  assert.equal((await t.post('/admin/o/globex/people/p-gx/grant', { role: 'di-decision:viewer' })).statusCode, 409);
});
