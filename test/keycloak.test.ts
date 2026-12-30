import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from 'node:crypto';
import { test } from 'node:test';
import { createVerifier, discoveryJwks, rolesIn } from '../src/auth/oidc.ts';
import { buildApp } from '../src/app.ts';
import { keycloakAdmin, keycloakServiceAdmin } from '../src/keycloak/admin.ts';
import { memoryEventStore } from '../src/events/store.ts';
import { loadVocabulary } from '../src/events/envelope.ts';
import { peopleRoutes } from '../src/people-api.ts';
import { createAgent, createOrganization, disableOrganizationAgents, listAgents, organizationByAlias, setAgentEnabled } from '../src/keycloak/agents.ts';
import { configure, loadSuite, BROWSER_FLOW, CREATE_ONLY_FLOW, MODEL_GATEWAY_AUDIENCE } from '../src/keycloak/configure.ts';
import { ensureModelScope, modelScopeName } from '../src/keycloak/model-scopes.ts';
import { getOrgProvider, removeOrgProvider, SAML_PROFILE, setOrgProvider, setOrgSamlProvider } from '../src/keycloak/org-provider.ts';
import { addMember, grantRole, lookupByEmail, lookupBySub, revokeRole } from '../src/keycloak/people.ts';
import { clientSecrets, secretVariable } from '../src/keycloak/secrets.ts';
import { NOT_ADDABLE, keycloakDirectory } from '../src/admin/directory.ts';
import { migrateRoles } from '../src/keycloak/migrate-roles.ts';

// Against a real Keycloak 26 when KEYCLOAK_URL is set (CI starts one; locally: docker run, see README.md).
const url = process.env.KEYCLOAK_URL;
const skip = !url && 'KEYCLOAK_URL is not set';
const run = `t${Date.now().toString(36)}`;
// The suite's realm definition in a realm of its own for each run, deleted afterwards: a developer's Keycloak keeps
// its realm `suite` (with their redirect addresses, organizations and people) untouched.
const suite = { ...loadSuite(), realm: `suite-test-${run}` };
const issuer = `${url}/realms/${suite.realm}`;
const admin = keycloakAdmin({ url: url ?? 'http://localhost', username: process.env.KEYCLOAK_ADMIN_USERNAME ?? 'admin', password: process.env.KEYCLOAK_ADMIN_PASSWORD ?? 'admin' });
const R = `/${suite.realm}`;

const tokenRequest = (form: Record<string, string>) =>
  fetch(`${issuer}/protocol/openid-connect/token`, { method: 'POST', body: new URLSearchParams(form) }).then(async (r) => ({ status: r.status, body: (await r.json()) as Record<string, unknown> }));

function agentAssertion(clientId: string, key: KeyObject, kid: string): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'RS256', typ: 'JWT', kid });
  const body = b64({ iss: clientId, sub: clientId, aud: issuer, jti: randomUUID(), iat: now, exp: now + 60 });
  return `${head}.${body}.${sign('sha256', Buffer.from(`${head}.${body}`), key).toString('base64url')}`;
}
const agentToken = (clientId: string, key: KeyObject, kid: string) =>
  tokenRequest({
    grant_type: 'client_credentials',
    client_id: clientId,
    client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    client_assertion: agentAssertion(clientId, key, kid),
    // As every app and agent asks (docs/plan-role-per-organizacja.md): the organization claim comes only with it.
    scope: 'organization:*',
  });

/**
 * Where the browser sign-in goes for an e-mail (DI1: no password page): the provider alias of the broker redirect after
 * the e-mail-first page, or `password` when Keycloak shows a password form instead.
 */
async function signInGoesTo(email: string): Promise<string> {
  const auth = new URL(`${issuer}/protocol/openid-connect/auth`);
  auth.search = new URLSearchParams({
    client_id: 'di-decision-mcp', response_type: 'code', scope: 'openid', redirect_uri: 'http://127.0.0.1:33418/callback',
    code_challenge_method: 'S256', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  }).toString();
  const page = await fetch(auth);
  const html = await page.text();
  const action = /action="([^"]+)"/.exec(html)?.[1]?.replaceAll('&amp;', '&');
  assert.ok(action && /name="username"/.test(html) && !/name="password"/.test(html), 'the first page asks only for the e-mail');
  const cookie = page.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  const next = await fetch(action, { method: 'POST', redirect: 'manual', headers: { cookie }, body: new URLSearchParams({ username: email }) });
  const broker = /\/broker\/([^/]+)\/login/.exec(next.headers.get('location') ?? '')?.[1];
  if (broker) return broker;
  return /name="password"/.test(await next.text()) ? 'password' : `status ${next.status}`;
}

/**
 * A device sign-in (RFC 8628, PKCE) as `qa login` does it, with the browser step done through Keycloak's pages: the
 * user code page if shown, the username and password pages and a consent page if shown. The suite's browser flow has
 * no password page (DI1), so a caller binds the client to Keycloak's built-in `browser` flow first. Never leaves
 * Keycloak. Returns the token answer of the first poll after the browser step.
 */
async function deviceSignIn(clientId: string, scope: string, username: string, password: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const started = await fetch(`${issuer}/protocol/openid-connect/auth/device`, {
    method: 'POST',
    body: new URLSearchParams({ client_id: clientId, scope, code_challenge: challenge, code_challenge_method: 'S256' }),
  }).then(async (r) => ({ status: r.status, body: (await r.json()) as Record<string, unknown> }));
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const jar = new Map<string, string>();
  const browse = async (address: string, form?: Record<string, string>): Promise<string> => {
    let next: string | null = address;
    let body: URLSearchParams | undefined = form && new URLSearchParams(form);
    for (let hops = 0; next && hops < 10; hops++) {
      const res: Response = await fetch(next, {
        method: body ? 'POST' : 'GET', redirect: 'manual', body,
        headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
      });
      for (const c of res.headers.getSetCookie()) {
        const [pair] = c.split(';');
        const at = pair!.indexOf('=');
        jar.set(pair!.slice(0, at), pair!.slice(at + 1));
      }
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        next = new URL(location, next).toString();
        assert.equal(new URL(next).origin, new URL(issuer).origin, `the device sign-in left Keycloak for ${new URL(next).host}`);
        body = undefined;
        continue;
      }
      return res.text();
    }
    throw new Error('too many redirects in the device sign-in');
  };
  const actionOf = (html: string) => {
    const action = /<form[^>]*action="([^"]+)"/.exec(html)?.[1]?.replaceAll('&amp;', '&');
    assert.ok(action, `a form on the page: ${html.slice(0, 300)}`);
    return new URL(action, issuer).toString();
  };
  let html = await browse(String(started.body.verification_uri_complete));
  for (let step = 0; step < 6; step++) {
    if (/name="device_user_code"/.test(html)) html = await browse(actionOf(html), { device_user_code: String(started.body.user_code) });
    else if (/name="password"/.test(html)) html = await browse(actionOf(html), { username, password, credentialId: '' });
    else if (/name="username"/.test(html)) html = await browse(actionOf(html), { username });
    else if (/name="accept"/.test(html)) html = await browse(actionOf(html), { accept: 'Yes' });
    else break;
  }

  return tokenRequest({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: clientId, device_code: String(started.body.device_code), code_verifier: verifier });
}

/** Redirect addresses of a product client in the shared realm `suite`, or null when that realm does not exist yet. */
async function sharedRedirects(clientId: string): Promise<string[] | null> {
  const realms = await admin.call<{ realm: string }[]>('GET', '');
  if (!realms.some((r) => r.realm === 'suite')) return null;
  const [c] = await admin.call<{ redirectUris?: string[] }[]>('GET', `/suite/clients?clientId=${clientId}`);
  return c?.redirectUris ?? [];
}

