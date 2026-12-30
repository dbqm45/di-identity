import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADMIN_LOGIN_COOKIE } from '../src/admin/routes.ts';
import type { ChannelsClient } from '../src/admin/channels-settings.ts';
import type { ConnectionStateSource } from '../src/admin/connections.ts';
import type { ModelConnection } from '../src/admin/model-connection.ts';
import type { ModelState, OperatingModelClient } from '../src/admin/operating-model.ts';
import { memoryAdminStore } from '../src/admin/store.ts';
import { token } from './helpers.ts';
import { organizationStoreScenario } from './organization-store-scenario.ts';
import { ADMIN_SUB, PUBLIC, adminToken, cookieOf, fakeChannels, fakeDecision, fakeModelApp, setup, signIn, type App } from './admin-fixtures.ts';

// Step 1 of docs/plan-administrator-firmy.md: an administrator of one organization never sees or changes another one,
// on every route of the console; and with one organization everything works as before.
//
// Everything of the second organization carries its mark (`globex`, `Gx`), so a page that shows any of it is caught.

const GX = /globex|\bgx/i;
const GX_ADMIN = '22222222-2222-4222-8222-222222222222';
const GX_INVITATION = '00000000-0000-4000-8000-00000000000b';
const ACME_INVITATION = '00000000-0000-4000-8000-00000000000a';
const NOW = Date.parse('2026-12-24T10:00:00Z');

const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '';

/** DI Decision, DI Channels, the model application and the connection states, each with data of its own per organization. */
function perOrganization() {
  const asked: string[] = [];
  const decisions: Record<string, ReturnType<typeof fakeDecision>> = {};
  const channels: Record<string, ReturnType<typeof fakeChannels>> = {};
  for (const [org, name, id] of [['acme', 'Adm Test', ADMIN_SUB], ['globex', 'Gx Admin', GX_ADMIN]] as const) {
    decisions[org] = fakeDecision({ decider: { name, id }, types: { 'gate.b3': { business_days: 2 } }, updated_at: '2026-12-08T09:00:00Z' });
    channels[org] = fakeChannels({ slack: { state: 'connected', team: `${org} team`, missing_scopes: [], source: 'console', connected_at: '2026-12-20T10:00:00Z', connected_by: { name, id } } });
  }
  const note = <T>(what: string, org: string, answer: T): T => (asked.push(`${what} ${org}`), answer);
  const operatingModel: OperatingModelClient = {
    read: (org) => note('decision read', org, decisions[org]!.client.read(org)),
    write: (org, update) => note('decision write', org, decisions[org]!.client.write(org, update)),
  };
  const channelsSettings: ChannelsClient = {
    read: (org) => note('channels read', org, channels[org]!.client.read(org)),
    write: (org, update) => note('channels write', org, channels[org]!.client.write(org, update)),
    connectSlack: (org, by) => note('slack connect', org, channels[org]!.client.connectSlack(org, by)),
    disconnectSlack: (org) => note('slack disconnect', org, channels[org]!.client.disconnectSlack(org)),
  };
  const connectionStates: ConnectionStateSource = async (org) => note('states', org, {
    'di-release:github': org === 'globex' ? { kind: 'error', error: 'globex token refused' } : { kind: 'connected' },
  });
  const model = fakeModelApp();
  return { asked, model, decisions, channels, options: { operatingModel, channelsSettings, connectionStates, modelApps: [model.client] } };
}

const connection = (organization: string, name: string, id: string): ModelConnection => ({
  organization, base_url: `https://llm.${organization}.example.com`, auth: 'suite_token', protocol: 'anthropic', default_model: 'delivery-default', fast_model: null,
  listing: { at: '2026-12-18T10:00:00Z', outcome: 'listed', protocol: 'anthropic', models: ['delivery-default', 'delivery-fast'], via: 'di-definition' },
  updated_at: '2026-12-18T10:00:00Z', updated_by: { name, id },
});

