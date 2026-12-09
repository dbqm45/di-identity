import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { adminRoutes, ADMIN_SESSION_COOKIE, ADMIN_LOGIN_COOKIE } from '../src/admin/routes.ts';
import { DirectoryError, type Directory, type Person, type AgentView, type RoleHolders } from '../src/admin/directory.ts';
import { suiteApplications, type Application } from '../src/admin/apps.ts';
import { connectedTools, suiteConnections, TOOLS, type ConnectionState, type ConnectionStateSource, type ToolView } from '../src/admin/connections.ts';
import { applicationConnectionStates, reportingApps } from '../src/admin/connection-states.ts';
import { fakeApp, summary, type FakeApp } from './fake-app.ts';
import type { Model, ModelState, OperatingModelClient } from '../src/admin/operating-model.ts';
import type { ChannelsClient, ChannelsState, ChannelsUpdate } from '../src/admin/channels-settings.ts';
import { loadSuite } from '../src/keycloak/configure.ts';
import { memoryAdminStore } from '../src/admin/store.ts';
import { joinedPage } from '../src/admin/pages.ts';
import { buildApp } from '../src/app.ts';
import { createVerifier } from '../src/auth/oidc.ts';
import { loadVocabulary } from '../src/events/envelope.ts';
import { memoryEventStore } from '../src/events/store.ts';
import { ISSUER, JWKS, SECRET, token } from './helpers.ts';

// The admin console, stage AC1 (docs/plan-admin-console.md): sign-in through the suite (client di-admin, code flow with
// PKCE against a fake issuer), people, product roles, agents and the change log of the admin's own organizations.

const PUBLIC = 'http://127.0.0.1:3200';
const PRODUCTS = { 'di-release': ['viewer', 'editor', 'admin'], 'di-admin': ['admin'] };
const ADMIN_SUB = '11111111-1111-4111-8111-111111111111';

// Roles per organization (docs/plan-role-per-organizacja.md): the console's roles in each organization of the token.
const adminToken = (roles = ['admin'], organization: string[] = ['acme'], sub = ADMIN_SUB) =>
  token({
    aud: ['di-admin'], azp: 'di-admin', sub, name: 'Adm Test', email: 'adm@acme.test', resource_access: {},
    organization: Object.fromEntries(organization.map((o) => [o, { resource_access: { 'di-admin': { roles } } }])),
  });

function fakeIssuer() {
  const grants = new Map<string, string>();
  const state = { next: adminToken(), forms: [] as URLSearchParams[] };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/protocol/openid-connect/auth`, token_endpoint: `${ISSUER}/protocol/openid-connect/token`, jwks_uri: `${ISSUER}/certs` });
    }
    if (url === `${ISSUER}/protocol/openid-connect/token`) {
      const form = new URLSearchParams(String(init?.body ?? ''));
      state.forms.push(form);
      const challenge = grants.get(form.get('code') ?? '');
      const sent = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!challenge || challenge !== sent) return json({ error: 'invalid_grant' }, 400);
      return json({ access_token: state.next, token_type: 'Bearer', expires_in: 300 });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  const approve = (location: string) => {
    const q = new URL(location).searchParams;
    const code = `code-${grants.size}`;
    grants.set(code, q.get('code_challenge')!);
    return `code=${code}&state=${q.get('state')}`;
  };
  return { state, fetchImpl, approve };
}

/** People and agents of two organizations, as the console sees them through Keycloak. */
function fakeDirectory() {
  const people = new Map<string, Person[]>([
    ['acme', [
      { id: ADMIN_SUB, name: 'Adm Test', email: 'adm@acme.test', roles: ['di-admin:admin'], legacyRoles: [] },
      { id: 'p-ola', name: 'Ola Test', email: 'ola@acme.test', roles: ['di-release:editor'], legacyRoles: [] },
    ]],
    ['globex', [{ id: 'p-gx', name: 'Gx Person', email: 'gx@globex.test', roles: [], legacyRoles: [] }]],
  ]);
  const known = new Map<string, Person>([['nowa@acme.test', { id: 'p-new', name: 'Nowa Osoba', email: 'nowa@acme.test', roles: [], legacyRoles: [] }]]);
  const byId = new Map<string, Person>([['p-join', { id: 'p-join', name: 'Zaproszona Osoba', email: '', roles: [], legacyRoles: [] }]]);
  const agents = new Map<string, AgentView[]>([
    ['acme', [{ clientId: 'agent-tomasz-acme', owner: ADMIN_SUB, reviewBy: '2027-02-20', enabled: true }]],
    ['globex', [{ clientId: 'agent-x-globex', owner: 'p-gx', reviewBy: '2027-02-20', enabled: true }]],
  ]);
  // Product roles of the agents' service accounts (never admin, DI4).
  const agentRoles = new Map<string, string[]>([['agent-tomasz-acme', ['di-release:viewer', 'di-decision:viewer']], ['agent-x-globex', ['di-release:viewer']]]);
  const all = () => [...people.values()].flat();
  const grantLog: string[] = [];
  const domains = new Map([['acme', ['acme.test']], ['globex', ['globex.test']]]);
  const providers = new Map<string, { alias: string; kind: 'oidc' | 'saml'; issuer: string; clientId: string; metadataUrl: string; domain: string; secret: string }>();
  const directory: Directory = {
    async people(org) { return structuredClone(people.get(org) ?? []); },
    async add(org, email) {
      const p = known.get(email);
      if (!p) throw new Error('no person with this e-mail has signed in to the suite yet');
      people.get(org)!.push(p);
      return p;
    },
    async join(org, id) {
      const list = people.get(org)!;
      const member = list.find((p) => p.id === id);
      if (member) return { person: member, added: false };
      const p = byId.get(id) ?? [...known.values()].find((x) => x.id === id);
      if (!p) throw new Error('no such person in the suite');
      list.push(p);
      return { person: p, added: true };
    },
    async remove(org, id) { people.set(org, people.get(org)!.filter((p) => p.id !== id)); },
    // Roles per organization: a grant or revoke touches only the person's entry in that organization.
    async grant(org, id, role) { grantLog.push(`${org} ${id} +${role}`); const p = people.get(org)!.find((x) => x.id === id)!; if (!p.roles.includes(role)) p.roles.push(role); },
    async revoke(org, id, role) { grantLog.push(`${org} ${id} -${role}`); const p = people.get(org)!.find((x) => x.id === id)!; p.roles = p.roles.filter((r) => r !== role); },
    async agents(org) { return structuredClone(agents.get(org) ?? []); },
    async roleHolders(org) {
      const roles: Record<string, RoleHolders> = {};
      const at = (role: string) => (roles[role] ??= { people: [], agents: [] });
      for (const p of people.get(org) ?? []) for (const r of p.roles) at(r).people.push(p.id);
      for (const a of agents.get(org) ?? []) for (const r of agentRoles.get(a.clientId) ?? []) at(r).agents.push(a.clientId);
      return { roles, complete: true };
    },
    async domains(org) { return domains.get(org) ?? []; },
    async provider(org) {
      const p = providers.get(org);
      return p ? { alias: p.alias, kind: p.kind, issuer: p.issuer, clientId: p.clientId, metadataUrl: p.metadataUrl, domain: p.domain } : null;
    },
    async setProvider(org, input) {
      if (!domains.get(org)?.includes(input.domain)) throw new DirectoryError(`the domain ${input.domain} is not one of the organization's domains`);
      const had = providers.get(org);
      if ((!had || had.kind !== 'oidc') && !input.clientSecret) throw new DirectoryError('the client secret is needed to set up the provider');
      const p = { alias: `org-${org}`, kind: 'oidc' as const, issuer: input.issuer, clientId: input.clientId, metadataUrl: '', domain: input.domain, secret: input.clientSecret ?? had!.secret };
      providers.set(org, p);
      return { alias: p.alias, kind: p.kind, issuer: p.issuer, clientId: p.clientId, metadataUrl: '', domain: p.domain };
    },
    async setSamlProvider(org, input) {
      if (!domains.get(org)?.includes(input.domain)) throw new DirectoryError(`the domain ${input.domain} is not one of the organization's domains`);
      if (input.metadataUrl.includes('no-cert')) throw new DirectoryError("the provider's SAML metadata has no signing certificate");
      const p = { alias: `org-${org}`, kind: 'saml' as const, issuer: 'https://idp.acme.example/saml', clientId: '', metadataUrl: input.metadataUrl, domain: input.domain, secret: '' };
      providers.set(org, p);
      return { alias: p.alias, kind: p.kind, issuer: p.issuer, clientId: '', metadataUrl: p.metadataUrl, domain: p.domain };
    },
    async removeProvider(org) { return providers.delete(org); },
    async setAgent(clientId, enabled) { for (const list of agents.values()) for (const a of list) if (a.clientId === clientId) a.enabled = enabled; },
  };
  return { directory, people, agents, providers, grantLog };
}

function setup(options: { now?: () => number; applications?: Application[]; connections?: ToolView[]; connectionStates?: ConnectionStateSource; operatingModel?: OperatingModelClient; channelsSettings?: ChannelsClient } = {}) {
  const issuer = fakeIssuer();
  const dir = fakeDirectory();
  const store = memoryAdminStore(options.now);
  const app = buildApp({
    version: '0.0.0', eventsSecret: SECRET, vocabulary: loadVocabulary(), events: memoryEventStore(), checkDatabase: async () => {},
    verifier: createVerifier({ issuer: ISSUER, audience: 'di-identity', fetchJwks: async () => JWKS }),
  });
  adminRoutes(app, {
    issuer: ISSUER, clientId: 'di-admin', clientSecret: 'dummy-admin-secret', publicUrl: PUBLIC,
    verifier: createVerifier({ issuer: ISSUER, audience: 'di-admin', fetchJwks: async () => JWKS }),
    store, directory: dir.directory, products: PRODUCTS, applications: options.applications ?? suiteApplications(loadSuite(), {}),
    connections: options.connections ?? suiteConnections({}), fetchImpl: issuer.fetchImpl, ...(options.now ? { now: options.now } : {}),
    ...(options.connectionStates ? { connectionStates: options.connectionStates } : {}),
    ...(options.operatingModel ? { operatingModel: options.operatingModel } : {}),
    ...(options.channelsSettings ? { channelsSettings: options.channelsSettings } : {}),
  });
  return { app, issuer, store, ...dir };
}

type App = ReturnType<typeof setup>['app'];
const cookieOf = (setCookie: string | string[] | undefined, name: string) =>
  [setCookie ?? []].flat().find((c) => c.startsWith(`${name}=`) && !c.startsWith(`${name}=;`))?.split(';')[0];

async function signIn(app: App, issuer: ReturnType<typeof fakeIssuer>) {
  const start = await app.inject({ url: '/admin/login' });
  const login = cookieOf(start.headers['set-cookie'], ADMIN_LOGIN_COOKIE) ?? '';
  const back = await app.inject({ url: `/admin/callback?${issuer.approve(String(start.headers.location))}`, headers: { cookie: login } });
  return { back, session: cookieOf(back.headers['set-cookie'], ADMIN_SESSION_COOKIE) };
}

const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '';
const post = (app: App, url: string, session: string, form: Record<string, string>, origin = PUBLIC) =>
  app.inject({ method: 'POST', url, headers: { cookie: session, 'content-type': 'application/x-www-form-urlencoded', ...(origin ? { origin } : {}) }, payload: new URLSearchParams(form).toString() });

test('AC-01: the console needs a session; sign-in goes to the suite with PKCE, for the di-admin client', async () => {
  const { app } = setup();
  const res = await app.inject({ url: '/admin/o/acme/people' });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location, '/admin/login');
  const start = await app.inject({ url: '/admin/login' });
  const url = new URL(String(start.headers.location));
  assert.equal(`${url.origin}${url.pathname}`, `${ISSUER}/protocol/openid-connect/auth`);
  assert.equal(url.searchParams.get('client_id'), 'di-admin');
  assert.equal(url.searchParams.get('redirect_uri'), `${PUBLIC}/admin/callback`);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.match(url.searchParams.get('state') ?? '', /^[\w-]{20,}$/);
  const cookie = [start.headers['set-cookie']].flat().find((c) => String(c).startsWith(`${ADMIN_LOGIN_COOKIE}=`))!;
  assert.match(String(cookie), /HttpOnly/);
  assert.match(String(cookie), /SameSite=Lax/);
  assert.match(String(cookie), /Path=\/admin\/callback/);
});

test('AC-02: an admin of the organization signs in and lands on its start page; the session is stored only as a hash', async () => {
  const { app, issuer, store } = setup();
  const { back, session } = await signIn(app, issuer);
  assert.equal(back.statusCode, 302);
  assert.equal(back.headers.location, '/admin');
  assert.ok(session);
  assert.equal(issuer.state.forms.at(-1)?.get('client_secret'), 'dummy-admin-secret');
  const home = await app.inject({ url: '/admin', headers: { cookie: session } });
  assert.equal(home.headers.location, '/admin/o/acme');
  const page = await app.inject({ url: '/admin/o/acme/people', headers: { cookie: session } });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Ola Test/);
  assert.match(page.body, /ola@acme\.test/);
  assert.match(page.body, /di-release:editor/);
  assert.doesNotMatch(page.body, /<script/i);
  assert.match(String(page.headers['content-security-policy']), /default-src 'none'/);
  const id = session!.split('=')[1]!;
  assert.ok(!JSON.stringify(store.sessions).includes(id), 'the cookie value itself is never stored');
});

test('AC-03: without di-admin:admin a member gets only the start page; a person of no organization is refused', async () => {
  const { app, issuer } = setup();
  issuer.state.next = adminToken([]);
  const noRole = await signIn(app, issuer);
  assert.equal(noRole.back.statusCode, 302);
  for (const section of ['people', 'invitations', 'sign-in', 'agents', 'apps', 'connections', 'operating-model', 'channels', 'log', 'people/p-ola/remove']) {
    const res = await app.inject({ url: `/admin/o/acme/${section}`, headers: { cookie: noRole.session! } });
    assert.equal(res.statusCode, 403, section);
    assert.match(res.body, /admin role of DI Admin Console \(di-admin:admin\) in acme\. <a href="\/admin\/o\/acme">Back to the start page<\/a>/);
  }
  const csrf = csrfOf((await app.inject({ url: '/admin/o/acme', headers: { cookie: noRole.session! } })).body);
  assert.ok(csrf, 'the start page has the sign-out form');
  assert.equal((await post(app, '/admin/o/acme/people/p-ola/remove', noRole.session!, { csrf })).statusCode, 404, 'no change without the admin role');
  issuer.state.next = adminToken(['admin'], []);
  const noOrg = await signIn(app, issuer);
  assert.equal(noOrg.back.statusCode, 403);
  assert.equal(noOrg.session, undefined);
});