test('the suite realm on a real Keycloak: people, organizations, product roles and agents', { skip }, async (t) => {
  // A developer's local Keycloak holds the realm `suite` with their redirect addresses; the test must not touch it.
  const before = await sharedRedirects('di-release-control');
  t.after(async () => {
    await admin.call('DELETE', R);
    assert.deepEqual(await sharedRedirects('di-release-control'), before, 'the test changed the shared realm suite');
  });

  await t.test('configure is idempotent and keeps email to DI3 clients', async () => {
    await configure(admin, suite, {});
    await configure(admin, suite, {});
    const scopesOf = async (clientId: string) => {
      const [c] = await admin.call<{ id: string }[]>('GET', `${R}/clients?clientId=${clientId}`);
      return (await admin.call<{ name: string }[]>('GET', `${R}/clients/${c!.id}/default-client-scopes`)).map((s) => s.name).sort();
    };
    assert.ok(!(await scopesOf('di-release')).includes('email'));
    assert.ok((await scopesOf('di-channels')).includes('email'));
    assert.ok((await scopesOf('di-release')).includes('suite-identity'));
    // `singleOrganization` (step 4 of docs/plan-administrator-firmy.md) is for the console only, never in Keycloak.
    const [decision] = await admin.call<Record<string, unknown>[]>('GET', `${R}/clients?clientId=di-decision`);
    assert.doesNotMatch(JSON.stringify(decision), /singleOrganization/);
    const realm = await admin.call<{ loginTheme?: string }>('GET', R);
    assert.equal(realm.loginTheme, 'suite', "the suite's sign-in theme (keycloak/themes/suite)");
  });

  // DI3: a person from Google has no username of their own, and Keycloak would make it their e-mail, which then goes to
  // every application as `preferred_username` (checked live on 2026-11-25). The username comes from the provider's
  // subject instead, and a person cannot change it at the first sign-in.
  await t.test('people from an identity provider never get their e-mail as username', async () => {
    const google = { GOOGLE_CLIENT_ID: 'dummy-client.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'dummy-secret' };
    await configure(admin, suite, google);
    await configure(admin, suite, google);
    const mappers = await admin.call<{ name: string; identityProviderMapper: string; config: Record<string, string> }[]>(
      'GET', `${R}/identity-provider/instances/google/mappers`,
    );
    const username = mappers.filter((m) => m.identityProviderMapper === 'oidc-username-idp-mapper');
    assert.equal(username.length, 1, 'one username mapper, also after a second configure');
    assert.deepEqual(username[0]!.config, { template: '${ALIAS}.${CLAIM.sub}', syncMode: 'FORCE' });
    const profile = await admin.call<{ attributes: { name: string; permissions?: { edit?: string[] } }[] }>('GET', `${R}/users/profile`);
    assert.deepEqual(profile.attributes.find((a) => a.name === 'username')?.permissions?.edit, ['admin']);
  });

  // A person with a password and a public test client exist only in this test: the suite realm has no password login.
  await createOrganization(admin, { realm: suite.realm, alias: run, name: `Test ${run}`, domain: `${run}.test` });

  // Found on the first server (2026-12-08): Keycloak's search matches the name, not the alias, so an organization
  // `di` named "Delivery Intelligence" was "not found" by add-member, role grant and the console.
  await t.test('an organization is found by its alias also when the name does not contain it', async () => {
    const alias = `x${run.replace(/-/g, '')}`.slice(0, 30);
    const id = await createOrganization(admin, { realm: suite.realm, alias, name: 'Delivery Intelligence' });
    assert.equal((await organizationByAlias(admin, suite.realm, alias)).id, id);
    await assert.rejects(organizationByAlias(admin, suite.realm, `${alias}-none`), /does not exist/);
    await admin.call('DELETE', `${R}/organizations/${id}`);
  });
  const person = await admin.create(`${R}/users`, {
    username: `ola-${run}`,
    email: `ola@${run}.test`,
    firstName: 'Ola',
    lastName: 'Nowak',
    enabled: true,
    emailVerified: true,
    credentials: [{ type: 'password', value: 'test-only', temporary: false }],
  });
  await t.test('people commands: add to an organization by e-mail, grant and revoke a product role', async () => {
    assert.equal(await addMember(admin, { realm: suite.realm, organization: run, who: `ola@${run}.test` }), true);
    assert.equal(await addMember(admin, { realm: suite.realm, organization: run, who: `ola-${run}` }), false);
    await grantRole(admin, { realm: suite.realm, who: person, role: 'di-release:editor' });
    await grantRole(admin, { realm: suite.realm, who: person, role: 'di-release:viewer' });
    await revokeRole(admin, { realm: suite.realm, who: person, role: 'di-release:viewer' });
    await assert.rejects(grantRole(admin, { realm: suite.realm, who: person, role: 'di-release:owner' }), /HTTP 404/);
    await assert.rejects(grantRole(admin, { realm: suite.realm, who: 'nobody@nowhere.test', role: 'di-release:viewer' }), /no single person/);
  });
  const login = `test-login-${run}`;
  await admin.create(`${R}/clients`, { clientId: login, publicClient: true, directAccessGrantsEnabled: true, standardFlowEnabled: false });

  await t.test('a person token carries sub, name, organization and product roles, no email by default', async () => {
    const res = await tokenRequest({ grant_type: 'password', client_id: login, username: `ola-${run}`, password: 'test-only', scope: 'openid organization:*' });
    assert.equal(res.status, 200);
    const verifier = createVerifier({ issuer, audience: 'di-release', authorizedParties: [login], fetchJwks: discoveryJwks(issuer) });
    const id = await verifier.verify(String(res.body.access_token));
    assert.equal(id.kind, 'person');
    assert.equal(id.sub, person);
    assert.equal(id.name, 'Ola Nowak');
    assert.deepEqual(id.organizations, [run]);
    assert.deepEqual(id.roles, ['editor']);
    assert.equal(id.email, undefined);
    // Product roles also in the ID token, for apps that read roles from it (DI Release Control).
    const idClaims = JSON.parse(Buffer.from(String(res.body.id_token).split('.')[1] ?? '', 'base64url').toString()) as Record<string, unknown>;
    assert.deepEqual((idClaims.resource_access as Record<string, { roles: string[] }>)['di-release']?.roles, ['editor']);
    // With the organization roles mapper the claim is an object keyed by alias (docs/plan-role-per-organizacja.md).
    assert.deepEqual(Object.keys(idClaims.organization as Record<string, unknown>), [run]);
    // Without being an authorized party, the same token is refused by di-release.
    const strict = createVerifier({ issuer, audience: 'di-release', fetchJwks: discoveryJwks(issuer) });
    await assert.rejects(strict.verify(String(res.body.access_token)), /issued to another application/);
  });

  // Roles per organization (docs/plan-role-per-organizacja.md, step 3): Keycloak 26.7 organization groups with role
  // mappings, a person in two organizations, asked as the apps ask (organization:*). Pins the claim shape the apps read.
  await t.test('roles from organization groups come per organization, only under organization.<alias>', async (st) => {
    const other = `${run}-b`;
    await createOrganization(admin, { realm: suite.realm, alias: other, name: `Test ${other}`, domain: `${other}.test` });
    assert.equal(await addMember(admin, { realm: suite.realm, organization: other, who: `ola@${run}.test` }), true);
    const clientId = async (name: string) => (await admin.call<{ id: string }[]>('GET', `${R}/clients?clientId=${name}`))[0]!.id;
    const release = await clientId('di-release');
    const inGroup = async (alias: string, role: string) => {
      const org = await organizationByAlias(admin, suite.realm, alias);
      const group = await admin.create(`${R}/organizations/${org.id}/groups`, { name: `di-release-${role}` });
      const roleRep = await admin.call<Record<string, unknown>>('GET', `${R}/clients/${release}/roles/${role}`);
      await admin.call('POST', `${R}/organizations/${org.id}/groups/${group}/role-mappings/clients/${release}`, [roleRep]);
      await admin.call('PUT', `${R}/organizations/${org.id}/groups/${group}/members/${person}`);
    };
    // Whatever happens below, the tests after this one see the person in one organization and without groups.
    const own = await organizationByAlias(admin, suite.realm, run);
    st.after(async () => {
      for (const g of await admin.call<{ id: string }[]>('GET', `${R}/organizations/${own.id}/groups`)) await admin.call('DELETE', `${R}/organizations/${own.id}/groups/${g.id}`);
      const second = await organizationByAlias(admin, suite.realm, other);
      await admin.call('DELETE', `${R}/organizations/${second.id}`).catch(() => {});
    });
    await inGroup(run, 'admin');
    await inGroup(other, 'viewer');
    const res = await tokenRequest({ grant_type: 'password', client_id: login, username: `ola-${run}`, password: 'test-only', scope: 'openid organization:*' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const claimsOf = (jwt: unknown) => JSON.parse(Buffer.from(String(jwt).split('.')[1] ?? '', 'base64url').toString()) as Record<string, unknown>;
    for (const claims of [claimsOf(res.body.access_token), claimsOf(res.body.id_token)]) {
      const org = claims.organization as Record<string, { resource_access?: Record<string, { roles: string[] }> }>;
      assert.deepEqual(org[run]?.resource_access?.['di-release']?.roles, ['admin'], JSON.stringify(claims.organization));
      assert.deepEqual(org[other]?.resource_access?.['di-release']?.roles, ['viewer']);
      // Never in the plain resource_access: there only the realm-wide role (editor, granted above).
      assert.deepEqual((claims.resource_access as Record<string, { roles: string[] }>)['di-release']?.roles, ['editor']);
    }
    const verifier = createVerifier({ issuer, audience: 'di-release', authorizedParties: [login], fetchJwks: discoveryJwks(issuer) });
    const id = await verifier.verify(String(res.body.access_token));
    assert.deepEqual(rolesIn(id, run), ['admin']);
    assert.deepEqual(rolesIn(id, other), ['viewer']);
    // Leaving an organization takes its roles away; the other organization's stay.
    const otherOrg = await organizationByAlias(admin, suite.realm, other);
    await admin.call('DELETE', `${R}/organizations/${otherOrg.id}/members/${person}`);
    const after = await tokenRequest({ grant_type: 'password', client_id: login, username: `ola-${run}`, password: 'test-only', scope: 'openid organization:*' });
    const left = claimsOf(after.body.access_token).organization as Record<string, { resource_access?: Record<string, { roles: string[] }> }>;
    assert.deepEqual(Object.keys(left), [run]);
    assert.deepEqual(left[run]?.resource_access?.['di-release']?.roles, ['admin']);
  });

  // The remote MCP server of pdi (dbqm45/pdi docs/plan-mcp-zdalny.md) is a resource server of DI Decision; Claude Code
  // signs in through this public client with PKCE on a fixed loopback port.
  await t.test('the MCP client of DI Decision is public with PKCE, and its token is only for DI Decision, without email', async () => {
    const [c] = await admin.call<(Record<string, unknown> & { id: string })[]>('GET', `${R}/clients?clientId=di-decision-mcp`);
    assert.ok(c, 'client di-decision-mcp exists');
    assert.equal(c.publicClient, true);
    assert.equal(c.serviceAccountsEnabled, false);
    assert.equal(c.directAccessGrantsEnabled, false);
    assert.equal(c.implicitFlowEnabled, false);
    assert.equal(c.fullScopeAllowed, false);
    assert.equal((c.attributes as Record<string, string>)['pkce.code.challenge.method'], 'S256');
    assert.deepEqual([...(c.redirectUris as string[])].sort(), ['http://127.0.0.1:33418/callback', 'http://localhost:33418/callback']);
    const scopes = (await admin.call<{ name: string }[]>('GET', `${R}/clients/${c.id}/default-client-scopes`)).map((s) => s.name);
    assert.ok(!scopes.includes('email'));
    // MCP clients ask for offline_access (SEP-2207), with a short offline session (owner's decision 2026-11-25: 24 h
    // without use, 14 days at most), and for organization:* (roles per organization, docs/plan-role-per-organizacja.md);
    // no phone, address or other realm default.
    const optional = await admin.call<{ name: string }[]>('GET', `${R}/clients/${c.id}/optional-client-scopes`);
    assert.deepEqual(optional.map((s) => s.name).sort(), ['offline_access', 'organization']);
    // Every product client keeps the organization scope its app asks for (organization:*).
    for (const product of suite.clients.filter((p) => p.clientId !== 'di-identity')) {
      const [pc] = await admin.call<{ id: string }[]>('GET', `${R}/clients?clientId=${product.clientId}`);
      const names = (await admin.call<{ name: string }[]>('GET', `${R}/clients/${pc!.id}/optional-client-scopes`)).map((s) => s.name);
      assert.ok(names.includes('organization'), `${product.clientId} has the organization scope`);
    }
    assert.equal((c.attributes as Record<string, string>)['client.offline.session.idle.timeout'], '86400');
    assert.equal((c.attributes as Record<string, string>)['client.offline.session.max.lifespan'], '1209600');
    const realm = await admin.call<{ offlineSessionMaxLifespanEnabled: boolean }>('GET', R);
    assert.equal(realm.offlineSessionMaxLifespanEnabled, true, 'without it Keycloak ignores the client maximum');

    await grantRole(admin, { realm: suite.realm, who: person, role: 'di-decision:viewer' });
    const claims = await admin.call<Record<string, unknown>>(
      'GET', `${R}/clients/${c.id}/evaluate-scopes/generate-example-access-token?userId=${person}&scope=openid`,
    );
    assert.equal(claims.azp, 'di-decision-mcp');
    assert.deepEqual([claims.aud].flat(), ['di-decision']);
    // Only DI Decision's roles, although the person also has a role in DI Release.
    assert.deepEqual(claims.resource_access, { 'di-decision': { roles: ['viewer'] } });
    // Without organization:* no organization claim: it comes only from the built-in organization scope
    // (docs/plan-role-per-organizacja.md), which pdi advertises to MCP clients.
    assert.equal(claims.organization, undefined);
    assert.equal(claims.email, undefined);
    await revokeRole(admin, { realm: suite.realm, who: person, role: 'di-decision:viewer' });
  });

  // `qa login` of DI Quality (dbqm45/qa-platform): a device code typed in the browser (RFC 8628), no redirect flow.
  await t.test('the DI Quality CLI signs in with a device code, and its token is only for DI Quality, without email', async () => {
    const [c] = await admin.call<(Record<string, unknown> & { id: string })[]>('GET', `${R}/clients?clientId=di-quality-cli`);
    assert.ok(c, 'client di-quality-cli exists');
    assert.equal(c.publicClient, true);
    assert.equal(c.standardFlowEnabled, false, 'no redirect addresses, so no browser redirect flow');
    assert.equal(c.directAccessGrantsEnabled, false);
    assert.equal(c.serviceAccountsEnabled, false);
    assert.equal(c.fullScopeAllowed, false);
    assert.equal((c.attributes as Record<string, string>)['oauth2.device.authorization.grant.enabled'], 'true');
    // Public clients always use PKCE (S256), the device grant included: qa sends a challenge with the request and the
    // verifier with every poll.
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const device = (clientId: string) =>
      fetch(`${issuer}/protocol/openid-connect/auth/device`, {
        method: 'POST',
        body: new URLSearchParams({ client_id: clientId, scope: 'openid organization:*', code_challenge: challenge, code_challenge_method: 'S256' }),
      })
        .then(async (r) => ({ status: r.status, body: (await r.json()) as Record<string, unknown> }));
    const started = await device('di-quality-cli');
    assert.equal(started.status, 200, JSON.stringify(started.body));
    assert.ok(started.body.device_code && started.body.user_code && String(started.body.verification_uri).startsWith(issuer));
    const early = await tokenRequest({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: 'di-quality-cli', device_code: String(started.body.device_code), code_verifier: verifier });
    assert.equal(early.body.error, 'authorization_pending');
    // Other public clients keep their own flow only.
    assert.equal((await device('di-decision-mcp')).status, 400);
    const scopes = (await admin.call<{ name: string }[]>('GET', `${R}/clients/${c.id}/default-client-scopes`)).map((s) => s.name);
    assert.ok(!scopes.includes('email'));
    const optional = await admin.call<{ name: string }[]>('GET', `${R}/clients/${c.id}/optional-client-scopes`);
    assert.deepEqual(optional.map((s) => s.name), ['organization'], 'no offline_access');

    await grantRole(admin, { realm: suite.realm, who: person, role: 'di-quality:editor' });
    const claims = await admin.call<Record<string, unknown>>(
      'GET', `${R}/clients/${c.id}/evaluate-scopes/generate-example-access-token?userId=${person}&scope=openid`,
    );
    assert.equal(claims.azp, 'di-quality-cli');
    assert.deepEqual([claims.aud].flat(), ['di-quality']);
    assert.deepEqual(claims.resource_access, { 'di-quality': { roles: ['editor'] } });
    assert.equal(claims.email, undefined);
    await revokeRole(admin, { realm: suite.realm, who: person, role: 'di-quality:editor' });
  });

  // `qa login --organization <alias>` (dbqm45/qa-platform#22, step 5 of docs/plan-wielodostepnosc.md in dbqm45/di-quality):
  // a person in two organizations asks for `openid organization:<alias>` and must get that organization alone, with its
  // roles, also after a refresh. DI Quality 0.2.0 refuses a person token naming several (409), so this shape is relied
  // on. docs/plan-role-per-organizacja.md saw both an empty object and the right claim for this scope; this pins it.
  await t.test('qa login --organization: a device sign-in for one organization carries that one alone, also refreshed', async (st) => {
    const other = `${run}-q`;
    await createOrganization(admin, { realm: suite.realm, alias: other, name: `Test ${other}`, domain: `${other}.test` });
    assert.equal(await addMember(admin, { realm: suite.realm, organization: other, who: `ola@${run}.test` }), true);
    const [cli] = await admin.call<{ id: string }[]>('GET', `${R}/clients?clientId=di-quality`);
    const quality = cli!.id;
    const inGroup = async (alias: string, role: string) => {
      const org = await organizationByAlias(admin, suite.realm, alias);
      const group = await admin.create(`${R}/organizations/${org.id}/groups`, { name: `di-quality-${role}` });
      const roleRep = await admin.call<Record<string, unknown>>('GET', `${R}/clients/${quality}/roles/${role}`);
      await admin.call('POST', `${R}/organizations/${org.id}/groups/${group}/role-mappings/clients/${quality}`, [roleRep]);
      await admin.call('PUT', `${R}/organizations/${org.id}/groups/${group}/members/${person}`);
    };
    // Whatever happens below, the tests after this one see the person in one organization and without groups.
    const own = await organizationByAlias(admin, suite.realm, run);
    st.after(async () => {
      for (const g of await admin.call<{ id: string }[]>('GET', `${R}/organizations/${own.id}/groups`)) await admin.call('DELETE', `${R}/organizations/${own.id}/groups/${g.id}`);
      const second = await organizationByAlias(admin, suite.realm, other);
      await admin.call('DELETE', `${R}/organizations/${second.id}`).catch(() => {});
    });
    await inGroup(run, 'editor');
    await inGroup(other, 'admin');
    // The suite's browser flow sends a person with a password to Google (DI1); for this test only, the CLI client signs
    // in on Keycloak's built-in password pages, as the manual check of qa-platform#22 did. The token is the same.
    const [cliClient] = await admin.call<(Record<string, unknown> & { id: string })[]>('GET', `${R}/clients?clientId=di-quality-cli`);
    const builtIn = (await admin.call<{ id: string; alias: string }[]>('GET', `${R}/authentication/flows`)).find((f) => f.alias === 'browser');
    assert.ok(cliClient && builtIn);
    const overrides = cliClient.authenticationFlowBindingOverrides ?? {};
    await admin.call('PUT', `${R}/clients/${cliClient.id}`, { ...cliClient, authenticationFlowBindingOverrides: { ...overrides, browser: builtIn.id } });
    st.after(async () => {
      const [now] = await admin.call<(Record<string, unknown> & { id: string })[]>('GET', `${R}/clients?clientId=di-quality-cli`);
      await admin.call('PUT', `${R}/clients/${cliClient.id}`, { ...now, authenticationFlowBindingOverrides: overrides });
    });

    type Claims = { azp?: string; organization?: Record<string, { resource_access?: Record<string, { roles: string[] }> }> };
    const claimsOf = (jwt: unknown) => JSON.parse(Buffer.from(String(jwt).split('.')[1] ?? '', 'base64url').toString()) as Claims;
    const signIn = async (scope: string) => {
      const tokens = await deviceSignIn('di-quality-cli', scope, `ola-${run}`, 'test-only');
      assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
      return tokens.body;
    };
    const rolesByOrganization = (claims: Claims) =>
      Object.fromEntries(Object.entries(claims.organization ?? {}).map(([alias, o]) => [alias, o.resource_access?.['di-quality']?.roles ?? []]));

    // As qa asks without --organization: both organizations, each with its own role.
    assert.deepEqual(rolesByOrganization(claimsOf((await signIn('openid organization:*')).access_token)), { [run]: ['editor'], [other]: ['admin'] });

    for (const [alias, role] of [[run, 'editor'], [other, 'admin']] as const) {
      const tokens = await signIn(`openid organization:${alias}`);
      const first = claimsOf(tokens.access_token);
      assert.equal(first.azp, 'di-quality-cli');
      assert.deepEqual(rolesByOrganization(first), { [alias]: [role] }, `${alias}: ${JSON.stringify(first.organization)}`);
      assert.ok(String(tokens.scope).split(' ').includes(`organization:${alias}`), String(tokens.scope));
      // qa refreshes without a scope parameter (the session keeps the one asked at sign-in): twice, as qa-platform#22 did.
      let refresh = String(tokens.refresh_token);
      for (const round of [1, 2]) {
        const again = await tokenRequest({ grant_type: 'refresh_token', client_id: 'di-quality-cli', refresh_token: refresh });
        assert.equal(again.status, 200, JSON.stringify(again.body));
        assert.deepEqual(rolesByOrganization(claimsOf(again.body.access_token)), { [alias]: [role] }, `${alias}, refresh ${round}`);
        refresh = String(again.body.refresh_token);
      }
      // The same token, as DI Quality reads it: exactly one organization where the person sends runs.
      const verifier = createVerifier({ issuer, audience: 'di-quality', authorizedParties: ['di-quality-cli'], fetchJwks: discoveryJwks(issuer) });
      const id = await verifier.verify(String(tokens.access_token));
      assert.deepEqual(id.organizations, [alias]);
      assert.deepEqual(rolesIn(id, alias), [role]);
    }
  });

  // `tf login` of DI Agent Factory (dbqm45/tf, S4): a device code like qa login, but for DI Decision (pdi's read API)
  // and with a short offline session (owner's decision 2026-12-07: as di-decision-mcp).
  await t.test('the DI Agent Factory CLI signs in with a device code, for DI Decision only, with a short offline session', async () => {
    const [c] = await admin.call<(Record<string, unknown> & { id: string })[]>('GET', `${R}/clients?clientId=di-agent-factory-cli`);
    assert.ok(c, 'client di-agent-factory-cli exists');
    assert.equal(c.publicClient, true);
    assert.equal(c.standardFlowEnabled, false, 'no redirect addresses, so no browser redirect flow');
    assert.equal(c.directAccessGrantsEnabled, false);
    assert.equal(c.serviceAccountsEnabled, false);
    assert.equal(c.fullScopeAllowed, false);
    const attributes = c.attributes as Record<string, string>;
    assert.equal(attributes['oauth2.device.authorization.grant.enabled'], 'true');
    assert.equal(attributes['client.offline.session.idle.timeout'], '86400');
    assert.equal(attributes['client.offline.session.max.lifespan'], '1209600');
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const started = await fetch(`${issuer}/protocol/openid-connect/auth/device`, {
      method: 'POST',
      body: new URLSearchParams({
        client_id: 'di-agent-factory-cli', scope: 'openid organization:* offline_access', code_challenge: challenge, code_challenge_method: 'S256',
      }),
    }).then(async (r) => ({ status: r.status, body: (await r.json()) as Record<string, unknown> }));
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const early = await tokenRequest({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: 'di-agent-factory-cli', device_code: String(started.body.device_code), code_verifier: verifier });
    assert.equal(early.body.error, 'authorization_pending');
    const scopes = (await admin.call<{ name: string }[]>('GET', `${R}/clients/${c.id}/default-client-scopes`)).map((s) => s.name);
    assert.ok(!scopes.includes('email'));
    const optional = await admin.call<{ name: string }[]>('GET', `${R}/clients/${c.id}/optional-client-scopes`);
    assert.deepEqual(optional.map((s) => s.name).sort(), ['offline_access', 'organization']);

    await grantRole(admin, { realm: suite.realm, who: person, role: 'di-decision:editor' });
    const claims = await admin.call<Record<string, unknown>>(
      'GET', `${R}/clients/${c.id}/evaluate-scopes/generate-example-access-token?userId=${person}&scope=openid`,
    );
    assert.equal(claims.azp, 'di-agent-factory-cli');
    // DI Identity and DI Definition are extra audiences without any of their roles (AN16 step 2, AN12 step 4): `tf
    // update` reads the agent permissions matrix and tf's intake a story's accepted findings with this token. A mapper
    // of an audience no longer listed goes at the next configure.
    assert.deepEqual([claims.aud].flat().sort(), ['di-decision', 'di-definition', 'di-identity']);
    assert.deepEqual(claims.resource_access, { 'di-decision': { roles: ['editor'] } });
    const mapperNames = async () => (await admin.call<{ name: string }[]>('GET', `${R}/clients/${c.id}/protocol-mappers/models`)).map((m) => m.name).sort();
    assert.ok((await mapperNames()).includes('audience-di-identity'));
    assert.ok((await mapperNames()).includes('audience-di-definition'));
    await admin.call('POST', `${R}/clients/${c.id}/protocol-mappers/models`, {
      name: 'audience-di-release', protocol: 'openid-connect', protocolMapper: 'oidc-audience-mapper',
      config: { 'included.client.audience': 'di-release', 'access.token.claim': 'true' },
    });
    await configure(admin, suite, {});
    assert.deepEqual((await mapperNames()).filter((n) => n.startsWith('audience-')), ['audience-di-definition', 'audience-di-identity']);
    assert.equal(claims.email, undefined);
    await revokeRole(admin, { realm: suite.realm, who: person, role: 'di-decision:editor' });
  });

  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = `k-${run}`;
  const publicJwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid };
  const base = { realm: suite.realm, organization: run, owner: person, purpose: 'architect persona of the factory', publicJwk, tokenSeconds: suite.agentTokenSeconds };

  await t.test('agent rules: never admin, owner must be a member', async () => {
    await assert.rejects(createAgent(admin, { ...base, persona: 'boss', roles: ['di-decision:admin'] }), /never gets the admin role/);
    await assert.rejects(createAgent(admin, { ...base, persona: 'stray', owner: randomUUID(), roles: [] }), /not a member/);
    await assert.rejects(createAgent(admin, { ...base, persona: 'leaky', publicJwk: { ...publicJwk, d: 'x' }, roles: [] }), /public RSA JWK/);
  });

  const agent = await createAgent(admin, { ...base, persona: 'tomasz', roles: ['di-decision:viewer'] });

  await t.test('an agent signs in with private_key_jwt and gets a 10-minute token with kind and owner', async () => {
    const res = await agentToken(agent.clientId, privateKey, kid);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.expires_in, 600);
    assert.equal(res.body.refresh_token, undefined);
    const verifier = createVerifier({ issuer, audience: 'di-decision', fetchJwks: discoveryJwks(issuer) });
    const id = await verifier.verify(String(res.body.access_token));
    assert.equal(id.kind, 'agent');
    assert.equal(id.sub, agent.sub);
    assert.equal(id.owner, person);
    assert.deepEqual(id.organizations, [run]);
    // An agent's roles come from its organization's role groups (docs/plan-role-per-organizacja.md, step 4).
    assert.deepEqual(id.roles, []);
    assert.deepEqual(rolesIn(id, run), ['viewer']);
    assert.equal(id.email, undefined);
  });

  await t.test('an assertion cannot be used twice', async () => {
    const assertion = agentAssertion(agent.clientId, privateKey, kid);
    const form = { grant_type: 'client_credentials', client_id: agent.clientId, client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: assertion };
    assert.equal((await tokenRequest(form)).status, 200);
    assert.equal((await tokenRequest(form)).status, 400);
  });

  // The admin console (docs/plan-admin-console.md) acts with the di-identity service account, never the master admin.
  // Keycloak 26.4 answers 403 to the organizations API without manage-realm, even to reads (checked 2026-11-25).
  await t.test('the di-identity service account can do what the admin console does', async () => {
    const secrets = await clientSecrets(admin, suite);
    const service = keycloakServiceAdmin({ url: url!, realm: suite.realm, clientId: 'di-identity', clientSecret: secrets.get(secretVariable('di-identity'))! });
    const org = await organizationByAlias(service, suite.realm, run);
    const members = await service.call<{ id: string }[]>('GET', `${R}/organizations/${org.id}/members?max=100`);
    assert.ok(members.some((m) => m.id === person));
    await grantRole(service, { realm: suite.realm, who: person, role: 'di-definition:viewer' });
    await revokeRole(service, { realm: suite.realm, who: person, role: 'di-definition:viewer' });
    // Roles per organization through the console (step 4): only in this organization, made on first use.
    const products = Object.fromEntries(suite.clients.filter((c) => c.clientId !== 'di-identity').map((c) => [c.clientId, c.roles]));
    const directory = keycloakDirectory(service, suite.realm, products);
    await directory.grant(run, person, 'di-definition:editor');
    await directory.grant(run, person, 'di-definition:editor');
    const ola = (await directory.people(run)).find((p) => p.id === person)!;
    assert.ok(ola.roles.includes('di-definition:editor'));
    assert.ok(ola.legacyRoles.includes('di-release:editor'), 'the realm-wide role granted above shows as legacy');
    assert.deepEqual((await directory.roleHolders(run)).roles['di-definition:editor']?.people, [person]);
    const res = await tokenRequest({ grant_type: 'password', client_id: login, username: `ola-${run}`, password: 'test-only', scope: 'openid organization:*' });
    // The test client is not di-definition, and a group role adds no audience; read the claim itself.
    const claims = JSON.parse(Buffer.from(String(res.body.access_token).split('.')[1] ?? '', 'base64url').toString()) as { organization: Record<string, { resource_access?: Record<string, { roles: string[] }> }> };
    assert.deepEqual(claims.organization[run]?.resource_access?.['di-definition']?.roles, ['editor']);
    await directory.revoke(run, person, 'di-definition:editor');
    await directory.revoke(run, person, 'di-definition:editor');
    assert.ok(!(await directory.people(run)).find((p) => p.id === person)!.roles.includes('di-definition:editor'));
    await assert.rejects(directory.grant(run, randomUUID(), 'di-definition:viewer'), /not a member/);
    assert.ok((await listAgents(service, suite.realm, run)).some((a) => a.clientId === agent.clientId));
    await setAgentEnabled(service, suite.realm, agent.clientId, false);
    await setAgentEnabled(service, suite.realm, agent.clientId, true);
  });

  // AC2 step 1 (docs/plan-admin-console-ac2.md): role counts per organization, read per role (not per person); the
  // users of a role include agents' service accounts, and holders outside the organization are not counted.
  await t.test('the Applications page counts the people and agents of the organization in each product role', async () => {
    const secrets = await clientSecrets(admin, suite);
    const service = keycloakServiceAdmin({ url: url!, realm: suite.realm, clientId: 'di-identity', clientSecret: secrets.get(secretVariable('di-identity'))! });
    const products = Object.fromEntries(suite.clients.filter((c) => c.clientId !== 'di-identity').map((c) => [c.clientId, c.roles]));
    const outsider = await admin.create(`${R}/users`, { username: `outsider-${run}`, enabled: true });
    await grantRole(admin, { realm: suite.realm, who: outsider, role: 'di-release:editor' });
    // Only roles held through the organization's groups count (step 6): the person's realm-wide editor does not,
    // the same role given in the organization does.
    const directory = keycloakDirectory(service, suite.realm, products);
    assert.deepEqual((await directory.roleHolders(run)).roles['di-release:editor'], { people: [], agents: [] });
    await directory.grant(run, person, 'di-release:editor');
    const { roles, complete } = await directory.roleHolders(run);
    assert.equal(complete, true);
    assert.deepEqual(roles['di-release:editor'], { people: [person], agents: [] });
    assert.deepEqual(roles['di-decision:viewer'], { people: [], agents: [agent.sub] });
    assert.deepEqual(roles['di-admin:admin'], { people: [], agents: [] });
    assert.deepEqual(Object.keys(roles).sort(), Object.entries(products).flatMap(([c, rs]) => rs.map((r) => `${c}:${r}`)).sort());
  });

  // Step 1 of docs/plan-administrator-firmy.md: the console's directory with two organizations, each with a person and an
  // agent of its own. Everything is asked through one organization; the other's stays unseen and unchanged.
  await t.test("the console's directory keeps two organizations apart: lists, reads and changes by id", async (st) => {
    const secrets = await clientSecrets(admin, suite);
    const service = keycloakServiceAdmin({ url: url!, realm: suite.realm, clientId: 'di-identity', clientSecret: secrets.get(secretVariable('di-identity'))! });
    const products = Object.fromEntries(suite.clients.filter((c) => c.clientId !== 'di-identity').map((c) => [c.clientId, c.roles]));
    const directory = keycloakDirectory(service, suite.realm, products);
    const other = `${run}-iso`;
    await createOrganization(admin, { realm: suite.realm, alias: other, name: `Test ${other}`, domain: `${other}.test` });
    const stranger = await admin.create(`${R}/users`, { username: `gx-${run}`, email: `gx@${other}.test`, emailVerified: true, firstName: 'Gx', lastName: 'Person', enabled: true });
    await addMember(admin, { realm: suite.realm, organization: other, who: stranger });
    const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const theirs = await createAgent(admin, {
      realm: suite.realm, organization: other, persona: 'x', owner: stranger, purpose: 'isolation test',
      publicJwk: { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'iso' }, roles: ['di-decision:viewer'], tokenSeconds: 600,
    });
    st.after(async () => {
      const org = await organizationByAlias(admin, suite.realm, other);
      const client = (await admin.call<{ id: string }[]>('GET', `${R}/clients?clientId=${theirs.clientId}`))[0];
      if (client) await admin.call('DELETE', `${R}/clients/${client.id}`);
      await admin.call('DELETE', `${R}/organizations/${org.id}`);
      await admin.call('DELETE', `${R}/users/${stranger}`);
    });
    await directory.grant(other, stranger, 'di-release:admin');

    const mine = await directory.people(run);
    assert.ok(mine.some((p) => p.id === person) && !mine.some((p) => p.id === stranger));
    assert.deepEqual((await directory.people(other)).map((p) => [p.id, p.roles]), [[stranger, ['di-release:admin']]]);
    assert.ok(!(await directory.agents(run)).some((a) => a.clientId === theirs.clientId));
    assert.deepEqual((await directory.agents(other)).map((a) => a.clientId), [theirs.clientId]);
    const idsIn = async (alias: string) => new Set(Object.values((await directory.roleHolders(alias)).roles).flatMap((h) => [...h.people, ...h.agents]));
    const holders = await idsIn(run);
    assert.ok(!holders.has(stranger) && !holders.has(theirs.sub));
    assert.deepEqual([...(await idsIn(other))].sort(), [stranger, theirs.sub].sort());
    assert.deepEqual(await directory.domains(run), [`${run}.test`]);
    assert.deepEqual(await directory.domains(other), [`${other}.test`]);

    // Adding by e-mail (step 3): a person of another organization, an unknown address and an agent get the same refusal.
    const refusalOf = (email: string) => directory.add(run, email).then(() => 'added', (e: Error) => `${e.constructor.name} ${e.message}`);
    const refused = `DirectoryError ${NOT_ADDABLE}`;
    assert.equal(await refusalOf(`gx@${other}.test`), refused, 'in another organization');
    assert.equal(await refusalOf(`nobody@${other}.test`), refused, 'no account');
    const agentAccount = await admin.call<Record<string, unknown>>('GET', `${R}/users/${theirs.sub}`);
    await admin.call('PUT', `${R}/users/${theirs.sub}`, { ...agentAccount, email: `agent@${other}.test` });
    assert.equal(await refusalOf(`agent@${other}.test`), refused, 'an agent');
    assert.ok(!(await directory.people(run)).some((p) => p.id === stranger));
    // Someone in no organization can be added, once or twice; after that only this organization can.
    const free = await admin.create(`${R}/users`, { username: `free-${run}`, email: `free@${other}.test`, emailVerified: true, enabled: true });
    st.after(() => admin.call('DELETE', `${R}/users/${free}`));
    assert.equal((await directory.add(run, `free@${other}.test`)).id, free);
    assert.equal((await directory.add(run, `free@${other}.test`)).id, free, 'already here');
    await assert.rejects(directory.add(other, `free@${other}.test`), { message: NOT_ADDABLE });
    // With their own consent (an invitation) they join the other one too; adding again here still works.
    assert.equal((await directory.join(other, free)).added, true);
    assert.equal((await directory.add(run, `free@${other}.test`)).id, free, 'in both');
    await directory.remove(run, free);
    assert.equal(await refusalOf(`free@${other}.test`), refused, 'only in the other one now');
    await directory.remove(other, free);

    // Whether a person administers an organization now (step 2): the role in that organization, held by an enabled member.
    assert.equal(await directory.administers(other, stranger), false, 'another role is not enough');
    await directory.grant(other, stranger, 'di-admin:admin');
    assert.equal(await directory.administers(other, stranger), true);
    assert.equal(await directory.administers(run, stranger), false, 'in that organization only');
    const account = await admin.call<Record<string, unknown>>('GET', `${R}/users/${stranger}`);
    await admin.call('PUT', `${R}/users/${stranger}`, { ...account, enabled: false });
    assert.equal(await directory.administers(other, stranger), false, 'a disabled account administers nothing');
    await admin.call('PUT', `${R}/users/${stranger}`, { ...account, enabled: true });
    await directory.revoke(other, stranger, 'di-admin:admin');
    assert.equal(await directory.administers(other, stranger), false, 'taken away');
    const leaver = await admin.create(`${R}/users`, { username: `leaver-${run}`, enabled: true });
    await addMember(admin, { realm: suite.realm, organization: other, who: leaver });
    await directory.grant(other, leaver, 'di-admin:admin');
    assert.equal(await directory.administers(other, leaver), true);
    await directory.remove(other, leaver);
    assert.equal(await directory.administers(other, leaver), false, 'out of the organization');
    await admin.call('DELETE', `${R}/users/${leaver}`);

    // By the id of the other organization's person: refused or without effect, and they keep what they have.
    await assert.rejects(directory.grant(run, stranger, 'di-release:viewer'), /not a member/);
    await directory.revoke(run, stranger, 'di-release:admin');
    await assert.rejects(directory.remove(run, stranger));
    assert.deepEqual((await directory.people(other)).map((p) => [p.id, p.roles]), [[stranger, ['di-release:admin']]]);
    // The same role given and taken in one organization leaves the other's holders.
    await directory.grant(run, person, 'di-release:admin');
    await directory.revoke(run, person, 'di-release:admin');
    assert.deepEqual((await directory.roleHolders(other)).roles['di-release:admin'], { people: [stranger], agents: [] });
  });

  // Step 6 of docs/plan-administrator-firmy.md (D4): a confirmed domain goes to Keycloak through the service account;
  // one another organization has is refused without its name.
  await t.test('a confirmed domain is added to the organization, verified, and never one of another organization', async (st) => {
    const secrets = await clientSecrets(admin, suite);
    const service = keycloakServiceAdmin({ url: url!, realm: suite.realm, clientId: 'di-identity', clientSecret: secrets.get(secretVariable('di-identity'))! });
    const products = Object.fromEntries(suite.clients.filter((c) => c.clientId !== 'di-identity').map((c) => [c.clientId, c.roles]));
    const directory = keycloakDirectory(service, suite.realm, products);
    const other = `${run}-dom`;
    await createOrganization(admin, { realm: suite.realm, alias: other, name: `Test ${other}`, domain: `${other}.test` });
    st.after(async () => {
      const org = await organizationByAlias(admin, suite.realm, other);
      await admin.call('DELETE', `${R}/organizations/${org.id}`);
    });
    const mine = `${run}-confirmed.example`;
    assert.equal(await directory.domainTaken(run, mine), false);
    await directory.addDomain(run, mine);
    await directory.addDomain(run, mine);
    assert.deepEqual((await directory.domains(run)).sort(), [`${run}.test`, mine].sort(), 'added once; the one from org create stays');
    const org = await organizationByAlias(admin, suite.realm, run);
    const full = await admin.call<{ domains: { name: string; verified: boolean }[] }>('GET', `${R}/organizations/${org.id}`);
    assert.equal(full.domains.find((d) => d.name === mine)?.verified, true);
    assert.equal(full.domains.find((d) => d.name === `${run}.test`)?.verified, false, 'org create domains as they were');

    assert.equal(await directory.domainTaken(run, `${other}.test`), true);
    assert.equal(await directory.domainTaken(other, `${other}.test`), false, 'its own');
    await assert.rejects(directory.addDomain(run, `${other}.test`), (err: Error) => err.message === 'This domain cannot be added: it is used in the suite already.' && !err.message.includes(other));
    assert.equal(await directory.removeDomain(run, mine), true);
    assert.equal(await directory.removeDomain(run, mine), false);
    assert.deepEqual(await directory.domains(run), [`${run}.test`]);
  });

  // AC1b.2 (docs/plan-admin-console-ac1b.md): the organization's own OIDC provider, set up with the service account.
  await t.test("an organization's own OIDC provider is linked to it and never links accounts by e-mail", async () => {
    const cust = `${suite.realm}-cust`;
    await admin.call('POST', '', { realm: cust, enabled: true });
    t.after(() => admin.call('DELETE', `/${cust}`));
    const custIssuer = `${url}/realms/${cust}`;
    const secrets = await clientSecrets(admin, suite);
    const service = keycloakServiceAdmin({ url: url!, realm: suite.realm, clientId: 'di-identity', clientSecret: secrets.get(secretVariable('di-identity'))! });
    const discover = async (issuer: string) => (await fetch(`${issuer}/.well-known/openid-configuration`)).json() as Promise<Record<string, unknown>>;
    const input = { realm: suite.realm, organization: run, issuer: custIssuer, clientId: 'suite-broker', domain: `${run}.test`, discover };

    await assert.rejects(setOrgProvider(service, { ...input }), /secret/, 'the first setup needs the secret');
    await setOrgProvider(service, { ...input, clientSecret: 'test-only-secret' });
    assert.deepEqual(await getOrgProvider(service, suite.realm, run), { alias: `org-${run}`, kind: 'oidc', issuer: custIssuer, clientId: 'suite-broker', metadataUrl: '', domain: `${run}.test` });

    const idp = await admin.call<Record<string, unknown> & { config: Record<string, string> }>('GET', `${R}/identity-provider/instances/org-${run}`);
    assert.equal(idp.trustEmail, false);
    assert.equal(idp.hideOnLogin, true);
    assert.equal(idp.storeToken, false);
    assert.equal(idp.firstBrokerLoginFlowAlias, CREATE_ONLY_FLOW);
    assert.equal(idp.config['kc.org.domain'], `${run}.test`);
    assert.equal(idp.config['kc.org.broker.redirect.mode.email-matches'], 'true');
    assert.equal(idp.config.syncMode, 'FORCE');
    assert.equal(idp.config.pkceEnabled, 'true');
    assert.equal(idp.config.authorizationUrl, `${custIssuer}/protocol/openid-connect/auth`);
    assert.notEqual(idp.config.clientSecret, 'test-only-secret', 'Keycloak never gives the secret back');
    const org = await organizationByAlias(admin, suite.realm, run);
    const linked = await admin.call<{ alias: string }[]>('GET', `${R}/organizations/${org.id}/identity-providers`);
    assert.deepEqual(linked.map((l) => l.alias), [`org-${run}`]);
    const mappers = await admin.call<{ identityProviderMapper: string; config: Record<string, string> }[]>('GET', `${R}/identity-provider/instances/org-${run}/mappers`);
    assert.deepEqual(mappers.map((m) => [m.identityProviderMapper, m.config.template]), [['oidc-username-idp-mapper', '${ALIAS}.${CLAIM.sub}']]);
    // The first sign-in only creates a new user and makes them a member: nothing that links an existing account.
    const flow = await admin.call<{ providerId: string; requirement: string }[]>('GET', `${R}/authentication/flows/${encodeURIComponent(CREATE_ONLY_FLOW)}/executions`);
    assert.deepEqual(flow.map((e) => [e.providerId, e.requirement]), [
      ['idp-review-profile', 'REQUIRED'], ['idp-create-user-if-unique', 'REQUIRED'], ['idp-add-organization-member', 'REQUIRED'],
    ]);

    // An update without the secret keeps it; another client id is taken.
    await setOrgProvider(service, { ...input, clientId: 'suite-broker-2' });
    assert.equal((await getOrgProvider(service, suite.realm, run))?.clientId, 'suite-broker-2');

    // The same organization switches to SAML (docs/plan-saml.md): metadata fetched by the console, parsed by Keycloak.
    const samlMetadata = `${url}/realms/${cust}/protocol/saml/descriptor`;
    const fetchMetadata = async (u: string) => (await fetch(u)).text();
    await setOrgSamlProvider(service, { realm: suite.realm, organization: run, metadataUrl: samlMetadata, domain: `${run}.test`, fetchMetadata });
    const saml = await getOrgProvider(service, suite.realm, run);
    assert.deepEqual(saml, { alias: `org-${run}`, kind: 'saml', issuer: `${url}/realms/${cust}`, clientId: '', metadataUrl: samlMetadata, domain: `${run}.test` });
    const sp = await admin.call<Record<string, unknown> & { providerId: string; config: Record<string, string> }>('GET', `${R}/identity-provider/instances/org-${run}`);
    assert.equal(sp.providerId, 'saml');
    assert.equal(sp.trustEmail, false);
    assert.equal(sp.hideOnLogin, true);
    assert.equal(sp.firstBrokerLoginFlowAlias, CREATE_ONLY_FLOW);
    assert.equal(sp.config.validateSignature, 'true');
    assert.equal(sp.config.wantAssertionsSigned, 'true');
    assert.equal(sp.config.principalType, 'SUBJECT');
    assert.equal(sp.config.nameIDPolicyFormat, 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent');
    assert.equal(sp.config.postBindingResponse, 'true');
    assert.ok((sp.config.signingCertificate ?? '').length > 100, 'the signing certificate from the metadata');
    assert.equal(sp.config.singleSignOnServiceUrl, `${url}/realms/${cust}/protocol/saml`);
    assert.equal(sp.config['kc.org.domain'], `${run}.test`);
    assert.equal(sp.config.syncMode, 'FORCE');
    const samlMappers = await admin.call<{ identityProviderMapper: string; config: Record<string, string> }[]>('GET', `${R}/identity-provider/instances/org-${run}/mappers`);
    assert.deepEqual(
      samlMappers.filter((m) => m.identityProviderMapper === 'saml-username-idp-mapper').map((m) => m.config.template),
      ['${ALIAS}.${NAMEID}'],
      'the username from the NameID, never the e-mail (DI3)',
    );
    const profile = samlMappers.filter((m) => m.identityProviderMapper === 'saml-user-attribute-idp-mapper');
    assert.deepEqual(profile.map((m) => [m.config['attribute.name'], m.config['user.attribute'], m.config.syncMode]).sort(), SAML_PROFILE.map(([a, p]) => [a, p, 'IMPORT']).sort());
    assert.equal(samlMappers.length, 1 + SAML_PROFILE.length, 'nothing else from the assertion');
    await assert.rejects(
      setOrgSamlProvider(service, { realm: suite.realm, organization: run, metadataUrl: samlMetadata, domain: `${run}.test`, fetchMetadata: async () => '<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="x"/>' }),
      /SAML metadata/,
      'metadata without an IdP descriptor is refused',
    );
    // And back to OIDC: the SAML provider is replaced, not mixed.
    await setOrgProvider(service, { ...input, clientSecret: 'test-only-secret' });
    assert.equal((await getOrgProvider(service, suite.realm, run))?.kind, 'oidc');
    await assert.rejects(setOrgProvider(service, { ...input, domain: 'not-theirs.test' }), /domain/);

    // No password page (DI1): after the e-mail-first page an e-mail of the organization's domain goes to its own
    // provider, any other e-mail to Google. Keycloak 26.4 sends a person who has a password of their own past the
    // organization's provider (ola-<run> above has one, for the password-grant tests only; the suite's people have
    // none), so such a person goes on to Google — never to a password form (checked 2026-12-01).
    const realm = await admin.call<{ browserFlow: string }>('GET', R);
    assert.equal(realm.browserFlow, BROWSER_FLOW);
    assert.equal(await signInGoesTo(`new-${run}@${run}.test`), `org-${run}`, 'a new person of the domain');
    const known = await admin.create(`${R}/users`, { username: `kim-${run}`, email: `kim@${run}.test`, enabled: true, emailVerified: true });
    await admin.call('POST', `${R}/organizations/${org.id}/members`, known);
    assert.equal(await signInGoesTo(`kim@${run}.test`), `org-${run}`, 'a member without a password');
    assert.equal(await signInGoesTo(`ola@${run}.test`), 'google', 'a test person with a password');
    assert.equal(await signInGoesTo('jan@elsewhere.test'), 'google', 'another domain');

    assert.equal(await removeOrgProvider(service, suite.realm, run), true);
    assert.equal(await getOrgProvider(service, suite.realm, run), null);
    assert.equal(await removeOrgProvider(service, suite.realm, run), false);
  });

  await t.test('DI Channels finds the person by verified e-mail through the di-identity API', async () => {
    // The secrets as `npm run identity -- secrets` writes them: one per product client and per model gateway client.
    const secrets = await clientSecrets(admin, suite);
    assert.equal(secrets.size, suite.clients.length + (suite.modelClients ?? []).length);
    const secretOf = async (clientId: string) => secrets.get(secretVariable(clientId))!;
    // di-identity reads users with its own service account (view-users, query-users from configure).
    const service = keycloakServiceAdmin({ url: url!, realm: suite.realm, clientId: 'di-identity', clientSecret: await secretOf('di-identity') });
    const found = await lookupByEmail(service, suite.realm, `ola@${run}.test`);
    assert.deepEqual(found, { sub: person, name: 'Ola Nowak', organizations: [run] });
    assert.equal(await lookupByEmail(service, suite.realm, `nobody@${run}.test`), null);
    const unverified = await admin.create(`${R}/users`, { username: `nv-${run}`, email: `nv@${run}.test`, enabled: true, emailVerified: false });
    assert.ok(unverified);
    assert.equal(await lookupByEmail(service, suite.realm, `nv@${run}.test`), null);
    // And back: the person by `sub` with the verified e-mail (DI Channels: a person asked in pdi → their Slack user).
    assert.deepEqual(await lookupBySub(service, suite.realm, person), { sub: person, name: 'Ola Nowak', email: `ola@${run}.test`, organizations: [run] });
    assert.equal(await lookupBySub(service, suite.realm, unverified), null, 'no verified e-mail');
    assert.equal(await lookupBySub(service, suite.realm, '00000000-0000-4000-8000-000000000000'), null);
    assert.equal(await lookupBySub(service, suite.realm, agent.sub), null, 'never an agent');

    // DI Channels calls the API with its own service token (client credentials, role di-identity:people-reader), and
    // reads the organization's model connection with it (model-connection-reader, AN14).
    const channels = await tokenRequest({ grant_type: 'client_credentials', client_id: 'di-channels', client_secret: await secretOf('di-channels') });
    assert.equal(channels.status, 200);
    const verifier = createVerifier({ issuer, audience: 'di-identity', serviceClients: ['di-channels'], fetchJwks: discoveryJwks(issuer) });
    const id = await verifier.verify(String(channels.body.access_token));
    assert.equal(id.kind, 'service');
    assert.deepEqual([...id.roles].sort(), ['model-connection-reader', 'people-reader']);
    // DI Definition reads pdi's decision index with its own service token (role di-decision:decisions-reader, DA4).
    const definition = await tokenRequest({ grant_type: 'client_credentials', client_id: 'di-definition', client_secret: await secretOf('di-definition') });
    assert.equal(definition.status, 200);
    const reader = await createVerifier({ issuer, audience: 'di-decision', serviceClients: ['di-definition'], fetchJwks: discoveryJwks(issuer) }).verify(String(definition.body.access_token));
    assert.equal(reader.kind, 'service');
    assert.deepEqual(reader.roles, ['decisions-reader']);
    // The same token reads the organization's model connection from this service (AN14 step 2, contract 0.40.0).
    const ofIdentity = await createVerifier({ issuer, audience: 'di-identity', serviceClients: ['di-definition'], fetchJwks: discoveryJwks(issuer) }).verify(String(definition.body.access_token));
    assert.deepEqual([...ofIdentity.roles].sort(), ['applications-reader', 'model-connection-reader']);
    // At an organization's model gateway DI Definition, DI Channels, DI Quality (for qa) and DI Decision (for the second review) show a token of their own model client (AN14): no
    // role in any suite service, no person claim and, without an organization's scope, no audience at all (step 8f), so
    // neither a suite service nor any organization's gateway accepts it.
    for (const model of ['di-definition-model', 'di-channels-model', 'di-quality-model', 'di-decision-model']) {
      const gateway = await tokenRequest({ grant_type: 'client_credentials', client_id: model, client_secret: await secretOf(model) });
      assert.equal(gateway.status, 200, model);
      const gatewayClaims = JSON.parse(Buffer.from(String(gateway.body.access_token).split('.')[1] ?? '', 'base64url').toString()) as Record<string, unknown>;
      assert.equal(gatewayClaims.aud, undefined, `${model}: no shared di-model-gateway since step 8f`);
      assert.equal(gatewayClaims.azp, model);
      for (const claim of ['resource_access', 'realm_access', 'organization', 'kind', 'owner', 'email', 'name', 'preferred_username', 'clientHost', 'clientAddress']) assert.equal(gatewayClaims[claim], undefined, `${model} ${claim}`);
      for (const audience of ['di-identity', 'di-decision', 'di-definition', 'di-channels', 'di-quality']) {
        await assert.rejects(createVerifier({ issuer, audience, serviceClients: [model], fetchJwks: discoveryJwks(issuer) }).verify(String(gateway.body.access_token)), `${model} at ${audience}`);
      }
    }
    // A role someone gave its service account by hand is gone after the next configure.
    const [modelClient] = await admin.call<{ id: string }[]>('GET', `${R}/clients?clientId=di-definition-model`);
    const sa = await admin.call<{ id: string }>('GET', `${R}/clients/${modelClient!.id}/service-account-user`);
    const [decision] = await admin.call<{ id: string }[]>('GET', `${R}/clients?clientId=di-decision`);
    await admin.call('POST', `${R}/users/${sa.id}/role-mappings/clients/${decision!.id}`, [await admin.call('GET', `${R}/clients/${decision!.id}/roles/decisions-reader`)]);
    await configure(admin, suite, {});
    assert.deepEqual(await admin.call('GET', `${R}/users/${sa.id}/role-mappings/clients/${decision!.id}`), []);
    // DI Quality reads a story's acceptance criteria from DI Definition with its own service token (role
    // di-definition:items-reader, step Q4 of the DI Quality service plan).
    const quality = await tokenRequest({ grant_type: 'client_credentials', client_id: 'di-quality', client_secret: await secretOf('di-quality') });
    assert.equal(quality.status, 200);
    const items = await createVerifier({ issuer, audience: 'di-definition', serviceClients: ['di-quality'], fetchJwks: discoveryJwks(issuer) }).verify(String(quality.body.access_token));
    assert.equal(items.kind, 'service');
    assert.deepEqual(items.roles, ['items-reader']);
    // ... and the organization's model connection from this service, for qa --assist (AN14).
    const qualityAtIdentity = await createVerifier({ issuer, audience: 'di-identity', serviceClients: ['di-quality'], fetchJwks: discoveryJwks(issuer) }).verify(String(quality.body.access_token));
    assert.deepEqual([...qualityAtIdentity.roles].sort(), ['applications-reader', 'model-connection-reader']);
    // DI Decision reads it too and hands it to the agent factory's second review (AN14).
    const decisionService = await tokenRequest({ grant_type: 'client_credentials', client_id: 'di-decision', client_secret: await secretOf('di-decision') });
    assert.equal(decisionService.status, 200);
    const decisionAtIdentity = await createVerifier({ issuer, audience: 'di-identity', serviceClients: ['di-decision'], fetchJwks: discoveryJwks(issuer) }).verify(String(decisionService.body.access_token));
    // DI Decision also reads the organization's agent permissions matrix (AN16 step 4, contract 0.45.0).
    assert.deepEqual([...decisionAtIdentity.roles].sort(), ['agent-permissions-reader', 'applications-reader', 'model-connection-reader']);
    const app = buildApp({ version: 't', verifier, eventsSecret: 'x'.repeat(32), vocabulary: loadVocabulary(), events: memoryEventStore(), checkDatabase: async () => {} });
    const emailClients = suite.clients.filter((c) => c.email).map((c) => c.clientId);
    assert.ok(emailClients.includes('di-channels'));
    peopleRoutes(app, { verifier, lookup: (email) => lookupByEmail(service, suite.realm, email), lookupSub: (sub) => lookupBySub(service, suite.realm, sub), emailClients });
    const back = await app.inject({ url: `/api/people/${person}`, headers: { authorization: `Bearer ${channels.body.access_token}` } });
    assert.equal(back.statusCode, 200);
    assert.equal(back.json().email, `ola@${run}.test`);
    const ok = await app.inject({ url: `/api/people?email=ola@${run}.test`, headers: { authorization: `Bearer ${channels.body.access_token}` } });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json(), { sub: person, name: 'Ola Nowak', organizations: [run] });
    assert.equal((await app.inject({ url: `/api/people?email=nobody@${run}.test`, headers: { authorization: `Bearer ${channels.body.access_token}` } })).statusCode, 404);
    // A person's token, even an admin's, cannot use it.
    const asPerson = await tokenRequest({ grant_type: 'password', client_id: login, username: `ola-${run}`, password: 'test-only', scope: 'openid' });
    const strictPeople = createVerifier({ issuer, audience: 'di-identity', authorizedParties: [login], serviceClients: ['di-channels'], fetchJwks: discoveryJwks(issuer) });
    const app2 = buildApp({ version: 't', verifier: strictPeople, eventsSecret: 'x'.repeat(32), vocabulary: loadVocabulary(), events: memoryEventStore(), checkDatabase: async () => {} });
    peopleRoutes(app2, { verifier: strictPeople, lookup: (email) => lookupByEmail(service, suite.realm, email) });
    assert.notEqual((await app2.inject({ url: `/api/people?email=ola@${run}.test`, headers: { authorization: `Bearer ${asPerson.body.access_token}` } })).statusCode, 200);
  });

  // Step 8a of docs/plan-model-wielu-firm.md (M1, M5): a token for one organization's gateway carries that
  // organization's audience, asked for by the scope model-gateway-<alias>; configure makes the scope for every
  // organization, org create for a new one; only model clients may ask for it.
  await t.test('a model client asks for a token for one organization: its audience is di-model-gateway:<alias>', async (st) => {
    await configure(admin, suite, {});
    await configure(admin, suite, {});
    const secrets = await clientSecrets(admin, suite);
    const audOf = async (scope?: string) => {
      const res = await tokenRequest({ grant_type: 'client_credentials', client_id: 'di-channels-model', client_secret: secrets.get(secretVariable('di-channels-model'))!, ...(scope ? { scope } : {}) });
      if (res.status !== 200) return { error: String(res.body.error) };
      const claims = JSON.parse(Buffer.from(String(res.body.access_token).split('.')[1] ?? '', 'base64url').toString()) as Record<string, unknown>;
      return { aud: claims.aud, scope: claims.scope };
    };
    assert.deepEqual(await audOf(), { aud: undefined, scope: '' }, 'without a scope: no audience (step 8f, M2)');
    const mine = await audOf(modelScopeName(run));
    assert.equal(mine.aud, `${MODEL_GATEWAY_AUDIENCE}:${run}`, "only the organization's own audience");
    assert.equal(mine.scope, '', 'the scope stays out of the token');
    assert.deepEqual(await audOf(modelScopeName(`${run}-nobody`)), { error: 'invalid_scope' });

    // One mapper per scope after two runs of configure; never offered to a product or public client.
    const scopes = await admin.call<{ id: string; name: string }[]>('GET', `${R}/client-scopes`);
    const scope = scopes.find((x) => x.name === modelScopeName(run))!;
    assert.deepEqual((await admin.call<{ name: string }[]>('GET', `${R}/client-scopes/${scope.id}/protocol-mappers/models`)).map((m) => m.name), ['audience']);
    for (const c of [...suite.clients, ...(suite.publicClients ?? [])]) {
      const [client] = await admin.call<{ id: string }[]>('GET', `${R}/clients?clientId=${c.clientId}`);
      const offered = [
        ...(await admin.call<{ name: string }[]>('GET', `${R}/clients/${client!.id}/optional-client-scopes`)),
        ...(await admin.call<{ name: string }[]>('GET', `${R}/clients/${client!.id}/default-client-scopes`)),
      ].map((x) => x.name);
      assert.ok(!offered.some((n) => n.startsWith('model-gateway-')), c.clientId);
    }
    const realmDefaults = [
      ...(await admin.call<{ name: string }[]>('GET', `${R}/default-default-client-scopes`)),
      ...(await admin.call<{ name: string }[]>('GET', `${R}/default-optional-client-scopes`)),
    ].map((x) => x.name);
    assert.ok(!realmDefaults.some((n) => n.startsWith('model-gateway-')), 'never a realm default');

    // org create: the new organization's scope right away, for every model client.
    const fresh = `${run}-model`;
    await createOrganization(admin, { realm: suite.realm, alias: fresh, name: `Test ${fresh}` });
    st.after(async () => {
      const org = await organizationByAlias(admin, suite.realm, fresh);
      await admin.call('DELETE', `${R}/organizations/${org.id}`);
    });
    await ensureModelScope(admin, suite, fresh);
    assert.equal((await audOf(modelScopeName(fresh))).aud, `${MODEL_GATEWAY_AUDIENCE}:${fresh}`);
    const quality = await tokenRequest({ grant_type: 'client_credentials', client_id: 'di-quality-model', client_secret: secrets.get(secretVariable('di-quality-model'))!, scope: modelScopeName(fresh) });
    assert.equal(quality.status, 200, 'every model client may ask for it');
  });

  await t.test('people commands refuse agents', async () => {
    await assert.rejects(grantRole(admin, { realm: suite.realm, who: agent.sub, role: 'di-release:editor' }), /is an agent/);
    await assert.rejects(addMember(admin, { realm: suite.realm, organization: run, who: `service-account-${agent.clientId}` }), /is an agent/);
  });

  await t.test('turning an agent off stops new tokens; the organization switch turns all off (AN6)', async () => {
    await setAgentEnabled(admin, suite.realm, agent.clientId, false);
    assert.notEqual((await agentToken(agent.clientId, privateKey, kid)).status, 200);
    await setAgentEnabled(admin, suite.realm, agent.clientId, true);
    assert.equal((await agentToken(agent.clientId, privateKey, kid)).status, 200);
    const listed = await listAgents(admin, suite.realm, run);
    assert.deepEqual(listed.map((a) => [a.clientId, a.owner, a.enabled]), [[agent.clientId, person, true]]);
    assert.deepEqual(await disableOrganizationAgents(admin, suite.realm, run), [agent.clientId]);
    assert.notEqual((await agentToken(agent.clientId, privateKey, kid)).status, 200);
  });

  // Step 5 (docs/plan-role-per-organizacja.md): realm-wide roles move into every organization of their holder.
  await t.test('roles migrate moves realm-wide roles into the role groups of each organization, once', async () => {
    const second = `${run}-m`;
    await createOrganization(admin, { realm: suite.realm, alias: second, name: `Test ${second}`, domain: `${second}.test` });
    const two = await admin.create(`${R}/users`, { username: `two-${run}`, email: `two@${run}.test`, firstName: 'Two', lastName: 'Orgs', enabled: true, emailVerified: true });
    const lone = await admin.create(`${R}/users`, { username: `lone-${run}`, enabled: true });
    assert.equal(await addMember(admin, { realm: suite.realm, organization: run, who: two }), true);
    assert.equal(await addMember(admin, { realm: suite.realm, organization: second, who: two }), true);
    await grantRole(admin, { realm: suite.realm, who: two, role: 'di-definition:editor' });
    await grantRole(admin, { realm: suite.realm, who: lone, role: 'di-definition:viewer' });
    const products = { 'di-definition': ['viewer', 'editor', 'admin'] };
    const dry = await migrateRoles(admin, { realm: suite.realm, products, apply: false });
    const mine = dry.moves.find((m) => m.userId === two);
    assert.deepEqual(mine?.organizations, [run, second].sort());
    assert.ok(dry.review.includes(`two-${run}`));
    assert.ok(dry.orphans.some((m) => m.userId === lone), 'a holder in no organization is left as is');
    const directOf = async (who: string) => (await admin.call<{ clientMappings?: Record<string, { mappings?: { name: string }[] }> }>('GET', `${R}/users/${who}/role-mappings`)).clientMappings?.['di-definition']?.mappings?.map((r) => r.name) ?? [];
    assert.deepEqual(await directOf(two), ['editor'], 'a dry run changes nothing');
    await migrateRoles(admin, { realm: suite.realm, products, apply: true });
    assert.deepEqual(await directOf(two), []);
    assert.deepEqual(await directOf(lone), ['viewer']);
    const directory = keycloakDirectory(admin, suite.realm, products);
    for (const alias of [run, second]) assert.ok((await directory.people(alias)).find((p) => p.id === two)!.roles.includes('di-definition:editor'), alias);
    assert.equal((await migrateRoles(admin, { realm: suite.realm, products, apply: false })).moves.filter((m) => m.userId === two).length, 0, 'nothing left to move');
  });
});