/** The console with two organizations, both fully set up. `routes`: every route it registers under /admin/o/:org. */
async function world() {
  const outside = perOrganization();
  const routes = new Set<string>();
  const t = setup({
    now: () => NOW, ...outside.options,
    // The TXT record of new.example, a domain both organizations wait for: only globex's token is in DNS.
    resolveTxt: async (name) => (name === '_di-suite.new.example' ? [['di-suite-domain=tok-globex']] : []),
    onRoute: ({ method, url }) => {
      for (const m of [method].flat()) if (url.startsWith('/admin/o/:org') && m !== 'HEAD') routes.add(`${m} ${url}`);
    },
  });
  await t.app.ready();
  t.people.get('acme')![0]!.roles.push('di-decision:admin', 'di-channels:admin');
  t.people.get('globex')!.push({ id: GX_ADMIN, name: 'Gx Admin', email: 'adm@globex.test', roles: ['di-admin:admin', 'di-decision:admin', 'di-channels:admin'], legacyRoles: [] });
  t.people.get('globex')![0]!.roles.push('di-release:viewer');
  for (const [org, name, sub, id, role] of [['acme', 'Adm Test', ADMIN_SUB, ACME_INVITATION, 'di-release:viewer'], ['globex', 'Gx Admin', GX_ADMIN, GX_INVITATION, 'di-release:admin']] as const) {
    await t.directory.setProvider(org, { issuer: `https://login.${org}.example.com`, clientId: `suite-${org}`, clientSecret: 'dummy', domain: `${org}.test` });
    await t.store.createInvitation(`hash-${org}`, { id, organization: org, roles: [role], createdBySub: sub, createdByName: name, expiresAt: new Date(NOW + 3_600_000) });
    await t.store.saveModelConnection(connection(org, name, sub), null);
    await t.store.record({ organization: org, actorSub: sub, actorName: name, kind: 'role_granted', subject: `someone of ${org}` });
    await t.store.addPendingDomain({ organization: org, domain: 'new.example', token: `tok-${org}`, createdBySub: sub, createdByName: name });
    await t.store.saveAgentPermissions({ contract_version: '0.45.0', organization: org, updated_at: permissionsBase, updated_by: { name, id: sub }, agents: [{ agent: '*', systems: { repo: 'propose' } }, { agent: `bot-${org}`, systems: { prod: 'none' } }] }, null);
  }
  await t.store.setAppOff('globex', 'sprintdeck', true, GX_ADMIN);
  outside.asked.length = 0;

  /** Everything the console could change in one organization. */
  const stateOf = (org: string) => structuredClone({
    people: t.people.get(org), agents: t.agents.get(org), provider: t.providers.get(org),
    invitations: [...t.store.invitationsByHash.values()].filter((i) => i.organization === org),
    log: t.store.events.filter((e) => e.organization === org), off: [...t.store.off].filter((k) => k.startsWith(`${org}\n`)), model: t.store.models.get(org),
    decision: outside.decisions[org]!.s, channels: outside.channels[org]!.s,
    domains: t.domains.get(org), pending: [...t.store.pending.values()].filter((d) => d.organization === org),
    permissions: t.store.permissions.get(org),
  });
  const as = async (sub: string, organization: Record<string, unknown>) => {
    t.issuer.state.next = token({ aud: ['di-admin'], azp: 'di-admin', sub, name: sub === GX_ADMIN ? 'Gx Admin' : 'Adm Test', resource_access: {}, organization });
    const { session } = await signIn(t.app, t.issuer);
    const csrf = [...t.store.sessions.values()].at(-1)!.csrf;
    return { session: session!, csrf };
  };
  const ADMIN = { resource_access: { 'di-admin': { roles: ['admin'] } } };
  return {
    ...t, ...outside, routes, stateOf,
    acmeAdmin: () => as(ADMIN_SUB, { acme: ADMIN }),
    /** An admin of acme who is also a plain member of globex: the closest an outsider gets. */
    acmeAdminInGlobex: () => {
      t.people.get('globex')!.push({ id: ADMIN_SUB, name: 'Adm Test', email: 'adm@acme.test', roles: [], legacyRoles: [] });
      return as(ADMIN_SUB, { acme: ADMIN, globex: { groups: [] } });
    },
    globexAdmin: () => as(GX_ADMIN, { globex: ADMIN }),
  };
}