test('AC-03b: roles per organization: the console opens only the organizations where the person is its admin', async () => {
  const { app, issuer } = setup();
  const start = await app.inject({ url: '/admin/login' });
  assert.equal(new URL(String(start.headers.location)).searchParams.get('scope'), 'openid profile email organization:*');
  // An admin of acme who is only a member (no console role) of globex, as Keycloak 26.7 puts it in the token.
  issuer.state.next = token({
    aud: ['di-admin'], azp: 'di-admin', sub: ADMIN_SUB, name: 'Adm Test', resource_access: {},
    organization: { acme: { resource_access: { 'di-admin': { roles: ['admin'] } } }, globex: { groups: [] } },
  });
  const { back, session } = await signIn(app, issuer);
  assert.equal(back.statusCode, 302);
  assert.equal((await app.inject({ url: '/admin/o/acme/people', headers: { cookie: session! } })).statusCode, 200);
  assert.equal((await app.inject({ url: '/admin/o/globex/people', headers: { cookie: session! } })).statusCode, 403, 'a member of globex, not its admin');
  assert.equal((await app.inject({ url: '/admin/o/globex', headers: { cookie: session! } })).statusCode, 200, "globex's start page");
  assert.equal((await app.inject({ url: '/admin/o/initech', headers: { cookie: session! } })).statusCode, 404);
  // An admin of no organization of the token gets the start page of the ones they are in, and no console page.
  issuer.state.next = token({ aud: ['di-admin'], azp: 'di-admin', sub: ADMIN_SUB, name: 'Adm Test', resource_access: {}, organization: { globex: { groups: [] } } });
  const member = await signIn(app, issuer);
  assert.equal((await app.inject({ url: '/admin', headers: { cookie: member.session! } })).headers.location, '/admin/o/globex');
  assert.equal((await app.inject({ url: '/admin/o/acme/people', headers: { cookie: member.session! } })).statusCode, 404);
});

test('AC-04: another organization is not there: pages and changes answer 404', async () => {
  const { app, issuer, people } = setup();
  const { session } = await signIn(app, issuer);
  assert.equal((await app.inject({ url: '/admin/o/globex/people', headers: { cookie: session } })).statusCode, 404);
  const csrf = csrfOf((await app.inject({ url: '/admin/o/acme/people', headers: { cookie: session } })).body);
  assert.equal((await post(app, '/admin/o/globex/people/p-gx/remove', session!, { csrf })).statusCode, 404);
  // A person of another organization cannot be changed through mine either.
  assert.equal((await post(app, '/admin/o/acme/people/p-gx/grant', session!, { csrf, role: 'di-release:admin' })).statusCode, 404);
  assert.deepEqual(people.get('globex')!.map((p) => p.roles), [[]]);
});

test('AC-05: changes need the form token and this origin', async () => {
  const { app, issuer, people } = setup();
  const { session } = await signIn(app, issuer);
  const csrf = csrfOf((await app.inject({ url: '/admin/o/acme/people', headers: { cookie: session } })).body);
  assert.ok(csrf);
  assert.equal((await post(app, '/admin/o/acme/people/p-ola/remove', session!, { csrf: 'forged' })).statusCode, 403);
  assert.equal((await post(app, '/admin/o/acme/people/p-ola/remove', session!, { csrf }, '')).statusCode, 403);
  assert.equal((await post(app, '/admin/o/acme/people/p-ola/remove', session!, { csrf }, 'https://evil.example')).statusCode, 403);
  assert.equal(people.get('acme')!.length, 2);
});

test('AC-06: add a person by e-mail, grant and revoke product roles, remove them; every change is in the log', async () => {
  const { app, issuer, people, store } = setup();
  const { session } = await signIn(app, issuer);
  const csrf = csrfOf((await app.inject({ url: '/admin/o/acme/people', headers: { cookie: session } })).body);
  const added = await post(app, '/admin/o/acme/people/add', session!, { csrf, email: 'Nowa@Acme.test' });
  assert.equal(added.statusCode, 303);
  assert.ok(people.get('acme')!.some((p) => p.id === 'p-new'));
  const unknown = await post(app, '/admin/o/acme/people/add', session!, { csrf, email: 'nikt@acme.test' });
  assert.equal(unknown.statusCode, 409);
  assert.match(unknown.body, /signed in to the suite/);
  assert.equal((await post(app, '/admin/o/acme/people/p-new/grant', session!, { csrf, role: 'di-release:viewer' })).statusCode, 303);
  assert.deepEqual(people.get('acme')!.find((p) => p.id === 'p-new')!.roles, ['di-release:viewer']);
  assert.equal((await post(app, '/admin/o/acme/people/p-new/grant', session!, { csrf, role: 'di-identity:admin' })).statusCode, 400);
  assert.equal((await post(app, '/admin/o/acme/people/p-new/grant', session!, { csrf, role: 'di-release:owner' })).statusCode, 400);
  assert.equal((await post(app, '/admin/o/acme/people/p-new/revoke', session!, { csrf, role: 'di-release:viewer' })).statusCode, 303);
  assert.equal((await post(app, '/admin/o/acme/people/p-new/remove', session!, { csrf })).statusCode, 303);
  assert.ok(!people.get('acme')!.some((p) => p.id === 'p-new'));
  assert.deepEqual(store.events.map((e) => [e.organization, e.actorSub, e.kind, e.subject]), [
    ['acme', ADMIN_SUB, 'person_added', 'Nowa Osoba <nowa@acme.test>'],
    ['acme', ADMIN_SUB, 'role_granted', 'Nowa Osoba: di-release:viewer'],
    ['acme', ADMIN_SUB, 'role_revoked', 'Nowa Osoba: di-release:viewer'],
    ['acme', ADMIN_SUB, 'person_removed', 'Nowa Osoba <nowa@acme.test>'],
  ]);
  const log = await app.inject({ url: '/admin/o/acme/log', headers: { cookie: session } });
  assert.match(log.body, /role_granted/);
  assert.match(log.body, /Adm Test/);
});

test('AC-07: the last admin of the organization keeps di-admin:admin and stays in the organization', async () => {
  const { app, issuer, people } = setup();
  const { session } = await signIn(app, issuer);
  const csrf = csrfOf((await app.inject({ url: '/admin/o/acme/people', headers: { cookie: session } })).body);
  const revoke = await post(app, '/admin/o/acme/people/' + ADMIN_SUB + '/revoke', session!, { csrf, role: 'di-admin:admin' });
  assert.equal(revoke.statusCode, 409);
  assert.match(revoke.body, /last administrator/);
  assert.equal((await post(app, '/admin/o/acme/people/' + ADMIN_SUB + '/remove', session!, { csrf })).statusCode, 409);
  // With a second admin, the first may step down.
  assert.equal((await post(app, '/admin/o/acme/people/p-ola/grant', session!, { csrf, role: 'di-admin:admin' })).statusCode, 303);
  assert.equal((await post(app, '/admin/o/acme/people/' + ADMIN_SUB + '/revoke', session!, { csrf, role: 'di-admin:admin' })).statusCode, 303);
  assert.ok(!people.get('acme')!.find((p) => p.id === ADMIN_SUB)!.roles.includes('di-admin:admin'));
});

test('AC-08: agents of the organization: off, on, and the switch for all; another organization\'s agent is not there', async () => {
  const { app, issuer, agents, store } = setup();
  const { session } = await signIn(app, issuer);
  const page = await app.inject({ url: '/admin/o/acme/agents', headers: { cookie: session } });
  assert.match(page.body, /agent-tomasz-acme/);
  assert.doesNotMatch(page.body, /agent-x-globex/);
  const csrf = csrfOf(page.body);
  assert.equal((await post(app, '/admin/o/acme/agents/agent-tomasz-acme/disable', session!, { csrf })).statusCode, 303);
  assert.equal(agents.get('acme')![0]!.enabled, false);
  assert.equal((await post(app, '/admin/o/acme/agents/agent-tomasz-acme/enable', session!, { csrf })).statusCode, 303);
  assert.equal((await post(app, '/admin/o/acme/agents/agent-x-globex/disable', session!, { csrf })).statusCode, 404);
  assert.equal(agents.get('globex')![0]!.enabled, true);
  assert.equal((await post(app, '/admin/o/acme/agents/disable-all', session!, { csrf })).statusCode, 303);
  assert.equal(agents.get('acme')![0]!.enabled, false);
  assert.deepEqual(store.events.map((e) => e.kind), ['agent_disabled', 'agent_enabled', 'agents_all_disabled']);
});

test('AC-09: sign-out ends the session; a forged callback gets none', async () => {
  const { app, issuer } = setup();
  const forged = await app.inject({ url: '/admin/callback?code=x&state=y' });
  assert.equal(forged.statusCode, 400);
  const { session } = await signIn(app, issuer);
  const csrf = csrfOf((await app.inject({ url: '/admin/o/acme/people', headers: { cookie: session } })).body);
  const out = await post(app, '/admin/logout', session!, { csrf });
  assert.equal(out.statusCode, 303);
  assert.equal((await app.inject({ url: '/admin/o/acme/people', headers: { cookie: session } })).statusCode, 302);
});

// --- AC1b.1: invitations by link (docs/plan-admin-console-ac1b.md) ---

const JOIN_SUB = 'p-join';
const personToken = (sub = JOIN_SUB, organization: string[] = [], roles: string[] = []) =>
  token({ aud: ['di-admin'], azp: 'di-admin', sub, name: 'Zaproszona Osoba', organization, resource_access: { 'di-admin': { roles } } });

async function invite(app: App, session: string, roles: string[], org = 'acme') {
  // The form token of the session, from the admin's own organization's page (another one answers 404).
  const csrf = csrfOf((await app.inject({ url: '/admin/o/acme/invitations', headers: { cookie: session } })).body);
  const form = new URLSearchParams({ csrf });
  for (const r of roles) form.append('role', r);
  return app.inject({ method: 'POST', url: `/admin/o/${org}/invitations`, headers: { cookie: session, 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC }, payload: form.toString() });
}
const linkOf = (html: string) => new RegExp(`${PUBLIC}/admin/join/([\\w-]{40,})`).exec(html)?.[1] ?? '';

/** The invited person opens the link, signs in through the suite and comes back. */
async function join(app: App, issuer: ReturnType<typeof fakeIssuer>, link: string, as = personToken()) {
  const open = await app.inject({ url: `/admin/join/${link}` });
  if (open.statusCode !== 302) return open;
  issuer.state.next = as;
  const login = cookieOf(open.headers['set-cookie'], ADMIN_LOGIN_COOKIE) ?? '';
  return app.inject({ url: `/admin/callback?${issuer.approve(String(open.headers.location))}`, headers: { cookie: login } });
}

test('AC-10: an admin creates an invitation with product roles; the link shows once and only its hash is stored', async () => {
  const { app, issuer, store } = setup();
  const { session } = await signIn(app, issuer);
  const res = await invite(app, session!, ['di-release:viewer', 'di-release:editor']);
  assert.equal(res.statusCode, 200, res.body);
  const link = linkOf(res.body);
  assert.ok(link, 'the page shows the link');
  assert.ok(!JSON.stringify([...store.invitationsByHash.values()]).includes(link), 'the token itself is never stored');
  const list = await app.inject({ url: '/admin/o/acme/invitations', headers: { cookie: session } });
  assert.match(list.body, /di-release:editor, di-release:viewer/);
  assert.match(list.body, /open/);
  assert.ok(!list.body.includes(link), 'the list never shows the link again');
  assert.equal((await invite(app, session!, ['di-release:owner'])).statusCode, 400);
  assert.equal((await invite(app, session!, [])).statusCode, 400);
  assert.equal((await invite(app, session!, ['di-release:viewer'], 'globex')).statusCode, 404);
  assert.ok(store.events.some((e) => e.kind === 'invitation_created' && e.subject === 'di-release:editor, di-release:viewer'));
});

test('AC-11: the invited person signs in through the suite and joins with the roles; no console session for them', async () => {
  const { app, issuer, people, store } = setup();
  const { session } = await signIn(app, issuer);
  const link = linkOf((await invite(app, session!, ['di-release:viewer'])).body);
  const back = await join(app, issuer, link);
  assert.equal(back.statusCode, 200, back.body);
  assert.match(back.body, /You joined acme/);
  assert.equal(cookieOf(back.headers['set-cookie'], ADMIN_SESSION_COOKIE), undefined);
  assert.deepEqual(people.get('acme')!.find((p) => p.id === JOIN_SUB)?.roles, ['di-release:viewer']);
  const accepted = store.events.find((e) => e.kind === 'invitation_accepted');
  assert.equal(accepted?.actorSub, JOIN_SUB);
  assert.equal(accepted?.subject, 'Zaproszona Osoba: di-release:viewer');
});

test('AC-12: a link works once, not after it expired or was revoked, and an unknown one is not found', async () => {
  let clock = Date.now();
  const { app, issuer } = setup({ now: () => clock });
  const { session } = await signIn(app, issuer);
  const used = linkOf((await invite(app, session!, ['di-release:viewer'])).body);
  assert.equal((await join(app, issuer, used)).statusCode, 200);
  assert.equal((await join(app, issuer, used, personToken('p-new'))).statusCode, 410);

  const revoked = await invite(app, session!, ['di-release:viewer']);
  const id = /data-invitation="([^"]+)"/.exec((await app.inject({ url: '/admin/o/acme/invitations', headers: { cookie: session } })).body)?.[1];
  assert.ok(id);
  const csrf = csrfOf(revoked.body);
  assert.equal((await post(app, `/admin/o/acme/invitations/${id}/revoke`, session!, { csrf }, 'https://evil.example')).statusCode, 403);
  assert.equal((await post(app, `/admin/o/acme/invitations/${id}/revoke`, session!, { csrf })).statusCode, 303);
  assert.equal((await join(app, issuer, linkOf(revoked.body))).statusCode, 410);

  const late = linkOf((await invite(app, session!, ['di-release:viewer'])).body);
  clock += 8 * 24 * 3600 * 1000;
  assert.equal((await join(app, issuer, late)).statusCode, 410);
  assert.equal((await app.inject({ url: `/admin/join/${'x'.repeat(43)}` })).statusCode, 404);
});

test('AC-13: a member who joins again only gets the missing roles and loses none', async () => {
  const { app, issuer, people } = setup();
  const { session } = await signIn(app, issuer);
  const link = linkOf((await invite(app, session!, ['di-release:viewer'])).body);
  assert.equal((await join(app, issuer, link, personToken('p-ola', ['acme']))).statusCode, 200);
  assert.deepEqual(people.get('acme')!.find((p) => p.id === 'p-ola')?.roles.sort(), ['di-release:editor', 'di-release:viewer']);
});