/**
 * One request per route, valid as it stands for the admin of globex, so a refusal to anyone else is about the
 * organization and not about the form. A route added to the console needs a line here (IS-01 fails until it has one).
 */
interface Case {
  params?: Record<string, string>;
  query?: string;
  form?: Record<string, string>;
}
const base = '2026-12-08T09:00:00Z';
const modelBase = '2026-12-18T10:00:00Z';
const permissionsBase = '2026-12-29T10:00:00Z';
const person = { id: 'p-gx' };
const agent = { clientId: 'agent-x-globex' };
const invitation = { id: GX_INVITATION };
const CASES: Record<string, Case> = {
  'GET /admin/o/:org': {},
  'GET /admin/o/:org/people': {},
  'GET /admin/o/:org/invitations': {},
  'GET /admin/o/:org/sign-in': {},
  'GET /admin/o/:org/agents': {},
  'GET /admin/o/:org/apps': {},
  'GET /admin/o/:org/connections': {},
  'GET /admin/o/:org/operating-model': {},
  'GET /admin/o/:org/channels': {},
  'GET /admin/o/:org/model': {},
  'GET /admin/o/:org/log': {},
  'POST /admin/o/:org/operating-model/rule': { form: { base, decider: GX_ADMIN, deputy: '' } },
  'GET /admin/o/:org/operating-model/remove': { query: 'type=gate.b3' },
  'POST /admin/o/:org/operating-model/remove': { form: { base, type: 'gate.b3' } },
  'POST /admin/o/:org/channels/slack/connect': { form: {} },
  'GET /admin/o/:org/channels/slack/disconnect': {},
  'POST /admin/o/:org/channels/slack/disconnect': { form: {} },
  'POST /admin/o/:org/channels/settings': { form: { base: '', watch: 'C0123ABCD' } },
  'POST /admin/o/:org/model/address': { form: { base: modelBase, base_url: 'https://other.example.com', auth: 'app_key' } },
  'POST /admin/o/:org/model/list': { form: { base: modelBase } },
  'POST /admin/o/:org/model/models': { form: { base: modelBase, default_model: 'delivery-fast' } },
  'POST /admin/o/:org/model/check': { form: { base: modelBase, which: 'default' } },
  'GET /admin/o/:org/model/remove': {},
  'POST /admin/o/:org/model/remove': { form: { base: modelBase } },
  'POST /admin/o/:org/people/add': { form: { email: 'nowa@acme.test' } },
  'GET /admin/o/:org/people/:id/remove': { params: person },
  'POST /admin/o/:org/people/:id/remove': { params: person, form: {} },
  'POST /admin/o/:org/people/:id/grant': { params: person, form: { role: 'di-release:editor' } },
  'GET /admin/o/:org/people/:id/revoke': { params: person, query: 'role=di-release:viewer' },
  'POST /admin/o/:org/people/:id/revoke': { params: person, form: { role: 'di-release:viewer' } },
  'POST /admin/o/:org/invitations': { form: { role: 'di-release:viewer' } },
  'GET /admin/o/:org/invitations/:id/revoke': { params: invitation },
  'POST /admin/o/:org/invitations/:id/revoke': { params: invitation, form: {} },
  'POST /admin/o/:org/apps/:clientId/turn-on': { params: { clientId: 'sprintdeck' }, form: {} },
  'POST /admin/o/:org/apps/:clientId/turn-off': { params: { clientId: 'di-quality' }, form: {} },
  'POST /admin/o/:org/sign-in': { form: { kind: 'saml', metadataUrl: 'https://idp.example.com/metadata', domain: 'globex.test' } },
  'GET /admin/o/:org/sign-in/remove': {},
  'POST /admin/o/:org/sign-in/domains': { form: { domain: 'added.example' } },
  'POST /admin/o/:org/sign-in/domains/check': { form: { domain: 'new.example' } },
  'GET /admin/o/:org/sign-in/domains/remove': { query: 'domain=new.example' },
  'POST /admin/o/:org/sign-in/domains/remove': { form: { domain: 'new.example' } },
  'POST /admin/o/:org/sign-in/remove': { form: {} },
  'GET /admin/o/:org/agents/disable-all': {},
  'POST /admin/o/:org/agents/disable-all': { form: {} },
  'POST /admin/o/:org/agents/:clientId/disable': { params: agent, form: {} },
  'POST /admin/o/:org/agents/:clientId/enable': { params: agent, form: {} },
  'POST /admin/o/:org/agents/permissions': { form: { base: permissionsBase, rows: '2', agent_0: '*', lvl_0_0: 'read', agent_1: 'bot-globex', lvl_1_8: 'none' } },
  'GET /admin/o/:org/agents/permissions/remove': {},
  'POST /admin/o/:org/agents/permissions/remove': { form: { base: permissionsBase } },
};

const send = (app: App, route: string, org: string, who: { session: string; csrf: string }) => {
  const [method, pattern] = route.split(' ') as ['GET' | 'POST', string];
  const c = CASES[route]!;
  const path = Object.entries(c.params ?? {}).reduce((url, [k, v]) => url.replace(`:${k}`, v), pattern.replace(':org', org));
  assert.ok(!path.includes(':'), `${route}: every parameter has a value`);
  return app.inject({
    method, url: c.query ? `${path}?${c.query}` : path,
    headers: { cookie: who.session, ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC } : {}) },
    ...(method === 'POST' ? { payload: new URLSearchParams({ csrf: who.csrf, ...c.form }).toString() } : {}),
  });
};

test('IS-01: every route of an organization is in this check, and each request works for its own admin', async () => {
  assert.deepEqual([...(await world()).routes].sort(), Object.keys(CASES).sort(), 'a new route needs a case in CASES');
  for (const route of Object.keys(CASES)) {
    const w = await world();
    const before = w.stateOf('globex');
    const res = await send(w.app, route, 'globex', await w.globexAdmin());
    assert.ok([200, 303].includes(res.statusCode), `${route}: ${res.statusCode}`);
    // The request is a real one: a change changes something. Turning on an agent that is on is only logged.
    if (route.startsWith('POST')) assert.notDeepEqual(w.stateOf('globex'), before, route);
    else assert.deepEqual(w.stateOf('globex'), before, route);
  }
});

test('IS-02: the admin of another organization gets 404 on every route, with nothing of it shown, asked or changed', async () => {
  for (const route of Object.keys(CASES)) {
    const w = await world();
    const who = await w.acmeAdmin();
    const before = [w.stateOf('acme'), w.stateOf('globex')];
    const res = await send(w.app, route, 'globex', who);
    assert.equal(res.statusCode, 404, route);
    assert.doesNotMatch(res.body, GX, route);
    assert.deepEqual([w.stateOf('acme'), w.stateOf('globex')], before, `${route}: nothing changed`);
    assert.deepEqual([...w.asked, ...w.model.asked], [], `${route}: no application was asked`);
  }
});

test('IS-03: the same admin as a plain member there gets the start page only; the rest is refused without its data', async () => {
  // What a member may know: the alias of their own organization. Never its people, settings or invitations.
  const inside = /Gx |gx-|p-gx|@globex\.test|llm\.globex|login\.globex|agent-x-globex|globex token|globex team|someone of globex/;
  for (const route of Object.keys(CASES)) {
    const w = await world();
    const who = await w.acmeAdminInGlobex();
    const before = [w.stateOf('acme'), w.stateOf('globex')];
    const res = await send(w.app, route, 'globex', who);
    assert.equal(res.statusCode, route === 'GET /admin/o/:org' ? 200 : route.startsWith('GET') ? 403 : 404, route);
    assert.doesNotMatch(res.body, inside, route);
    assert.deepEqual([w.stateOf('acme'), w.stateOf('globex')], before, `${route}: nothing changed`);
    assert.deepEqual([...w.asked, ...w.model.asked], [], `${route}: no application was asked`);
  }
});