test('AC-14: an agent cannot take an invitation, and the invitation stays open', async () => {
  const { app, issuer, people } = setup();
  const { session } = await signIn(app, issuer);
  const link = linkOf((await invite(app, session!, ['di-release:viewer'])).body);
  const agent = token({ aud: ['di-admin'], azp: 'agent-x-acme', sub: 'agent-sub', kind: 'agent', owner: ADMIN_SUB, organization: ['acme'] });
  const res = await join(app, issuer, link, agent);
  assert.equal(res.statusCode, 403, res.body);
  assert.equal(people.get('acme')!.some((p) => p.id === 'agent-sub'), false);
  assert.equal((await join(app, issuer, link)).statusCode, 200, 'still open for a person');
});

// --- AC1b.2: the organization's own OIDC provider (docs/plan-admin-console-ac1b.md) ---

test("AC-15: an admin sets the organization's own provider: the secret never shows again, and it is logged", async () => {
  const { app, issuer, store, providers } = setup();
  const { session } = await signIn(app, issuer);
  const empty = await app.inject({ url: '/admin/o/acme/sign-in', headers: { cookie: session } });
  assert.equal(empty.statusCode, 200);
  assert.match(empty.body, /No sign-in of your own yet/);
  assert.match(empty.body, /<option>acme\.test<\/option>/);
  assert.ok(empty.body.includes(`${ISSUER}/broker/org-acme/endpoint`), 'the redirect address to register at the provider');
  const csrf = csrfOf(empty.body);
  const form = { csrf, issuer: 'https://login.acme.example/realms/acme', clientId: 'suite', clientSecret: 'very-secret-value', domain: 'acme.test' };
  const set = await post(app, '/admin/o/acme/sign-in', session!, form);
  assert.equal(set.statusCode, 303, set.body);
  assert.equal(providers.get('acme')?.secret, 'very-secret-value');
  const shown = await app.inject({ url: '/admin/o/acme/sign-in', headers: { cookie: session } });
  assert.match(shown.body, /https:\/\/login\.acme\.example\/realms\/acme/);
  assert.match(shown.body, /type="password"/);
  assert.ok(!shown.body.includes('very-secret-value'), 'the secret is never shown');
  assert.ok(!JSON.stringify(store.events).includes('very-secret-value'), 'nor logged');
  assert.ok(store.events.some((e) => e.kind === 'provider_set' && e.subject === 'https://login.acme.example/realms/acme (acme.test)'));
  // An update without the secret keeps it.
  assert.equal((await post(app, '/admin/o/acme/sign-in', session!, { ...form, clientSecret: '', clientId: 'suite-2' })).statusCode, 303);
  assert.equal(providers.get('acme')?.secret, 'very-secret-value');
  assert.equal(providers.get('acme')?.clientId, 'suite-2');
});

test('AC-16: the provider form refuses a plain-http issuer, a domain that is not the organization\'s, and a first setup without the secret', async () => {
  const { app, issuer, providers } = setup();
  const { session } = await signIn(app, issuer);
  const csrf = csrfOf((await app.inject({ url: '/admin/o/acme/sign-in', headers: { cookie: session } })).body);
  const form = { csrf, issuer: 'https://login.acme.example', clientId: 'suite', clientSecret: 's', domain: 'acme.test' };
  assert.equal((await post(app, '/admin/o/acme/sign-in', session!, { ...form, issuer: 'http://login.acme.example' })).statusCode, 400);
  assert.equal((await post(app, '/admin/o/acme/sign-in', session!, { ...form, issuer: 'https://user:pw@login.acme.example' })).statusCode, 400);
  assert.equal((await post(app, '/admin/o/acme/sign-in', session!, { ...form, clientId: '' })).statusCode, 400);
  const wrong = await post(app, '/admin/o/acme/sign-in', session!, { ...form, domain: 'globex.test' });
  assert.equal(wrong.statusCode, 409);
  assert.match(wrong.body, /not one of the organization/);
  assert.equal((await post(app, '/admin/o/acme/sign-in', session!, { ...form, clientSecret: '' })).statusCode, 409);
  assert.equal(providers.size, 0);
});

// --- the organization's own SAML provider (docs/plan-saml.md) ---

test("AC-18: an admin sets a SAML provider from its metadata address; the page gives what to register at the provider", async () => {
  const { app, issuer, store, providers } = setup();
  const { session } = await signIn(app, issuer);
  const empty = await app.inject({ url: '/admin/o/acme/sign-in', headers: { cookie: session } });
  assert.match(empty.body, /SAML 2\.0 provider/);
  assert.ok(empty.body.includes(`${ISSUER}/broker/org-acme/endpoint/descriptor`), "the suite's service provider metadata");
  assert.ok(empty.body.includes(`${ISSUER}/broker/org-acme/endpoint`), 'the address the provider answers to');
  const csrf = csrfOf(empty.body);
  const form = { csrf, kind: 'saml', metadataUrl: 'https://idp.acme.example/saml/metadata', domain: 'acme.test' };
  const set = await post(app, '/admin/o/acme/sign-in', session!, form);
  assert.equal(set.statusCode, 303, set.body);
  assert.equal(providers.get('acme')?.kind, 'saml');
  const shown = await app.inject({ url: '/admin/o/acme/sign-in', headers: { cookie: session } });
  assert.match(shown.body, /sign in through SAML at <code>https:\/\/idp\.acme\.example\/saml<\/code>/);
  assert.ok(store.events.some((e) => e.kind === 'provider_set' && e.subject === 'SAML https://idp.acme.example/saml/metadata (acme.test)'));
  // Back to OIDC replaces it (a secret is needed again).
  const oidc = { csrf, issuer: 'https://login.acme.example', clientId: 'suite', clientSecret: 's', domain: 'acme.test' };
  assert.equal((await post(app, '/admin/o/acme/sign-in', session!, oidc)).statusCode, 303);
  assert.equal(providers.get('acme')?.kind, 'oidc');
});

test('AC-19: the SAML form refuses a plain-http or user-in-address metadata URL, another domain and metadata without a certificate', async () => {
  const { app, issuer, providers } = setup();
  const { session } = await signIn(app, issuer);
  const csrf = csrfOf((await app.inject({ url: '/admin/o/acme/sign-in', headers: { cookie: session } })).body);
  const form = { csrf, kind: 'saml', metadataUrl: 'https://idp.acme.example/saml/metadata', domain: 'acme.test' };
  assert.equal((await post(app, '/admin/o/acme/sign-in', session!, { ...form, metadataUrl: 'http://idp.acme.example/md' })).statusCode, 400);
  assert.equal((await post(app, '/admin/o/acme/sign-in', session!, { ...form, metadataUrl: 'https://u:p@idp.acme.example/md' })).statusCode, 400);
  assert.equal((await post(app, '/admin/o/acme/sign-in', session!, { ...form, domain: 'globex.test' })).statusCode, 409);
  const nocert = await post(app, '/admin/o/acme/sign-in', session!, { ...form, metadataUrl: 'https://idp.acme.example/no-cert' });
  assert.equal(nocert.statusCode, 409);
  assert.match(nocert.body, /signing certificate/);
  assert.equal(providers.size, 0);
});

test('AC-17: removing the provider is logged; another organization is not there; changes need the form token', async () => {
  const { app, issuer, store, providers } = setup();
  const { session } = await signIn(app, issuer);
  const csrf = csrfOf((await app.inject({ url: '/admin/o/acme/sign-in', headers: { cookie: session } })).body);
  await post(app, '/admin/o/acme/sign-in', session!, { csrf, issuer: 'https://login.acme.example', clientId: 'suite', clientSecret: 's', domain: 'acme.test' });
  assert.equal((await post(app, '/admin/o/acme/sign-in/remove', session!, { csrf: 'forged' })).statusCode, 403);
  assert.equal((await post(app, '/admin/o/globex/sign-in/remove', session!, { csrf })).statusCode, 404);
  assert.equal((await app.inject({ url: '/admin/o/globex/sign-in', headers: { cookie: session } })).statusCode, 404);
  assert.equal((await post(app, '/admin/o/acme/sign-in/remove', session!, { csrf })).statusCode, 303);
  assert.equal(providers.size, 0);
  assert.ok(store.events.some((e) => e.kind === 'provider_removed'));
});

// --- AC2 step 1: the suite's applications (docs/plan-admin-console-ac2.md) ---

test("AC-30: the Applications page is for an admin of the organization only; another organization's answers 404", async () => {
  const { app, issuer } = setup();
  const anonymous = await app.inject({ url: '/admin/o/acme/apps' });
  assert.equal(anonymous.statusCode, 302);
  assert.equal(anonymous.headers.location, '/admin/login');
  const { session } = await signIn(app, issuer);
  assert.equal((await app.inject({ url: '/admin/o/acme/apps', headers: { cookie: session } })).statusCode, 200);
  assert.equal((await app.inject({ url: '/admin/o/globex/apps', headers: { cookie: session } })).statusCode, 404);
  // A member without di-admin:admin has the start page, not this one; an agent even with that role gets no session.
  issuer.state.next = adminToken(['viewer']);
  const member = await signIn(app, issuer);
  assert.equal((await app.inject({ url: '/admin/o/acme/apps', headers: { cookie: member.session! } })).statusCode, 403);
  issuer.state.next = token({ aud: ['di-admin'], azp: 'agent-x-acme', sub: 'agent-sub', kind: 'agent', owner: ADMIN_SUB, organization: ['acme'], resource_access: { 'di-admin': { roles: ['admin'] } } });
  const agent = await signIn(app, issuer);
  assert.equal(agent.back.statusCode, 403);
  assert.equal(agent.session, undefined);
});