test('IS-04: a person, an invitation or an agent of another organization is not found through mine', async () => {
  const byId = Object.entries(CASES).filter(([, c]) => c.params && c.params.clientId !== 'sprintdeck' && c.params.clientId !== 'di-quality').map(([route]) => route);
  assert.equal(byId.length, 9, 'people (5), invitations (2), agents (2)');
  for (const route of byId) {
    const w = await world();
    const who = await w.acmeAdmin();
    const before = [w.stateOf('acme'), w.stateOf('globex')];
    const res = await send(w.app, route, 'acme', who);
    assert.equal(res.statusCode, 404, route);
    assert.doesNotMatch(res.body, GX, route);
    assert.deepEqual([w.stateOf('acme'), w.stateOf('globex')], before, `${route}: nothing changed, not even the log`);
  }
});

test('IS-05: no page of my organization shows anything of another one, also right after its admin was there', async () => {
  const w = await world();
  const pages = Object.keys(CASES).filter((r) => r.startsWith('GET') && !CASES[r]!.params);
  const gx = await w.globexAdmin();
  // Two sessions on one console: what is kept in memory for the sidebar and the pages is kept per organization.
  for (const route of pages) assert.match((await send(w.app, route, 'globex', gx)).body, GX, route);
  w.asked.length = 0;
  w.model.asked.length = 0;
  const who = await w.acmeAdmin();
  for (const route of pages) {
    const res = await send(w.app, route, 'acme', who);
    assert.equal(res.statusCode, 200, route);
    assert.match(res.body, /acme/, route);
    assert.doesNotMatch(res.body, GX, route);
    // The sidebar shows a state without a name: GitHub is connected here and needs attention in globex. The pages that
    // ask before a change have no such section.
    const github = /data-connected="github"[\s\S]*?data-state="(\w+)"/.exec(res.body)?.[1];
    assert.equal(github, route.endsWith('/remove') || route.endsWith('/disconnect') || route.endsWith('/disable-all') ? undefined : 'connected', route);
  }
  assert.ok(w.asked.length > 0 && w.model.asked.length > 0);
  assert.deepEqual([...w.asked, ...w.model.asked].filter((a) => !a.endsWith(' acme')), [], 'the applications are asked about my organization only');
});

test('IS-06: a change in mine leaves the other one as it was, with the same names in both', async () => {
  const w = await world();
  const before = w.stateOf('globex');
  const who = await w.acmeAdmin();
  const post = async (path: string, form: Record<string, string>) => {
    const res = await w.app.inject({
      method: 'POST', url: `/admin/o/acme/${path}`, headers: { cookie: who.session, 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC },
      payload: new URLSearchParams({ csrf: who.csrf, ...form }).toString(),
    });
    assert.ok([200, 303].includes(res.statusCode), `${path}: ${res.statusCode}`);
  };
  await post('operating-model/rule', { base, decider: ADMIN_SUB, business_days: '3' });
  await post('channels/settings', { base: '', watch: 'C0123ABCD' });
  await post('channels/slack/connect', {});
  await post('channels/slack/disconnect', {});
  await post('model/list', { base: modelBase });
  await post('model/check', { base: modelBase, which: 'default' });
  await post('model/remove', { base: modelBase });
  await post('people/p-ola/grant', { role: 'di-release:viewer' });
  await post('people/p-ola/remove', {});
  await post('invitations', { role: 'di-release:viewer' });
  await post(`invitations/${ACME_INVITATION}/revoke`, {});
  await post('apps/sprintdeck/turn-off', {});
  await post('apps/sprintdeck/turn-on', {});
  await post('sign-in/remove', {});
  await post('agents/disable-all', {});
  assert.deepEqual(w.stateOf('globex'), before);
  assert.equal(w.stateOf('acme').log.length, 16, 'one entry of the start and one for each change');
});

/** The person opens an invitation link, signs in through the suite and comes back. */
async function join(w: Pick<ReturnType<typeof setup>, 'app' | 'issuer'>, link: string, organization: Record<string, unknown>) {
  const open = await w.app.inject({ url: new URL(link).pathname });
  assert.equal(open.statusCode, 302);
  w.issuer.state.next = token({ aud: ['di-admin'], azp: 'di-admin', sub: 'p-join', name: 'Zaproszona Osoba', resource_access: {}, organization });
  const login = cookieOf(open.headers['set-cookie'], ADMIN_LOGIN_COOKIE) ?? '';
  return w.app.inject({ url: `/admin/callback?${w.issuer.approve(String(open.headers.location))}`, headers: { cookie: login } });
}
const linkIn = (html: string) => /value="(http[^"]+\/admin\/join\/[\w-]{43})"/.exec(html)?.[1] ?? '';

test('IS-07: an invitation of mine taken by a person of another organization gives them roles in mine only', async () => {
  const w = await world();
  w.people.get('globex')!.push({ id: 'p-join', name: 'Zaproszona Osoba', email: 'z@globex.test', roles: ['di-release:admin'], legacyRoles: [] });
  const before = w.stateOf('globex');
  const made = await send(w.app, 'POST /admin/o/:org/invitations', 'acme', await w.acmeAdmin());
  const joined = await join(w, linkIn(made.body), { globex: { groups: [] } });
  assert.equal(joined.statusCode, 200);
  assert.doesNotMatch(joined.body, GX, 'the page names only the organization of the invitation');
  assert.deepEqual(w.people.get('acme')!.find((p) => p.id === 'p-join')?.roles, ['di-release:viewer']);
  assert.deepEqual(w.stateOf('globex'), before);
});

test('IS-10: adding by e-mail does not reach a person of another organization, nor tell that they have an account', async () => {
  const w = await world();
  const who = await w.acmeAdmin();
  const before = [w.stateOf('acme'), w.stateOf('globex')];
  const add = (email: string) => w.app.inject({
    method: 'POST', url: '/admin/o/acme/people/add', headers: { cookie: who.session, 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC },
    payload: new URLSearchParams({ csrf: who.csrf, email }).toString(),
  });
  const [theirs, nobody] = [await add('gx@globex.test'), await add('nobody@nowhere.test')];
  assert.equal(theirs.statusCode, 409);
  assert.deepEqual([theirs.statusCode, theirs.body], [nobody.statusCode, nobody.body], 'one and the same answer');
  assert.doesNotMatch(theirs.body, GX);
  assert.deepEqual([w.stateOf('acme'), w.stateOf('globex')], before, 'nothing changed, not even the log');
  // A person of both (they took an invitation) is on my list already: no refusal, and nothing said about the other one.
  w.people.get('acme')!.push(structuredClone(w.people.get('globex')![0]!));
  const globex = w.stateOf('globex');
  assert.equal((await add('gx@globex.test')).statusCode, 303);
  assert.equal(w.people.get('acme')!.filter((p) => p.id === 'p-gx').length, 1);
  assert.deepEqual(w.stateOf('globex'), globex);
});

test('IS-08: the store keeps organizations apart (on Postgres in test/db.test.ts)', async () => {
  await organizationStoreScenario(memoryAdminStore());
});