test('AC-31: one card per product of suite.json (not DI Identity) with role counts of this organization only; nothing is written', async () => {
  const { app, issuer, store } = setup();
  const { session } = await signIn(app, issuer);
  const res = await app.inject({ url: '/admin/o/acme/apps', headers: { cookie: session } });
  assert.equal(res.statusCode, 200);
  assert.match(plain(res.body), /<a class="dis-snav is-active" aria-current="page" href="\/admin\/o\/acme\/apps"><span class="dis-snav__label">Applications<\/span><\/a>/);
  assert.match(String(res.headers['content-security-policy']), /default-src 'none'/);
  assert.doesNotMatch(res.body, /<script/i);
  const cards = [...res.body.matchAll(/<section class="app" data-app="([^"]+)" data-on="true">/g)].map((m) => m[1]);
  assert.deepEqual(cards, loadSuite().clients.map((c) => c.clientId).filter((c) => c !== 'di-identity'));
  assert.doesNotMatch(res.body, /data-app="di-identity"/);
  const card = (id: string) => new RegExp(`data-app="${id}"[^>]*>([\\s\\S]*?)</section>`).exec(res.body)?.[1] ?? '';
  const release = card('di-release');
  assert.match(release, /<h2>DI Release <span class="muted">di-release<\/span><\/h2>/);
  assert.match(release, /ShipScope: deployments/);
  // Ola (acme) is an editor; the agent of acme is a viewer; globex's person and agent are not counted.
  assert.match(release, /<span class="role">viewer<\/span><\/td><td>0<\/td><td>1<\/td>/);
  assert.match(release, /<span class="role">editor<\/span><\/td><td>1<\/td><td>0<\/td>/);
  assert.match(release, /1 person and 1 agent of acme have a role here\./);
  assert.match(card('di-admin'), /<span class="role">admin<\/span><\/td><td>1<\/td><td>0<\/td>/);
  assert.match(card('di-admin'), /This console\./);
  assert.match(card('sprintdeck'), /0 people and 0 agents of acme have a role here\./);
  // Every application is on in an organization that chose nothing; the only forms are signing out and turning one off
  // (not the console itself), and showing the page writes nothing to the change log.
  assert.deepEqual([...res.body.matchAll(/<form[^>]*action="([^"]+)"/g)].map((m) => m[1]),
    ['/admin/logout', ...cards.filter((c) => c !== 'di-admin').map((c) => `/admin/o/acme/apps/${c}/turn-off`)]);
  assert.match(card('di-admin'), /On<\/span><\/span> <span class="muted">always/);
  assert.deepEqual(store.events, []);
  assert.match(res.body, /Signing secrets, tokens and the state of each application's connections .* are managed in the application itself/);
});

test('AC-32: service connections through DI Identity and the public clients show in plain words', async () => {
  const { app, issuer } = setup();
  const { session } = await signIn(app, issuer);
  const body = (await app.inject({ url: '/admin/o/acme/apps', headers: { cookie: session } })).body;
  const card = (id: string) => new RegExp(`data-app="${id}"[^>]*>([\\s\\S]*?)</section>`).exec(body)?.[1] ?? '';
  assert.match(card('di-channels'), /<li>DI Channels can read from DI Identity \(role <code>people-reader<\/code>\): DI Channels finds the suite person behind a Slack user by e-mail\.<\/li>/);
  assert.match(card('di-release'), /<h3>Connections through DI Identity<\/h3><p class="muted">None\.<\/p>/);
  assert.match(card('di-decision'), /<h3>Also signs in through<\/h3><ul><li>DI Decision MCP <span class="muted">di-decision-mcp<\/span> — Lets Claude Code use DI Decision/);
  assert.match(card('di-decision'), /<li>DI Agent Factory CLI <span class="muted">di-agent-factory-cli<\/span> — Signs a person in to the tf command/);
  assert.doesNotMatch(body, /data-app="di-decision-mcp"/, 'a public client is not a product of its own');
});

test('AC-33: "Open settings" links only to https addresses (http on localhost) from configuration, never from the request', async () => {
  const applications = suiteApplications(loadSuite(), {
    APP_URL_DI_RELEASE: 'https://shipscope.example.com/',
    APP_URL_DI_RELEASE_CONTROL: 'http://flags.example.com',
    APP_URL_DI_DEFINITION: 'http://localhost:4317',
    APP_URL_DI_DECISION: 'https://pdi.example.com',
    APP_URL_SPRINTDECK: 'javascript:alert(1)',
  });
  const { app, issuer } = setup({ applications });
  const { session } = await signIn(app, issuer);
  const res = await app.inject({ url: '/admin/o/acme/apps?url=https://evil.example', headers: { cookie: session, host: 'evil.example', 'x-forwarded-host': 'evil.example' } });
  assert.doesNotMatch(res.body, /evil/);
  const card = (id: string) => new RegExp(`data-app="${id}"[^>]*>([\\s\\S]*?)</section>`).exec(res.body)?.[1] ?? '';
  assert.match(card('di-release'), /<a href="https:\/\/shipscope\.example\.com\/" rel="noopener noreferrer">Open settings<\/a>/);
  assert.match(card('di-release'), /open the workspace, then Settings/);
  assert.match(card('di-definition'), /<a href="http:\/\/localhost:4317\/#\/settings"/);
  assert.match(card('di-release-control'), /Address not configured \(APP_URL_DI_RELEASE_CONTROL\)\./);
  assert.match(card('sprintdeck'), /Address not configured \(APP_URL_SPRINTDECK\)\./);
  assert.doesNotMatch(res.body, /javascript:/);
  assert.match(card('di-decision'), /has its own address \(DECIDE_DOMAIN in di-deploy\)/);
  assert.doesNotMatch(card('di-decision'), /<a /, 'pdi has no settings address to link to');
  assert.match(card('di-channels'), /no settings page/);
  assert.equal([...res.body.matchAll(/>Open settings</g)].length, 2);
});

test('AC-34: names, descriptions and connections from the file are escaped', async () => {
  const hostile = '<img src=x onerror=alert(1)>"\'&';
  const applications: Application[] = [{
    clientId: 'x-app', name: hostile, description: hostile, roles: ['viewer'], alsoVia: [{ clientId: 'x-mcp', name: hostile, description: hostile }],
    settings: { kind: 'link', url: 'https://x.example/"><script>', note: hostile }, url: 'https://x.example/"><script>',
    reads: [{ client: 'x-app', clientName: hostile, target: 'di-identity', targetName: 'DI Identity', role: 'people-reader', why: hostile }], readBy: [],
  }];
  const { app, issuer } = setup({ applications });
  const { session } = await signIn(app, issuer);
  const body = (await app.inject({ url: '/admin/o/acme/apps', headers: { cookie: session } })).body;
  assert.doesNotMatch(body, /<img src=x|<script|"><script/);
  assert.match(body, /&lt;img src=x onerror=alert\(1\)&gt;&quot;&#39;&amp;/);
});

// --- Connections step 1: the tools each application connects to (docs/plan-admin-console-connections.md) ---

const toolOf = (body: string, id: string) => new RegExp(`id="tool-${id}" data-tool="${id}">([\\s\\S]*?)</section>`).exec(body)?.[1] ?? '';
/** A page without its inline icons, so a state reads as its pill: `<span class="dis-pill dis-pill--ok"><span>On</span></span>`. */
const plain = (body: string) => body.replace(/<svg[\s\S]*?<\/svg>/g, '');
const rowOf = (body: string, key: string) => new RegExp(`<tr data-use="${key}">([\\s\\S]*?)</tr>`).exec(plain(body))?.[1] ?? '';

test("AC-35: the Connections page is for an admin of the organization only; another organization's answers 404", async () => {
  const { app, issuer } = setup();
  const anonymous = await app.inject({ url: '/admin/o/acme/connections' });
  assert.equal(anonymous.statusCode, 302);
  assert.equal(anonymous.headers.location, '/admin/login');
  const { session } = await signIn(app, issuer);
  const res = await app.inject({ url: '/admin/o/acme/connections', headers: { cookie: session } });
  assert.equal(res.statusCode, 200);
  assert.match(plain(res.body), /<a class="dis-snav" href="\/admin\/o\/acme\/apps"><span class="dis-snav__label">Applications<\/span><\/a><a class="dis-snav is-active" aria-current="page" href="\/admin\/o\/acme\/connections"><span class="dis-snav__label">Connections<\/span><\/a><a class="dis-snav" href="\/admin\/o\/acme\/operating-model"><span class="dis-snav__label">Operating model<\/span><\/a><a class="dis-snav" href="\/admin\/o\/acme\/channels"><span class="dis-snav__label">Channels<\/span><\/a><\/nav><div class="dis-sidebar__rule"><\/div><nav class="dis-sidebar__group" aria-label="Log"><a class="dis-snav" href="\/admin\/o\/acme\/log">/);
  assert.equal((await app.inject({ url: '/admin/o/globex/connections', headers: { cookie: session } })).statusCode, 404);
  issuer.state.next = adminToken(['viewer']);
  const member = await signIn(app, issuer);
  assert.equal((await app.inject({ url: '/admin/o/acme/connections', headers: { cookie: member.session! } })).statusCode, 403);
  issuer.state.next = token({ aud: ['di-admin'], azp: 'agent-x-acme', sub: 'agent-sub', kind: 'agent', owner: ADMIN_SUB, organization: ['acme'], resource_access: { 'di-admin': { roles: ['admin'] } } });
  const agent = await signIn(app, issuer);
  assert.equal(agent.back.statusCode, 403);
  assert.equal(agent.session, undefined);
});

test('AC-36: every tool of the catalogue with its applications, Miro "Not available", every state not reported yet; read only', async () => {
  const { app, issuer, store } = setup();
  const { session } = await signIn(app, issuer);
  const res = await app.inject({ url: '/admin/o/acme/connections', headers: { cookie: session } });
  assert.doesNotMatch(res.body, /<script/i);
  assert.match(String(res.headers['content-security-policy']), /default-src 'none'/);
  const tools = [...res.body.matchAll(/<section class="app tool" id="tool-([^"]+)" data-tool="\1">/g)].map((m) => m[1]);
  assert.deepEqual(tools, ['github', 'jira', 'confluence', 'figma', 'openapi', 'slack', 'miro']);
  assert.deepEqual([...toolOf(res.body, 'github').matchAll(/data-use="([^"]+)"/g)].map((m) => m[1]), ['di-release:github', 'di-decision:github', 'di-agent-factory:github']);
  assert.deepEqual([...toolOf(res.body, 'jira').matchAll(/data-use="([^"]+)"/g)].map((m) => m[1]), ['di-release:jira', 'di-definition:jira']);
  assert.match(toolOf(res.body, 'slack'), /data-use="di-channels:slack"/);
  assert.match(toolOf(res.body, 'miro'), /<h2>Miro <span class="muted">Not available<\/span><\/h2>/);
  assert.match(toolOf(res.body, 'miro'), /No application of the suite reads Miro yet\./);
  const rows = [...res.body.matchAll(/<tr data-use=/g)].length;
  assert.equal(rows, TOOLS.reduce((n, t) => n + t.uses.length, 0));
  assert.equal([...res.body.matchAll(/State not reported yet/g)].length, rows);
  assert.match(res.body, /Each application owns its connections to external tools and works on its own, also outside the suite\. Connecting Jira in DI Release does not connect it in DI Definition\./);
  assert.match(res.body, /Access is read-only except where a row says otherwise\./);
  assert.match(rowOf(res.body, 'di-release:github'), /GitHub App installed per workspace, read-only tokens<\/span><\/td><td>Read-only<\/td>/);
  // Read only: the only form is signing out, and nothing goes to the change log.
  assert.deepEqual([...res.body.matchAll(/<form[^>]*action="([^"]+)"/g)].map((m) => m[1]), ['/admin/logout']);
  assert.deepEqual(store.events, []);
});

test('AC-37: the write exceptions and the tools connected several times are derived from the catalogue', async () => {
  const { app, issuer } = setup();
  const { session } = await signIn(app, issuer);
  const body = (await app.inject({ url: '/admin/o/acme/connections', headers: { cookie: session } })).body;
  assert.match(body, /<section class="card" data-summary="several:jira"><h2>Jira connected twice<\/h2>\s*<p>DI Release and DI Definition each hold their own connection: 2 consents to renew and 2 places to revoke\.<\/p>/);
  assert.match(body, /data-summary="several:github"><h2>GitHub connected 3 times<\/h2>/);
  assert.doesNotMatch(body, /data-summary="several:(confluence|figma|openapi|slack|miro)"/);
  assert.match(body, /<h2>Access: read-only, 3 exceptions<\/h2><ul><li>DI Decision on GitHub: starts GitHub Actions runs\.<\/li><li>DI Agent Factory on GitHub: pushes branches and opens pull requests\.<\/li><li>DI Channels on Slack: posts messages\.<\/li><\/ul>/);
  assert.match(rowOf(body, 'di-channels:slack'), /<strong class="error">Read and write<\/strong>/);
  assert.match(body, /<h2>Not available: Miro<\/h2>/);
  // Another catalogue: one tool, one reading application, nothing connected twice, no exception.
  const other = setup({ connections: suiteConnections({}, [{ id: 'jira', name: 'Jira', uses: [{ app: 'di-release', appName: 'DI Release', purpose: 'p', how: 'h', access: 'read' }] }]) });
  const { session: s2 } = await signIn(other.app, other.issuer);
  const small = (await other.app.inject({ url: '/admin/o/acme/connections', headers: { cookie: s2 } })).body;
  assert.doesNotMatch(small, /connected twice|data-summary="several|Not available|Read and write/);
  assert.match(small, /<h2>Access: read-only, 0 exceptions<\/h2><p>Every one of the 1 connection only reads\.<\/p>/);
  assert.doesNotMatch(small, /Connecting Jira in/);
});

test('AC-38: "Manage in …" links only to https addresses (http on localhost) from configuration, never from the request', async () => {
  const connections = suiteConnections({
    APP_URL_DI_RELEASE: 'https://shipscope.example.com/',
    APP_URL_DI_DEFINITION: 'http://definition.example.com',
    APP_URL_DI_DECISION: 'https://pdi.example.com',
    APP_URL_DI_CHANNELS: 'https://channels.example.com',
  });
  const { app, issuer } = setup({ connections });
  const { session } = await signIn(app, issuer);
  const res = await app.inject({ url: '/admin/o/acme/connections?url=https://evil.example', headers: { cookie: session, host: 'evil.example', 'x-forwarded-host': 'evil.example' } });
  assert.doesNotMatch(res.body, /evil/);
  assert.match(rowOf(res.body, 'di-release:github'), /<a href="https:\/\/shipscope\.example\.com\/" rel="noopener noreferrer">Manage in DI Release<\/a> <span class="muted">Open the workspace, then Settings → GitHub<\/span>/);
  assert.match(rowOf(res.body, 'di-release:jira'), /Manage in DI Release<\/a> <span class="muted">Open the workspace, then Settings → Jira<\/span>/);
  assert.match(rowOf(res.body, 'di-definition:jira'), /Address not configured \(APP_URL_DI_DEFINITION\)\./);
  assert.match(rowOf(res.body, 'di-decision:github'), /has its own address \(DECIDE_DOMAIN in di-deploy\)/);
  assert.match(rowOf(res.body, 'di-channels:slack'), /no settings page/);
  assert.match(rowOf(res.body, 'di-agent-factory:github'), /DI Agent Factory has no web app: it is set up in each repository&#39;s CI/);
  for (const key of ['di-decision:github', 'di-channels:slack', 'di-agent-factory:github', 'di-definition:jira']) assert.doesNotMatch(rowOf(res.body, key), /<a /, key);
  assert.equal([...res.body.matchAll(/>Manage in /g)].length, 2);
  const local = setup({ connections: suiteConnections({ APP_URL_DI_DEFINITION: 'http://localhost:4317' }) });
  const { session: s2 } = await signIn(local.app, local.issuer);
  const body = (await local.app.inject({ url: '/admin/o/acme/connections', headers: { cookie: s2 } })).body;
  assert.match(rowOf(body, 'di-definition:figma'), /<a href="http:\/\/localhost:4317\/#\/settings" rel="noopener noreferrer">Manage in DI Definition<\/a>/);
});

test('AC-39: names and texts of the catalogue are escaped', async () => {
  const hostile = '<img src=x onerror=alert(1)>"\'&';
  const connections: ToolView[] = [
    { id: 'x"><b', name: hostile, uses: [
      { app: 'a', appName: hostile, purpose: hostile, how: hostile, access: 'write', writes: hostile, where: hostile, manage: { kind: 'link', url: 'https://x.example/"><script>', note: hostile } },
      { app: 'b', appName: hostile, purpose: hostile, how: hostile, access: 'read', manage: { kind: 'none', note: hostile } },
    ] },
    { id: 'm', name: hostile, uses: [] },
  ];
  const { app, issuer } = setup({ connections });
  const { session } = await signIn(app, issuer);
  const body = (await app.inject({ url: '/admin/o/acme/connections', headers: { cookie: session } })).body;
  assert.doesNotMatch(body, /<img src=x|<script|data-tool="x"><b|data-connected="x"><b/);
  assert.match(body, /data-tool="x&quot;&gt;&lt;b"/);
  assert.match(body, /&lt;img src=x onerror=alert\(1\)&gt;&quot;&#39;&amp;/);
});

// --- Connections step 1b: the state each application reports in its signed summary ---

const RELEASE_SECRET = 'release-connections-secret-0123456789abcdef';
const DEFINITION_SECRET = 'definition-connections-secret-0123456789abcdef';
const fakeApps: FakeApp[] = [];
after(async () => {
  await Promise.all(fakeApps.map((s) => s.close()));
});

/** DI Release and DI Definition answering on 127.0.0.1, configured as the server configures them (APP_URL_… and CONNECTIONS_SECRET_…). */
async function reportingSetup(release: Parameters<typeof fakeApp>[1], definition: Parameters<typeof fakeApp>[1], extraEnv: NodeJS.ProcessEnv = {}) {
  const r = await fakeApp(RELEASE_SECRET, release);
  const d = await fakeApp(DEFINITION_SECRET, definition);
  fakeApps.push(r, d);
  const env = {
    APP_URL_DI_RELEASE: r.base, CONNECTIONS_SECRET_DI_RELEASE: RELEASE_SECRET,
    APP_URL_DI_DEFINITION: d.base, CONNECTIONS_SECRET_DI_DEFINITION: DEFINITION_SECRET,
    ...extraEnv,
  };
  const connections = suiteConnections(env);
  const logs: string[] = [];
  const connectionStates = applicationConnectionStates({ tools: connections, apps: reportingApps(connections, env).apps, timeoutMs: 200, log: (m, f) => logs.push(JSON.stringify([m, f])) });
  const ctx = setup({ connections, connectionStates });
  const { session } = await signIn(ctx.app, ctx.issuer);
  const load = async () => (await ctx.app.inject({ url: '/admin/o/acme/connections', headers: { cookie: session! } })).body;
  return { release: r, definition: d, load, logs };
}

test('AC-40: the State column shows what each application reports, per row; the attention card counts errors and expiries', async () => {
  const fetched = new Date(Date.now() - 4 * 60_000).toISOString().slice(0, 19) + 'Z';
  const { load, release, definition } = await reportingSetup(
    (org) => ({ kind: 'json', body: summary('di-release', org, [
      { tool: 'github', state: 'connected', scope: { count: 12, unit: 'repositories' }, connected_by: 'Marek', last_fetch_at: fetched, places: 2 },
      { tool: 'jira', state: 'error', scope: { count: 1, unit: 'boards' }, connected_by: 'Anna', error: 'Atlassian answered 401' },
    ]) }),
    (org) => ({ kind: 'json', body: summary('di-definition', org, [{ tool: 'jira', state: 'expired' }, { tool: 'figma', state: 'not_connected' }]) }),
  );
  const body = await load();
  assert.match(rowOf(body, 'di-release:github'), /<span class="dis-pill dis-pill--ok" data-state="connected"><span>Connected<\/span><\/span><br><span class="muted">12 repositories · connected by Marek · last fetch <time datetime="[^"]+">4 min ago<\/time> · set up in 2 places<\/span>/);
  assert.match(rowOf(body, 'di-release:jira'), /<span class="dis-pill dis-pill--problem" data-state="error"><span>Error<\/span><\/span> <span class="error">Atlassian answered 401<\/span><br><span class="muted">1 board · connected by Anna<\/span>/);
  assert.match(rowOf(body, 'di-definition:jira'), /data-state="expired"><span>Expired<\/span><\/span> <span class="error">The consent expired or was revoked\.<\/span>/);
  assert.match(rowOf(body, 'di-definition:figma'), /<span class="dis-pill dis-pill--neutral" data-state="not_connected"><span>Not connected<\/span><\/span>/);
  assert.match(rowOf(body, 'di-definition:confluence'), /Not reported by the application/);
  for (const key of ['di-decision:github', 'di-agent-factory:github', 'di-channels:slack']) assert.match(rowOf(body, key), /State not reported yet/, key);
  assert.match(body, /<section class="card" data-summary="attention"><h2>2 connections need attention<\/h2><ul><li>DI Release on Jira: error\.<\/li><li>DI Definition on Jira: expired\.<\/li><\/ul><\/section>/);
  // The secrets never reach the page; the request went only to the configured addresses.
  assert.doesNotMatch(body, new RegExp(`${RELEASE_SECRET}|${DEFINITION_SECRET}|v1=`));
  assert.equal(release.requests[0]?.url, '/api/suite/connections?organization=acme');
  assert.equal(definition.requests.length, 1);
  // A reload within 60 s asks nobody again.
  await load();
  assert.equal(release.requests.length, 1);
  assert.equal(definition.requests.length, 1);
});

test('AC-41: names and errors reported by an application are escaped', async () => {
  const hostile = '<img src=x onerror=alert(1)>"\'&';
  const { load } = await reportingSetup(
    (org) => ({ kind: 'json', body: summary('di-release', org, [{ tool: 'github', state: 'error', connected_by: hostile, error: hostile }, { tool: 'jira', state: 'expired', error: hostile }]) }),
    (org) => ({ kind: 'json', body: summary('di-definition', org, []) }),
  );
  const body = await load();
  assert.doesNotMatch(body, /<img src=x/);
  assert.match(rowOf(body, 'di-release:github'), /<span>Error<\/span><\/span> <span class="error">&lt;img src=x onerror=alert\(1\)&gt;&quot;&#39;&amp;<\/span><br><span class="muted">connected by &lt;img src=x onerror=alert\(1\)&gt;&quot;&#39;&amp;<\/span>/);
  assert.match(rowOf(body, 'di-release:jira'), /revoked \(&lt;img src=x/);
});

test('AC-42: when every application fails the page still renders, each row with a short reason and never the answer', async () => {
  const { load, logs } = await reportingSetup(
    () => ({ kind: 'json', status: 500, body: { detail: '<b>INTERNAL-DETAIL</b>' } }),
    () => ({ kind: 'slow', ms: 1000 }),
  );
  const body = await load();
  assert.match(body, /<h1>Connections<\/h1>/);
  assert.match(rowOf(body, 'di-release:github'), /<span class="dis-pill dis-pill--neutral"><span>State unknown<\/span><\/span> <span class="muted">HTTP 500<\/span>/);
  for (const tool of ['jira', 'confluence', 'figma', 'openapi']) assert.match(rowOf(body, `di-definition:${tool}`), /State unknown<\/span><\/span> <span class="muted">no answer in time/, tool);
  assert.doesNotMatch(body, /INTERNAL-DETAIL|data-summary="attention"/);
  assert.doesNotMatch(logs.join(''), new RegExp(`${RELEASE_SECRET}|${DEFINITION_SECRET}|v1=|INTERNAL-DETAIL`));
  // An application that does not have the route (no secret on its side) and one refusing the signature.
  const other = await reportingSetup(
    () => ({ kind: 'json', status: 404, body: {} }),
    () => ({ kind: 'json', body: {} }),
    { CONNECTIONS_SECRET_DI_DEFINITION: 'another-secret-than-the-application-has-0123' },
  );
  const page2 = await other.load();
  assert.match(rowOf(page2, 'di-release:github'), /State unknown<\/span><\/span> <span class="muted">the application does not report it/);
  assert.match(rowOf(page2, 'di-definition:figma'), /State unknown<\/span><\/span> <span class="muted">signature refused/);
});

test('AC-43: applications without an address or a secret are not asked; the page says the state is not reported', async () => {
  const r = await fakeApp(RELEASE_SECRET, () => ({ kind: 'json', body: {} }));
  fakeApps.push(r);
  const env = { APP_URL_DI_RELEASE: r.base, APP_URL_DI_DEFINITION: 'https://definition.example.com', CONNECTIONS_SECRET_DI_CHANNELS: DEFINITION_SECRET };
  const connections = suiteConnections(env);
  const ctx = setup({ connections, connectionStates: applicationConnectionStates({ tools: connections, apps: reportingApps(connections, env).apps }) });
  const { session } = await signIn(ctx.app, ctx.issuer);
  const body = (await ctx.app.inject({ url: '/admin/o/acme/connections', headers: { cookie: session! } })).body;
  assert.equal(r.requests.length, 0);
  assert.equal([...body.matchAll(/State not reported yet/g)].length, TOOLS.reduce((n, t) => n + t.uses.length, 0));
  // A source that throws still leaves a page.
  const broken = setup({ connectionStates: async () => { throw new Error('boom'); } });
  const s2 = (await signIn(broken.app, broken.issuer)).session!;
  const res = await broken.app.inject({ url: '/admin/o/acme/connections', headers: { cookie: s2 } });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /State not reported yet/);
});

test('AC-44: DI Decision and DI Channels report like the others once they have an address and a secret', async () => {
  const decisionSecret = 'decision-connections-secret-0123456789abcdef';
  const channelsSecret = 'channels-connections-secret-0123456789abcdef';
  const p = await fakeApp(decisionSecret, (org) => ({ kind: 'json', body: summary('di-decision', org, [
    { tool: 'github', state: 'expired', scope: { count: 1, unit: 'repositories' }, error: 'GitHub no longer accepts PDI_GITHUB_TOKEN: set a new token.' },
  ]) }));
  const c = await fakeApp(channelsSecret, (org) => ({ kind: 'json', body: summary('di-channels', org, [{ tool: 'slack', state: 'connected', scope: { count: 3, unit: 'channels' } }]) }));
  fakeApps.push(p, c);
  const env = { APP_URL_DI_DECISION: p.base, CONNECTIONS_SECRET_DI_DECISION: decisionSecret, APP_URL_DI_CHANNELS: c.base, CONNECTIONS_SECRET_DI_CHANNELS: channelsSecret };
  const connections = suiteConnections(env);
  assert.deepEqual(reportingApps(connections, env).apps.map((a) => a.app).sort(), ['di-channels', 'di-decision']);
  const ctx = setup({ connections, connectionStates: applicationConnectionStates({ tools: connections, apps: reportingApps(connections, env).apps, timeoutMs: 500 }) });
  const { session } = await signIn(ctx.app, ctx.issuer);
  const body = (await ctx.app.inject({ url: '/admin/o/acme/connections', headers: { cookie: session! } })).body;
  assert.match(rowOf(body, 'di-decision:github'), /data-state="expired"><span>Expired<\/span><\/span> <span class="error">The consent expired or was revoked \(GitHub no longer accepts PDI_GITHUB_TOKEN: set a new token\.\)\.<\/span><br><span class="muted">1 repository<\/span>/);
  assert.match(rowOf(body, 'di-channels:slack'), /data-state="connected"><span>Connected<\/span><\/span><br><span class="muted">3 channels<\/span>/);
  // Their places to change it stay text: neither has a settings page to link to.
  assert.doesNotMatch(rowOf(body, 'di-decision:github'), /Manage in DI Decision/);
  assert.equal(p.requests[0]?.url, '/api/suite/connections?organization=acme');
  assert.equal(c.requests.length, 1);
});

// --- Packages (docs/plan-admin-console-packages.md): applications on or off per organization ---

const appsCsrf = async (app: App, session: string) => csrfOf((await app.inject({ url: '/admin/o/acme/apps', headers: { cookie: session } })).body);

test('AP-01: the packages show on the Applications page with what the organization has on, and members outside the console', async () => {
  const { app, issuer, store } = setup();
  const { session } = await signIn(app, issuer);
  store.off.add('acme\nsprintdeck');
  store.off.add('acme\ndi-release-control');
  const res = await app.inject({ url: '/admin/o/acme/apps', headers: { cookie: session } });
  const pkg = (name: string) => new RegExp(`data-package="${name}">([\\s\\S]*?)</section>`).exec(plain(res.body))?.[1] ?? '';
  assert.match(pkg('Release'), /<h2>Release <span class="dis-pill dis-pill--waiting"><span>1 off<\/span><\/span><\/h2><p>DI Release <span class="dis-pill dis-pill--ok"><span>on<\/span><\/span>, DI Release Control <span class="dis-pill dis-pill--neutral"><span>off<\/span><\/span><\/p>/);
  assert.match(pkg('Definition'), /complete/);
  assert.match(pkg('Agentic delivery'), /DI Decision <span class="dis-pill dis-pill--ok"><span>on<\/span><\/span>, DI Agent Factory <span class="muted">\(runs in each repository&#39;s CI\)<\/span>, DI Team <span class="muted">\(planned\)<\/span>/);
  assert.match(res.body, /data-app="sprintdeck" data-on="false">[\s\S]*?Off<\/span><\/span> <form class="inline" method="post" action="\/admin\/o\/acme\/apps\/sprintdeck\/turn-on">/);
  assert.match(res.body, /data-app="di-channels" data-on="true">[\s\S]*?Needs DI Definition or DI Decision on\./);
});

test('AP-02: turning off and on again is logged; a dependency or a role holder left in the organization refuses it', async () => {
  const { app, issuer, store } = setup();
  const { session } = await signIn(app, issuer);
  const csrf = await appsCsrf(app, session!);
  const turn = (id: string, action: 'turn-on' | 'turn-off', form: Record<string, string> = { csrf }) => post(app, `/admin/o/acme/apps/${id}/${action}`, session!, form);

  assert.equal((await turn('di-definition', 'turn-off')).statusCode, 303, 'DI Channels still has DI Decision');
  const stranded = await turn('di-decision', 'turn-off');
  assert.equal(stranded.statusCode, 409);
  assert.match(stranded.body, /DI Channels would be left without DI Decision: turn it off first\./);
  assert.equal((await turn('di-channels', 'turn-off')).statusCode, 303);
  const held = await turn('di-decision', 'turn-off');
  assert.equal(held.statusCode, 409);
  assert.match(held.body, /1 agent of this organization still hold a role in DI Decision/);
  const release = await turn('di-release', 'turn-off');
  assert.match(release.body, /1 person and 1 agent of this organization still hold a role in DI Release/);
  const self = await turn('di-admin', 'turn-off');
  assert.equal(self.statusCode, 409);
  assert.match(self.body, /is this console; it cannot be turned off/);
  assert.equal((await turn('di-identity', 'turn-off')).statusCode, 404);
  assert.equal((await turn('nope', 'turn-off')).statusCode, 404);
  assert.equal((await turn('di-channels', 'turn-off', { csrf: 'x' })).statusCode, 403, 'the form token is checked');
  assert.equal((await turn('di-channels', 'turn-on')).statusCode, 303);
  assert.deepEqual(await store.appsOff('acme'), ['di-definition']);
  assert.deepEqual(await store.appsOff('globex'), []);
  assert.deepEqual(store.events.map((e) => [e.kind, e.subject]), [
    ['app_turned_off', 'DI Definition'], ['app_turned_off', 'DI Channels'], ['app_turned_on', 'DI Channels'],
  ]);
  // Another organization's applications are not the admin's to change.
  assert.equal((await post(app, '/admin/o/globex/apps/di-channels/turn-off', session!, { csrf })).statusCode, 404);
});

test('AP-03: an application that is off has its roles neither offered, granted, invited to nor given on joining', async () => {
  const { app, issuer, store, people } = setup();
  const { session } = await signIn(app, issuer);
  const before = await invite(app, session!, ['di-release:viewer']);
  const link = linkOf(before.body);
  store.off.add('acme\ndi-release');
  const page = await app.inject({ url: '/admin/o/acme/people', headers: { cookie: session } });
  assert.doesNotMatch(page.body, /<option>di-release:/);
  const csrf = csrfOf(page.body);
  const grant = await post(app, '/admin/o/acme/people/p-ola/grant', session!, { csrf, role: 'di-release:viewer' });
  assert.equal(grant.statusCode, 409);
  assert.match(grant.body, /DI Release is off in this organization: turn it on on the Applications page first\./);
  assert.equal((await post(app, '/admin/o/acme/people/p-ola/revoke', session!, { csrf, role: 'di-release:editor' })).statusCode, 303, 'taking a role away still works');
  const refused = await invite(app, session!, ['di-release:viewer']);
  assert.equal(refused.statusCode, 409);
  const joined = await join(app, issuer, link);
  assert.equal(joined.statusCode, 200);
  assert.deepEqual(people.get('acme')!.find((p) => p.id === JOIN_SUB)!.roles, [], 'the invitation made before the application was turned off gives none of its roles');
});

// --- Roles per organization (docs/plan-role-per-organizacja.md, step 4) ---

test('AR-01: a role is granted and taken away in the organization of the page only; a suite-wide role shows apart', async () => {
  const { app, issuer, grantLog, people } = setup();
  const { session } = await signIn(app, issuer);
  people.get('acme')!.find((p) => p.id === 'p-ola')!.legacyRoles = ['di-release:admin'];
  const page = await app.inject({ url: '/admin/o/acme/people', headers: { cookie: session! } });
  assert.match(page.body, /di-release:admin <span class="muted">\(suite-wide, not in effect\)<\/span>/);
  assert.doesNotMatch(page.body, /name="role" value="di-release:admin"/, 'a suite-wide role has no button to take it away here');
  const csrf = csrfOf(page.body);
  assert.equal((await post(app, '/admin/o/acme/people/p-ola/grant', session!, { csrf, role: 'di-admin:admin' })).statusCode, 303);
  assert.equal((await post(app, '/admin/o/acme/people/p-ola/revoke', session!, { csrf, role: 'di-release:editor' })).statusCode, 303);
  assert.deepEqual(grantLog, ['acme p-ola +di-admin:admin', 'acme p-ola -di-release:editor']);
});

test('AR-02: a suite-wide admin role does not count: the organization keeps its last own admin (step 6)', async () => {
  const { app, issuer, people } = setup();
  const { session } = await signIn(app, issuer);
  people.get('acme')!.find((p) => p.id === 'p-ola')!.legacyRoles = ['di-admin:admin'];
  const csrf = csrfOf((await app.inject({ url: '/admin/o/acme/people', headers: { cookie: session! } })).body);
  assert.equal((await post(app, `/admin/o/acme/people/${ADMIN_SUB}/revoke`, session!, { csrf, role: 'di-admin:admin' })).statusCode, 409);
});

// AC3 (docs/plan-admin-console-ac3.md): DI Decision's operating model, read from pdi and changed through it.

/** pdi's side as the console sees it: the stored model, its history and every write it received. */
function fakeDecision(initial: Model | null = null, over: Partial<ModelState> = {}) {
  const s = { model: initial, history: [] as ModelState['history'], writes: [] as Parameters<OperatingModelClient['write']>[1][], refuse: 0, clock: 0 };
  const state = (organization: string): ModelState => ({ organization, model: s.model, editable: true, types: ['gate.b3', 'gate.b5', 'triage'], history: s.history, ...over });
  const client: OperatingModelClient = {
    async read(organization) { return { state: state(organization) }; },
    async write(organization, update) {
      s.writes.push(structuredClone(update));
      if (s.refuse) return { refused: s.refuse, problems: s.refuse === 422 ? ['decider: unknown person'] : [] };
      if ((s.model?.updated_at ?? null) !== update.base) return { refused: 409, problems: [] };
      s.model = { ...update.model, updated_at: `2026-12-08T10:00:0${s.clock++}Z` };
      s.history.unshift({ at: s.model.updated_at!, by: update.by.name, what: `${update.what} (via Admin Console)` });
      return { state: state(organization) };
    },
  };
  return { s, client };
}

async function modelSetup(initial: Model | null = null, over: Partial<ModelState> = {}, roles = ['di-admin:admin', 'di-decision:admin']) {
  const decision = fakeDecision(initial, over);
  const t = setup({ operatingModel: decision.client });
  const acme = t.people.get('acme')!;
  acme.find((p) => p.id === ADMIN_SUB)!.roles = roles;
  acme.find((p) => p.id === 'p-ola')!.roles.push('di-decision:editor');
  acme.push({ id: 'p-marek', name: 'Marek <b>Test</b>', email: 'marek@acme.test', roles: ['di-decision:viewer'], legacyRoles: [] });
  const { session } = await signIn(t.app, t.issuer);
  const open = () => t.app.inject({ url: '/admin/o/acme/operating-model', headers: { cookie: session! } });
  return { ...t, decision, session: session!, open };
}

const OLA = { name: 'Ola Test', id: 'p-ola' };
const ADM = { name: 'Adm Test', id: ADMIN_SUB };
const MODEL: Model = { updated_at: '2026-12-08T09:00:00Z', decider: OLA, deputy: ADM, types: { 'gate.b3': { deputy: null, business_days: 5 } } };

test('OM-01: without DI Decision connected the page says so; the link is in the navigation', async () => {
  const t = setup();
  const { session } = await signIn(t.app, t.issuer);
  const res = await t.app.inject({ url: '/admin/o/acme/operating-model', headers: { cookie: session! } });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /DI Decision is not connected to the console/);
  assert.match(res.body, /is-active" aria-current="page" href="\/admin\/o\/acme\/operating-model">/);
  const write = await post(t.app, '/admin/o/acme/operating-model/rule', session!, { csrf: csrfOf(res.body), base: '', decider: 'p-ola' });
  assert.equal(write.statusCode, 404);
});

test('OM-02: the model shows with its rules and history; another organization answers 404', async () => {
  const { open, app, session, decision } = await modelSetup(MODEL);
  decision.s.history.push({ at: '2026-12-08T09:00:00Z', by: 'Ola <i>Test</i>', what: 'set up' });
  const res = await open();
  assert.match(res.body, /<tr><td><strong>Default<\/strong><\/td><td>Ola Test<\/td><td>Adm Test<\/td>/);
  assert.match(res.body, /<tr data-type="gate.b3"><td><code>gate.b3<\/code><\/td><td><span class="muted">as default<\/span><\/td><td>nobody<\/td>/);
  assert.match(res.body, /Ola &lt;i&gt;Test&lt;\/i&gt;/);
  // Choices: DI Decision's editors and admins only (Marek is a viewer), escaped.
  assert.match(res.body, /<option value="p-ola" selected>Ola Test<\/option>/);
  assert.doesNotMatch(res.body, /p-marek/);
  assert.equal((await app.inject({ url: '/admin/o/globex/operating-model', headers: { cookie: session } })).statusCode, 404);
});

test('OM-03: without di-decision:admin the page is read only and a change is refused', async () => {
  const { open, app, session, decision } = await modelSetup(MODEL, {}, ['di-admin:admin', 'di-decision:editor']);
  const res = await open();
  assert.match(res.body, /Only a person with the admin role of DI Decision/);
  assert.doesNotMatch(res.body, /<form method="post" action="\/admin\/o\/acme\/operating-model/);
  const write = await post(app, '/admin/o/acme/operating-model/rule', session, { csrf: csrfOf(res.body), base: MODEL.updated_at!, decider: 'p-ola' });
  assert.equal(write.statusCode, 403);
  assert.equal(decision.s.writes.length, 0);
});

test('OM-04: an admin of DI Decision creates the model, adds, changes and removes a type rule; each change is logged with its author', async () => {
  const { open, app, session, decision, store } = await modelSetup(null);
  let page = await open();
  assert.match(page.body, /No operating model yet/);
  const csrf = csrfOf(page.body);
  const created = await post(app, '/admin/o/acme/operating-model/rule', session, { csrf, base: '', decider: 'p-ola', deputy: ADMIN_SUB, business_days: '3', deputy_after_deadline: 'no' });
  assert.equal(created.statusCode, 303);
  assert.deepEqual(decision.s.writes[0], { model: { decider: OLA, deputy: ADM, business_days: 3, deputy_after_deadline: false }, base: null, by: ADM, what: 'operating model created' });
  const base = decision.s.model!.updated_at!;
  assert.equal((await post(app, '/admin/o/acme/operating-model/rule', session, { csrf, base, type: 'gate.b5', decider: ADMIN_SUB, deputy: 'none', deputy_protected: 'yes', service_owner: 'may' })).statusCode, 303);
  assert.deepEqual(decision.s.model!.types, { 'gate.b5': { decider: ADM, deputy: null, deputy_protected: true, service_owner: 'may' } });
  let next = decision.s.model!.updated_at!;
  assert.equal((await post(app, '/admin/o/acme/operating-model/rule', session, { csrf, base: next, type: 'gate.b5', decider: '', deputy: '' })).statusCode, 303);
  assert.deepEqual(decision.s.model!.types, { 'gate.b5': {} });
  next = decision.s.model!.updated_at!;
  assert.equal((await post(app, '/admin/o/acme/operating-model/remove', session, { csrf, base: next, type: 'gate.b5' })).statusCode, 303);
  assert.deepEqual(decision.s.model!.types, {});
  assert.equal(decision.s.model!.decider.id, 'p-ola');
  const log = (await store.latest('acme', 10)).filter((e) => e.kind === 'operating_model_changed').map((e) => e.subject);
  assert.deepEqual(log, ['rule gate.b5 removed', 'rule gate.b5 changed', 'rule gate.b5 added', 'operating model created']);
  page = await open();
  assert.match(page.body, /rule gate.b5 removed \(via Admin Console\)/);
});

test('OM-05: refusals: a person without a DI Decision role, a deputy who is the decider, a stale form, a bad type, and pdi\'s own answers', async () => {
  const { open, app, session, decision } = await modelSetup(MODEL);
  const csrf = csrfOf((await open()).body);
  const base = MODEL.updated_at!;
  const send = (form: Record<string, string>, path = 'rule') => post(app, `/admin/o/acme/operating-model/${path}`, session, { csrf, base, ...form });
  assert.equal((await send({ decider: 'p-marek' })).statusCode, 400);
  assert.equal((await send({ decider: 'p-gx' })).statusCode, 400);
  const same = await send({ decider: 'p-ola', deputy: 'p-ola' });
  assert.equal(same.statusCode, 422);
  assert.match(same.body, /the default deputy is its decider/);
  assert.equal((await send({ type: 'gate.b3', decider: ADMIN_SUB })).statusCode, 422); // b3's deputy: default's, Adm
  assert.equal((await send({ decider: 'p-ola', base: '2026-12-01T00:00:00Z' })).statusCode, 409);
  assert.equal((await send({ type: 'Gate B3', decider: 'p-ola' })).statusCode, 400);
  assert.equal((await send({ decider: 'p-ola', business_days: '30' })).statusCode, 400);
  assert.equal((await send({ type: 'triage' }, 'remove')).statusCode, 404);
  assert.equal(decision.s.writes.length, 0);
  decision.s.refuse = 422;
  const refused = await send({ decider: 'p-ola' });
  assert.equal(refused.statusCode, 422);
  assert.match(refused.body, /decider: unknown person/);
  decision.s.refuse = 409;
  assert.match((await send({ decider: 'p-ola' })).body, /changed the operating model meanwhile/);
  decision.s.refuse = 0;
  // Changes pass the console's checks first: another origin, no form token.
  assert.equal((await post(app, '/admin/o/acme/operating-model/rule', session, { csrf, base, decider: 'p-ola' }, 'https://evil.example')).statusCode, 403);
  assert.equal((await post(app, '/admin/o/acme/operating-model/rule', session, { csrf: 'x', base, decider: 'p-ola' })).statusCode, 403);
});

test('OM-06: a model pdi manages elsewhere is shown without forms, with pdi\'s reason', async () => {
  const { open, app, session, decision } = await modelSetup(MODEL, { editable: false, reason: 'the model comes from PDI_OPERATING_MODEL' });
  const res = await open();
  assert.match(res.body, /It cannot be changed here: the model comes from PDI_OPERATING_MODEL/);
  assert.doesNotMatch(res.body, /operating-model\/rule/);
  assert.equal((await post(app, '/admin/o/acme/operating-model/rule', session, { csrf: csrfOf(res.body), base: MODEL.updated_at!, decider: 'p-ola' })).statusCode, 409);
  assert.equal(decision.s.writes.length, 0);
});

// AC4 (docs/plan-admin-console-ac4.md): DI Channels' notification rules, read from DI Channels and changed through it.

const CH_DEFAULTS: ChannelsState['settings'] = {
  quiet_hours: { from: 18, until: 8, weekends: true, time_zone: 'Europe/Warsaw' }, approver: null, watch: [], suggestions: { problems: true, decisions: true },
};

/** DI Channels' side as the console sees it: the stored settings, the environment's fields and every write it received. */
function fakeChannels(over: Partial<ChannelsState> = {}) {
  const s = { settings: structuredClone(CH_DEFAULTS), history: [] as ChannelsState['history'], writes: [] as ChannelsUpdate[], refuse: 0, clock: 0 };
  const state = (organization: string): ChannelsState => ({
    organization, settings: s.settings, managed: [], editable: true, slack: { state: 'connected', team: 'Acme <Slack>', missing_scopes: [] }, history: s.history, ...over,
  });
  const client: ChannelsClient = {
    async read(organization) { return { state: state(organization) }; },
    async write(organization, update) {
      s.writes.push(structuredClone(update));
      if (s.refuse) return { refused: s.refuse, problems: s.refuse === 422 ? ['quiet_hours.time_zone is not a known time zone'] : [] };
      if ((s.settings.updated_at ?? null) !== update.base) return { refused: 409, problems: [] };
      s.settings = { ...CH_DEFAULTS, ...update.settings, updated_at: `2026-12-08T11:00:0${s.clock++}Z` };
      s.history.unshift({ at: s.settings.updated_at!, by: update.by.name, what: update.what });
      return { state: state(organization) };
    },
  };
  return { s, client };
}

async function channelsSetup(over: Partial<ChannelsState> = {}, roles = ['di-admin:admin', 'di-channels:admin']) {
  const channels = fakeChannels(over);
  const t = setup({ channelsSettings: channels.client });
  const acme = t.people.get('acme')!;
  acme.find((p) => p.id === ADMIN_SUB)!.roles = roles;
  acme.find((p) => p.id === 'p-ola')!.roles.push('di-decision:editor');
  acme.push({ id: 'p-marek', name: 'Marek Test', email: 'marek@acme.test', roles: ['di-channels:viewer'], legacyRoles: [] });
  const { session } = await signIn(t.app, t.issuer);
  const open = () => t.app.inject({ url: '/admin/o/acme/channels', headers: { cookie: session! } });
  return { ...t, channels, session: session!, open };
}

const QUIET_FORM = { quiet_from: '18', quiet_until: '8', weekends: 'yes', time_zone: 'Europe/Warsaw', approver: 'none', watch: '', suggest_problems: 'yes', suggest_decisions: 'yes' };

test('CH-01: without DI Channels connected the page says so; the link is in the navigation', async () => {
  const t = setup();
  const { session } = await signIn(t.app, t.issuer);
  const res = await t.app.inject({ url: '/admin/o/acme/channels', headers: { cookie: session! } });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /DI Channels is not connected to the console/);
  assert.match(res.body, /is-active" aria-current="page" href="\/admin\/o\/acme\/channels">/);
  assert.equal((await post(t.app, '/admin/o/acme/channels/settings', session!, { csrf: csrfOf(res.body), base: '', ...QUIET_FORM })).statusCode, 404);
});

test('CH-02: the Slack installation on top, then the rules; missing scopes and an expired token say how to reinstall', async () => {
  const { open } = await channelsSetup({ slack: { state: 'connected', team: 'Acme <Slack>', missing_scopes: ['channels:history'] } });
  const res = await open();
  assert.match(res.body, /Installed in Acme &lt;Slack&gt;/);
  assert.match(res.body, /The token lacks <code>channels:history<\/code>/);
  assert.match(res.body, /href="https:\/\/api.slack.com\/apps"/);
  assert.match(res.body, /<tr data-field="quiet_hours"><td>Quiet hours<\/td><td>18:00–08:00, weekends · Europe\/Warsaw/);
  assert.match(res.body, /Not changed yet: the defaults apply/);
  // The approver is chosen among DI Decision's people (Ola), not DI Channels' (Marek).
  assert.match(res.body, /<option value="p-ola">Ola Test<\/option>/);
  assert.doesNotMatch(res.body, /p-marek/);
  const expired = await (await channelsSetup({ slack: { state: 'expired', missing_scopes: [] } })).open();
  assert.match(expired.body, /Slack no longer accepts the bot token/);
});

test('CH-03: an admin of DI Channels changes the rules; only changed fields are named and logged with the author', async () => {
  const { open, app, session, channels, store } = await channelsSetup();
  const csrf = csrfOf((await open()).body);
  const same = await post(app, '/admin/o/acme/channels/settings', session, { csrf, base: '', ...QUIET_FORM });
  assert.equal(same.statusCode, 303);
  assert.equal(channels.s.writes.length, 0, 'nothing changed, nothing sent');
  const saved = await post(app, '/admin/o/acme/channels/settings', session, {
    csrf, base: '', ...QUIET_FORM, quiet_from: '19', quiet_until: '7', weekends: '', approver: 'p-ola', watch: 'C0ABC, C0DEF C0ABC', suggest_decisions: '',
  });
  assert.equal(saved.statusCode, 303);
  assert.deepEqual(channels.s.writes[0], {
    settings: {
      quiet_hours: { from: 19, until: 7, weekends: false, time_zone: 'Europe/Warsaw' }, approver: { name: 'Ola Test', id: 'p-ola' },
      watch: ['C0ABC', 'C0DEF'], suggestions: { problems: true, decisions: false },
    },
    base: null, by: ADM, what: 'quiet hours, approver, watched channels, suggestions changed',
  });
  const log = (await store.latest('acme', 10)).filter((e) => e.kind === 'channels_settings_changed').map((e) => e.subject);
  assert.deepEqual(log, ['quiet hours, approver, watched channels, suggestions changed']);
  const page = await open();
  assert.match(page.body, /<option value="p-ola" selected>Ola Test<\/option>/);
  assert.match(page.body, /name="base" value="2026-12-08T11:00:00Z"/);
});

test('CH-04: refusals: no DI Channels admin, a bad hour, zone, channel or approver, a stale form, and DI Channels\' own answers', async () => {
  const viewer = await channelsSetup({}, ['di-admin:admin', 'di-channels:viewer']);
  const ro = await viewer.open();
  assert.match(ro.body, /Only a person with the admin role of DI Channels/);
  assert.doesNotMatch(ro.body, /channels\/settings/);
  assert.equal((await post(viewer.app, '/admin/o/acme/channels/settings', viewer.session, { csrf: csrfOf(ro.body), base: '', ...QUIET_FORM, watch: 'C0ABC' })).statusCode, 403);

  const { open, app, session, channels } = await channelsSetup();
  const csrf = csrfOf((await open()).body);
  const send = (form: Record<string, string>) => post(app, '/admin/o/acme/channels/settings', session, { csrf, base: '', ...QUIET_FORM, ...form });
  assert.equal((await send({ quiet_from: '24' })).statusCode, 400);
  assert.equal((await send({ time_zone: 'Mars/Base' })).statusCode, 400);
  assert.equal((await send({ watch: 'general' })).statusCode, 400);
  assert.equal((await send({ approver: 'p-marek' })).statusCode, 400);
  assert.equal((await send({ watch: 'C0ABC', base: '2026-12-01T00:00:00Z' })).statusCode, 409);
  assert.equal(channels.s.writes.length, 0);
  channels.s.refuse = 422;
  assert.match((await send({ watch: 'C0ABC' })).body, /DI Channels refused the settings: quiet_hours.time_zone is not a known time zone/);
  channels.s.refuse = 409;
  assert.match((await send({ watch: 'C0ABC' })).body, /changed the channel settings meanwhile/);
  channels.s.refuse = 0;
  assert.equal((await post(app, '/admin/o/acme/channels/settings', session, { csrf, base: '', ...QUIET_FORM, watch: 'C0ABC' }, 'https://evil.example')).statusCode, 403);
});

test('CH-05: a field set in DI Channels\' environment is read only and never sent; without a state directory nothing is editable', async () => {
  const { open, app, session, channels } = await channelsSetup({ managed: ['quiet_hours', 'approver'] });
  const res = await open();
  assert.match(res.body, /<tr data-field="approver"><td>Fallback approver<\/td><td>a Slack user <span class="muted">\(set in the environment\)<\/span>/);
  assert.doesNotMatch(res.body, /name="quiet_from"|name="approver"/);
  assert.equal((await post(app, '/admin/o/acme/channels/settings', session, { csrf: csrfOf(res.body), base: '', quiet_from: '1', approver: 'p-ola', watch: 'C0ABC', suggest_problems: 'yes', suggest_decisions: 'yes' })).statusCode, 303);
  assert.deepEqual(channels.s.writes[0]!.settings, { watch: ['C0ABC'], suggestions: { problems: true, decisions: true } });
  const locked = await channelsSetup({ editable: false, reason: 'DI_CHANNELS_STATE_DIR is not set' });
  const page = await locked.open();
  assert.match(page.body, /They cannot be changed here: DI_CHANNELS_STATE_DIR is not set/);
  assert.equal((await post(locked.app, '/admin/o/acme/channels/settings', locked.session, { csrf: csrfOf(page.body), base: '', ...QUIET_FORM, watch: 'C0ABC' })).statusCode, 409);
});

// --- The suite's look (docs/plan-admin-console-wyglad.md, step 1) ---

test('DS-01: one stylesheet from the console itself, named by its content, with the pinned tokens and Inter; no inline style', async () => {
  const { app, issuer } = setup();
  const { session } = await signIn(app, issuer);
  const res = await app.inject({ url: '/admin/o/acme/people', headers: { cookie: session } });
  assert.equal(res.headers['content-security-policy'], "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
  assert.doesNotMatch(res.body, /<style|style=|<script|https?:\/\/fonts/i);
  const href = /<link rel="stylesheet" href="(\/admin\/assets\/console-[0-9a-f]{12}\.css)">/.exec(res.body)?.[1];
  assert.ok(href, 'the page links the stylesheet');
  // Without a session too: the refusal pages use it.
  const css = await app.inject({ url: href });
  assert.equal(css.statusCode, 200);
  assert.equal(css.headers['content-type'], 'text/css; charset=utf-8');
  assert.equal(css.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.ok(css.body.startsWith(readFileSync('src/admin/design/tokens.css', 'utf8')), 'the pinned tokens come first');
  assert.match(css.body, /@font-face \{ font-family: Inter;[^}]*src: url\(\/admin\/assets\/inter-latin\.woff2\)/);
  const font = await app.inject({ url: '/admin/assets/inter-latin.woff2' });
  assert.equal(font.statusCode, 200);
  assert.equal(font.headers['content-type'], 'font/woff2');
  for (const url of ['/admin/assets/console-000000000000.css', '/admin/assets/..%2Fpages.ts', '/admin/assets/tokens.css']) {
    assert.equal((await app.inject({ url })).statusCode, 404, url);
  }
  const refused = await app.inject({ url: '/admin/join/no-such-token' });
  assert.match(refused.body, new RegExp(`<link rel="stylesheet" href="${href}">`));
});

test('DS-02: the shell: navigation in groups, the breadcrumb, the user, and the app switcher with addresses from configuration only', async () => {
  const applications = suiteApplications(loadSuite(), {
    APP_URL_DI_RELEASE: 'https://shipscope.example.com/',
    APP_URL_DI_DECISION: 'https://pdi.example.com',
    APP_URL_SPRINTDECK: 'javascript:alert(1)',
  });
  const { app, issuer } = setup({ applications });
  const { session } = await signIn(app, issuer);
  const res = await app.inject({ url: '/admin/o/acme/agents?url=https://evil.example', headers: { cookie: session, host: 'evil.example' } });
  const body = plain(res.body);
  assert.doesNotMatch(body, /evil|javascript:/);
  assert.match(body, /<title>Agents · acme · Admin Console<\/title>/);
  assert.match(body, /<div class="dis-sidebar__label">Organization<\/div><a class="dis-snav" href="\/admin\/o\/acme\/people">/);
  assert.match(body, /<div class="dis-sidebar__label">Suite<\/div>/);
  assert.match(body, /<nav class="dis-crumbs" aria-label="Breadcrumb">Admin Console<span class="dis-crumbs__sep">\/<\/span>acme<span class="dis-crumbs__sep">\/<\/span><span class="dis-crumbs__here" aria-current="page">Agents<\/span><\/nav>/);
  assert.match(body, /<button type="submit" class="dis-btn--ghost">Sign out<\/button>/);
  const switcher = /<details class="ac-switcher">([\s\S]*?)<\/details>/.exec(body)?.[1] ?? '';
  assert.match(switcher, /<span class="dis-swtile is-current" aria-current="page">[^]*?Admin Console<\/span><\/span>/);
  assert.match(switcher, /<a class="dis-swtile" href="https:\/\/shipscope\.example\.com\/" rel="noopener noreferrer"><span class="dis-swtile__glyph" aria-hidden="true">R<\/span><span class="dis-swtile__label">DI Release<\/span><\/a>/);
  // DI Decision's APP_URL_… is its event receiver, not a page; Sprintdeck's is not https.
  assert.match(switcher, /<span class="dis-swtile is-locked">[^<]*<span class="dis-swtile__glyph" aria-hidden="true">D<\/span><span class="dis-swtile__label">DI Decision<\/span><span class="dis-swtile__note">no page here<\/span>/);
  assert.match(switcher, /<span class="dis-swtile is-locked"><span class="dis-swtile__glyph" aria-hidden="true">S<\/span><span class="dis-swtile__label">Sprintdeck<\/span>/);
  assert.doesNotMatch(switcher, /pdi\.example\.com/);
});

test('DS-03: a state is an icon and a word; one black button per page where a form has a main action', async () => {
  const { app, issuer } = setup();
  const { session } = await signIn(app, issuer);
  const agents = (await app.inject({ url: '/admin/o/acme/agents', headers: { cookie: session } })).body;
  assert.match(agents, /<span class="dis-pill dis-pill--ok"><svg[^>]*aria-hidden="true">[^]*?<\/svg><span>On<\/span><\/span>/);
  assert.match(agents, /<a class="dis-btn dis-btn--danger" href="\/admin\/o\/acme\/agents\/disable-all">Turn off every agent of acme<\/a>/);
  for (const section of ['people', 'invitations']) {
    const body = (await app.inject({ url: `/admin/o/acme/${section}`, headers: { cookie: session } })).body;
    assert.equal([...body.matchAll(/dis-btn--primary/g)].length, 1, section);
  }
});

// --- Destructive actions asked first (docs/plan-admin-console-wyglad.md, step 2) ---

const confirmOf = (body: string) => /<section class="ac-confirm dis-pop"[\s\S]*?<\/section>/.exec(body)?.[0] ?? '';

test('CF-01: removing a person is a link to a page that asks, names the roles and posts the same form; asking changes nothing', async () => {
  const { app, issuer, store, people } = setup();
  const { session } = await signIn(app, issuer);
  const list = await app.inject({ url: '/admin/o/acme/people', headers: { cookie: session } });
  assert.match(list.body, /<a class="dis-btn dis-btn--danger" href="\/admin\/o\/acme\/people\/p-ola\/remove">Remove from acme<\/a>/);
  assert.match(list.body, /<a class="ac-role-x" href="\/admin\/o\/acme\/people\/p-ola\/revoke\?role=di-release%3Aeditor" title="Take this role away" aria-label="Take di-release:editor away">×<\/a>/);
  assert.doesNotMatch(list.body, /action="[^"]*\/(remove|revoke)"/);
  const ask = await app.inject({ url: '/admin/o/acme/people/p-ola/remove', headers: { cookie: session } });
  assert.equal(ask.statusCode, 200);
  const box = confirmOf(ask.body);
  assert.match(box, /<h1>Remove Ola Test from acme\?<\/h1>/);
  assert.match(box, /Ola Test loses every role in acme: di-release:editor\./);
  assert.match(box, /<form method="post" action="\/admin\/o\/acme\/people\/p-ola\/remove"><input type="hidden" name="csrf" value="[^"]+"><div class="ac-confirm__actions"><a class="dis-btn" href="\/admin\/o\/acme\/people">Cancel<\/a><button type="submit" class="dis-btn--danger-solid">Remove from acme<\/button><\/div><\/form>/);
  assert.match(plain(ask.body), /<a class="dis-snav is-active" aria-current="page" href="\/admin\/o\/acme\/people">/);
  assert.equal(store.events.length, 0, 'asking writes nothing to the change log');
  assert.ok(people.get('acme')!.some((p) => p.id === 'p-ola'), 'asking removes nobody');
  assert.equal((await post(app, '/admin/o/acme/people/p-ola/remove', session!, { csrf: csrfOf(box) })).statusCode, 303);
  assert.deepEqual(store.events.map((e) => e.kind), ['person_removed']);
});

test('CF-02: a role taken away is asked with its application; refusals come before the question', async () => {
  const { app, issuer } = setup();
  const { session } = await signIn(app, issuer);
  const get = (url: string, cookie = session) => app.inject({ url, headers: cookie ? { cookie } : {} });
  const ask = await get('/admin/o/acme/people/p-ola/revoke?role=di-release%3Aeditor');
  const box = confirmOf(ask.body);
  assert.match(box, /<h1>Take di-release:editor away from Ola Test\?<\/h1>/);
  assert.match(box, /DI Release no longer gives Ola Test the editor role in acme from their next sign-in\./);
  assert.match(box, /<input type="hidden" name="role" value="di-release:editor">/);
  assert.equal((await get('/admin/o/acme/people/p-ola/revoke?role=di-release%3Aviewer')).statusCode, 404, 'a role not held');
  assert.equal((await get('/admin/o/acme/people/p-ola/revoke?role=%3Cscript%3E')).statusCode, 400);
  assert.equal((await get(`/admin/o/acme/people/${ADMIN_SUB}/revoke?role=di-admin%3Aadmin`)).statusCode, 409, 'the last admin');
  assert.equal((await get(`/admin/o/acme/people/${ADMIN_SUB}/remove`)).statusCode, 409);
  assert.equal((await get('/admin/o/acme/people/p-gx/remove')).statusCode, 404, "another organization's person");
  assert.equal((await get('/admin/o/globex/people/p-gx/remove')).statusCode, 404, 'not an organization of the session');
  const anonymous = await get('/admin/o/acme/people/p-ola/remove', '');
  assert.equal(anonymous.statusCode, 302);
  assert.equal(anonymous.headers.location, '/admin/login');
});

test('CF-03: invitations, the sign-in and every agent are asked first too', async () => {
  const { app, issuer } = setup();
  const { session } = await signIn(app, issuer);
  const get = (url: string) => app.inject({ url, headers: { cookie: session } });
  const created = await post(app, '/admin/o/acme/invitations', session!, { csrf: csrfOf((await get('/admin/o/acme/invitations')).body), role: 'di-release:viewer' });
  const id = /data-invitation="([^"]+)"/.exec(created.body)?.[1] ?? '';
  assert.match(created.body, new RegExp(`<a class="dis-btn dis-btn--danger" href="/admin/o/acme/invitations/${id}/revoke" data-invitation="${id}">Revoke</a>`));
  const invitation = confirmOf((await get(`/admin/o/acme/invitations/${id}/revoke`)).body);
  assert.match(invitation, /<h1>Revoke this invitation\?<\/h1>[\s\S]*It was for di-release:viewer, created by Adm Test\./);
  assert.equal((await post(app, `/admin/o/acme/invitations/${id}/revoke`, session!, { csrf: csrfOf(invitation) })).statusCode, 303);
  assert.equal((await get(`/admin/o/acme/invitations/${id}/revoke`)).statusCode, 404, 'a revoked one');
  assert.equal((await get('/admin/o/acme/invitations/not-a-uuid/revoke')).statusCode, 404);
  assert.equal((await get('/admin/o/acme/sign-in/remove')).statusCode, 404, 'no sign-in of its own');
  const agents = confirmOf((await get('/admin/o/acme/agents/disable-all')).body);
  assert.match(agents, /<h1>Turn off every agent of acme\?<\/h1>[\s\S]*1 agent is on now: agent-tomasz-acme\./);
  assert.match(agents, /<form method="post" action="\/admin\/o\/acme\/agents\/disable-all">/);
});

test('CF-04: removing a type rule of the operating model is asked with the base the form will send', async () => {
  const { open, app, session, decision } = await modelSetup(MODEL);
  assert.match((await open()).body, /<a class="dis-btn dis-btn--danger" href="\/admin\/o\/acme\/operating-model\/remove\?type=gate\.b3">Remove this rule<\/a>/);
  const get = (url: string) => app.inject({ url, headers: { cookie: session } });
  const box = confirmOf((await get('/admin/o/acme/operating-model/remove?type=gate.b3')).body);
  assert.match(box, /<h1>Remove the rule for gate\.b3\?<\/h1>/);
  assert.match(box, /<input type="hidden" name="type" value="gate\.b3"><input type="hidden" name="base" value="2026-12-08T09:00:00Z">/);
  assert.equal(decision.s.writes.length, 0, 'asking sends nothing to DI Decision');
  assert.equal((await get('/admin/o/acme/operating-model/remove?type=gate.none')).statusCode, 404);
  assert.equal((await post(app, '/admin/o/acme/operating-model/remove', session, { csrf: csrfOf(box), type: 'gate.b3', base: '2026-12-08T09:00:00Z' })).statusCode, 303);
  assert.deepEqual(decision.s.model!.types, {});
  const viewer = await modelSetup(MODEL, {}, ['di-admin:admin', 'di-decision:viewer']);
  assert.equal((await viewer.app.inject({ url: '/admin/o/acme/operating-model/remove?type=gate.b3', headers: { cookie: viewer.session } })).statusCode, 403);
});

// --- The suite's start page (docs/plan-admin-console-wyglad.md, decision 6) ---

const sectionOf = (body: string, name: string) => new RegExp(`<div class="ac-apps" data-section="${name}">([\\s\\S]*?)</div>\\n`).exec(body)?.[1] ?? '';

test('HM-01: an admin lands on the start page: Admin Console among their apps, the rest of the suite without access', async () => {
  const { app, issuer } = setup();
  const { session } = await signIn(app, issuer);
  const res = await app.inject({ url: '/admin/o/acme', headers: { cookie: session } });
  assert.equal(res.statusCode, 200);
  const body = plain(res.body);
  assert.match(body, /<title>Home · acme · DI Suite<\/title>/);
  assert.match(body, /<h1>Welcome, Adm<\/h1>/);
  assert.match(body, /<a class="dis-snav is-active" aria-current="page" href="\/admin\/o\/acme"><span class="dis-snav__label">Home<\/span><\/a>/);
  assert.match(body, /<div class="dis-sidebar__label">Organization<\/div>/, 'an admin keeps the console in the menu');
  assert.match(body, /<span class="dis-sidebar__user-role">Admin<\/span>/);
  const yours = sectionOf(body, 'yours');
  assert.match(yours, /<a class="ac-app" data-app="di-admin" href="\/admin\/o\/acme\/people">[\s\S]*?<span class="dis-tag">admin<\/span>/);
  assert.doesNotMatch(yours, /data-app="di-release"/);
  assert.match(sectionOf(body, 'more'), /<div class="ac-app is-locked" data-app="di-release">[\s\S]*?<span class="ac-app__note">No access<\/span>/);
});

test('HM-02: a member without the admin role sees their apps with links from configuration, no console menu, nothing turned off', async () => {
  const applications = suiteApplications(loadSuite(), { APP_URL_DI_RELEASE: 'https://shipscope.example.com/' });
  const { app, issuer, store } = setup({ applications });
  store.off.add('acme\nsprintdeck');
  issuer.state.next = token({ aud: ['di-admin'], azp: 'di-admin', sub: 'p-ola', name: 'Ola Test', resource_access: {}, organization: { acme: { groups: [] } } });
  const { back, session } = await signIn(app, issuer);
  assert.equal(back.statusCode, 302);
  assert.equal((await app.inject({ url: '/admin', headers: { cookie: session! } })).headers.location, '/admin/o/acme');
  const res = await app.inject({ url: '/admin/o/acme?url=https://evil.example', headers: { cookie: session!, host: 'evil.example' } });
  const body = plain(res.body);
  assert.doesNotMatch(body, /evil/);
  assert.match(body, /<h1>Welcome, Ola<\/h1>/);
  assert.match(sectionOf(body, 'yours'), /^<a class="ac-app" data-app="di-release" href="https:\/\/shipscope\.example\.com\/" rel="noopener noreferrer">[\s\S]*?<span class="dis-tag">editor<\/span>[\s\S]*?<\/a>$/);
  const more = sectionOf(body, 'more');
  assert.match(more, /data-app="di-admin"[\s\S]*?No access/, 'the console is no app of hers');
  assert.doesNotMatch(more, /href=/);
  assert.doesNotMatch(body, /data-app="sprintdeck"/, 'an application turned off in the organization is left out');
  assert.doesNotMatch(body, /dis-sidebar__label">(Organization|Suite)</);
  assert.doesNotMatch(body, /href="\/admin\/o\/acme\/people"/);
  assert.match(body, /<span class="dis-sidebar__user-role">Member<\/span>/);
  assert.match(body, /<form class="inline" method="post" action="\/admin\/logout">/);
  assert.equal((await app.inject({ url: '/admin/o/globex', headers: { cookie: session! } })).statusCode, 404);
});

test('HM-03: a member of no role yet is told whom to ask; the joined page leads to the start page', async () => {
  const { app, issuer, people } = setup();
  people.get('acme')!.push({ id: 'p-new2', name: 'Nowy Ktoś', email: 'nowy@acme.test', roles: [], legacyRoles: [] });
  issuer.state.next = token({ aud: ['di-admin'], azp: 'di-admin', sub: 'p-new2', name: 'Nowy Ktoś', resource_access: {}, organization: { acme: { groups: [] } } });
  const { session } = await signIn(app, issuer);
  const body = (await app.inject({ url: '/admin/o/acme', headers: { cookie: session! } })).body;
  assert.match(body, /You hold no role in acme yet: ask an administrator of acme for one\./);
  assert.match(joinedPage('acme', ['di-release:viewer']), /<a class="dis-btn dis-btn--primary" href="\/admin">Open your start page<\/a>/);
});

const connectedOf = (body: string) => /<nav class="dis-sidebar__group" aria-label="Connected" data-section="connected">([\s\S]*?)<\/nav>/.exec(body)?.[1] ?? '';
const connectedRow = (body: string, tool: string) => new RegExp(`<a class="dis-snav ac-conn[^"]*" data-connected="${tool}"[^>]*>[\\s\\S]*?</a>`).exec(connectedOf(body))?.[0] ?? '';

test('CN-01: one state per tool over its applications: attention before connected before not connected, else unknown; unused tools left out', () => {
  const tools: ToolView[] = suiteConnections({});
  const states: Record<string, ConnectionState> = {
    'di-release:github': { kind: 'connected' }, 'di-decision:github': { kind: 'error', error: 'x' },
    'di-release:jira': { kind: 'connected' }, 'di-definition:jira': { kind: 'not_connected' },
    'di-definition:confluence': { kind: 'not_connected' },
    'di-definition:figma': { kind: 'unavailable', reason: 'no answer in time' },
    'di-definition:openapi': { kind: 'not_reported' },
  };
  assert.deepEqual(connectedTools(tools, states).map((t) => `${t.id}=${t.state}`), [
    'github=attention', 'jira=connected', 'confluence=not_connected', 'figma=unknown', 'openapi=unknown', 'slack=unknown',
  ]);
  assert.equal(connectedTools(tools, { 'di-release:jira': { kind: 'expired' } }).find((t) => t.id === 'jira')?.state, 'attention');
});

test('CN-02: an admin sees Connected in the sidebar on every page: logo, state pill, a dimmed "Connect" for one not connected, links to Connections', async () => {
  const connectionStates: ConnectionStateSource = async () => ({
    'di-release:github': { kind: 'connected' }, 'di-release:jira': { kind: 'expired' }, 'di-definition:confluence': { kind: 'not_connected' },
  });
  const { app, issuer } = setup({ connectionStates });
  const { session } = await signIn(app, issuer);
  for (const url of ['/admin/o/acme', '/admin/o/acme/people', '/admin/o/acme/connections', '/admin/o/acme/log']) {
    const body = (await app.inject({ url, headers: { cookie: session } })).body;
    assert.deepEqual([...connectedOf(body).matchAll(/data-connected="([^"]+)"/g)].map((m) => m[1]), ['github', 'jira', 'confluence', 'figma', 'openapi', 'slack'], url);
  }
  const body = plain((await app.inject({ url: '/admin/o/acme/people', headers: { cookie: session } })).body);
  assert.match(connectedRow(body, 'github'), /^<a class="dis-snav ac-conn" data-connected="github" href="\/admin\/o\/acme\/connections#tool-github"><img class="ac-conn__logo" src="\/admin\/assets\/logo-github\.svg" alt="" width="18" height="18"><span class="dis-snav__label">GitHub<\/span><span class="dis-pill dis-pill--ok" data-state="connected"><span>Connected<\/span><\/span><\/a>$/);
  assert.match(connectedRow(body, 'jira'), /<span class="dis-pill dis-pill--problem" data-state="attention"><span>Attention<\/span>/);
  assert.match(connectedRow(body, 'confluence'), /^<a class="dis-snav ac-conn is-off"[\s\S]*<span class="ac-conn__state" data-state="not_connected">Connect<\/span><\/a>$/);
  assert.match(connectedRow(body, 'figma'), /<span class="dis-pill dis-pill--neutral" data-state="unknown"><span>Unknown<\/span>/);
  assert.match(connectedRow(body, 'slack'), /<span class="dis-mark-tile ac-conn__logo ac-tile-18" aria-hidden="true">S<\/span>/, 'no logo: the initials tile');
  assert.doesNotMatch(connectedOf(body), /Miro/, 'a tool no application uses is left out');
  const connections = (await app.inject({ url: '/admin/o/acme/connections', headers: { cookie: session } })).body;
  for (const id of ['github', 'jira', 'confluence', 'figma', 'openapi', 'slack', 'miro']) assert.match(connections, new RegExp(`<section class="app tool" id="tool-${id}"`));
});

test('CN-03: a member sees no Connected section and the applications are not asked for them', async () => {
  let asked = 0;
  const { app, issuer } = setup({ connectionStates: async () => { asked++; return {}; } });
  issuer.state.next = token({ aud: ['di-admin'], azp: 'di-admin', sub: 'p-ola', name: 'Ola Test', resource_access: {}, organization: { acme: { groups: [] } } });
  const { session } = await signIn(app, issuer);
  const body = (await app.inject({ url: '/admin/o/acme', headers: { cookie: session! } })).body;
  assert.doesNotMatch(body, /data-section="connected"|ac-conn/);
  assert.equal(asked, 0);
});

test('CN-04: the sidebar keeps a reading 5 minutes; a stale one is shown at once and refreshed behind; the Connections page always reads', async () => {
  let clock = Date.parse('2026-12-09T12:00:00Z');
  let asked = 0;
  let kind: ConnectionState['kind'] = 'connected';
  const connectionStates: ConnectionStateSource = async () => { asked++; return { 'di-release:github': { kind } as ConnectionState }; };
  const { app, issuer } = setup({ now: () => clock, connectionStates });
  const { session } = await signIn(app, issuer);
  const github = async (url: string) => /data-state="([^"]+)"/.exec(connectedRow((await app.inject({ url, headers: { cookie: session } })).body, 'github'))?.[1];
  assert.equal(await github('/admin/o/acme/people'), 'connected');
  assert.equal(await github('/admin/o/acme/agents'), 'connected');
  assert.equal(asked, 1, 'one reading for both pages');
  kind = 'error';
  clock += 4 * 60 * 1000;
  assert.equal(await github('/admin/o/acme/people'), 'connected');
  assert.equal(asked, 1, 'still within 5 minutes');
  clock += 2 * 60 * 1000;
  assert.equal(await github('/admin/o/acme/people'), 'connected', 'the stale reading is shown at once');
  assert.equal(asked, 2, 'and refreshed behind it');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await github('/admin/o/acme/people'), 'attention');
  kind = 'connected';
  assert.equal(await github('/admin/o/acme/connections'), 'connected', 'the Connections page reads and leaves its reading for the sidebar');
  assert.equal(asked, 3);
  assert.equal(await github('/admin/o/acme/people'), 'connected');
  assert.equal(asked, 3);
});

test('CN-05: the logos are served as SVG images without script, cached for good; an unknown one is 404', async () => {
  const { app } = setup();
  for (const id of ['github', 'jira', 'confluence', 'figma', 'openapi', 'miro']) {
    const res = await app.inject({ url: `/admin/assets/logo-${id}.svg` });
    assert.equal(res.statusCode, 200, id);
    assert.equal(res.headers['content-type'], 'image/svg+xml');
    assert.match(String(res.headers['cache-control']), /immutable/);
    assert.match(res.body, /^<svg viewBox="0 0 24 24" xmlns="http:\/\/www\.w3\.org\/2000\/svg"><path fill="#[0-9A-F]{6}" d="[^"]+"\/><\/svg>\n?$/);
  }
  assert.equal((await app.inject({ url: '/admin/assets/logo-slack.svg' })).statusCode, 404);
});