test('IS-09: an admin who loses the role during the session is refused on every route, with nothing shown, asked or changed', async () => {
  for (const route of Object.keys(CASES)) {
    const w = await world();
    const who = await w.globexAdmin();
    const me = w.people.get('globex')!.find((p) => p.id === GX_ADMIN)!;
    me.roles = me.roles.filter((r) => r !== 'di-admin:admin');
    const before = w.stateOf('globex');
    const res = await send(w.app, route, 'globex', who);
    assert.equal(res.statusCode, route === 'GET /admin/o/:org' ? 200 : 403, route);
    assert.doesNotMatch(res.body, /p-gx|@globex\.test|llm\.globex|login\.globex|agent-x-globex|globex token|globex team|someone of globex/, route);
    assert.doesNotMatch(res.body, /href="\/admin\/o\/globex\/\w/, `${route}: no console menu`);
    assert.deepEqual(w.stateOf('globex'), before, `${route}: nothing changed`);
    assert.deepEqual([...w.asked, ...w.model.asked], [], `${route}: no application was asked`);
  }
});

test('ONE-01: with one organization everything works as before: every page, every application on, from sign-in to an accepted invitation', async () => {
  const { app, issuer, store, people } = setup();
  issuer.state.next = adminToken();
  const { back, session } = await signIn(app, issuer);
  assert.deepEqual([back.statusCode, back.headers.location], [302, '/admin']);
  const get = (url: string) => app.inject({ url, headers: { cookie: session! } });
  assert.equal((await get('/admin')).headers.location, '/admin/o/acme', 'straight to the only organization');

  const home = (await get('/admin/o/acme')).body;
  const menu = [...home.matchAll(/<a class="dis-snav[^"]*"[^>]* href="\/admin\/o\/acme([^"#]*)">/g)].map((m) => m[1]);
  assert.deepEqual(menu, ['', '/people', '/invitations', '/sign-in', '/agents', '/apps', '/connections', '/operating-model', '/channels', '/model', '/log']);
  for (const section of menu) {
    const res = await get(`/admin/o/acme${section}`);
    assert.equal(res.statusCode, 200, section);
    assert.doesNotMatch(res.body, /<summary class="dis-ws">/, `${section}: no organization to switch to`);
  }
  const cards = [...(await get('/admin/o/acme/apps')).body.matchAll(/<section class="app" data-app="([^"]+)" data-on="([^"]+)">/g)].map((m) => `${m[1]} ${m[2]}`);
  assert.deepEqual(cards, ['di-decision', 'di-definition', 'di-release', 'di-release-control', 'sprintdeck', 'di-quality', 'di-channels', 'di-admin'].map((a) => `${a} true`), 'nothing chosen yet: all on');

  const csrf = csrfOf((await get('/admin/o/acme/people')).body);
  const post = (url: string, form: Record<string, string>) =>
    app.inject({ method: 'POST', url, headers: { cookie: session!, 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC }, payload: new URLSearchParams({ csrf, ...form }).toString() });
  assert.equal((await post('/admin/o/acme/people/add', { email: 'nowa@acme.test' })).statusCode, 303, 'adding by e-mail after a first sign-in');
  assert.equal((await post('/admin/o/acme/people/p-new/grant', { role: 'di-release:viewer' })).statusCode, 303);
  const joined = await join({ app, issuer }, linkIn((await post('/admin/o/acme/invitations', { role: 'di-admin:admin' })).body), {});
  assert.equal(joined.statusCode, 200);
  assert.match(joined.body, /acme/);
  assert.deepEqual(people.get('acme')!.map((p) => [p.id, p.roles]), [
    [ADMIN_SUB, ['di-admin:admin']], ['p-ola', ['di-release:editor']], ['p-new', ['di-release:viewer']], ['p-join', ['di-admin:admin']],
  ]);
  assert.deepEqual(store.events.map((e) => `${e.organization} ${e.kind}`), ['person_added', 'role_granted', 'invitation_created', 'invitation_accepted'].map((k) => `acme ${k}`));

  // The second administrator signs in on their own and has the whole console.
  issuer.state.next = adminToken(['admin'], ['acme'], 'p-join');
  const second = await signIn(app, issuer);
  assert.equal((await app.inject({ url: '/admin/o/acme/people', headers: { cookie: second.session! } })).statusCode, 200);
});
