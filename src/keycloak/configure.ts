import { readFileSync } from 'node:fs';
import { MODEL_GATEWAY_AUDIENCE, ensureModelScope, modelScopeName, organizationAliases } from './model-scopes.ts';
import { AdminError, type Admin } from './admin.ts';

/**
 * Makes the suite realm match `keycloak/suite.json` (ADR 17 §2.2–2.3, DI2, DI3, DI4). Idempotent: run it after every
 * change of the file or of Keycloak; it creates what is missing and updates what differs, and never deletes
 * organizations, people or agents.
 *
 * - realm `suite` with Organizations on, no self-registration, no password login for people (DI1: no own password
 *   database), brute-force protection, person tokens of `personTokenSeconds`;
 * - client scope `suite-identity`: claims `organization` (list of aliases), `kind` and `owner` (agents, DI4), and the
 *   product roles also in the ID token (`resource_access.<client>.roles`);
 * - one confidential client per product, with its roles and an audience mapper; scope `email` only for clients with
 *   `email: true` (DI3), also removed from the realm defaults so a new client never gets it by accident;
 * - public clients for tools that sign people in on their own machine (the MCP client of DI Decision): PKCE, no
 *   secret, no service account, never `email`; their tokens carry only the roles and audience of one product client;
 * - model gateway clients (AN14): one confidential client per application that calls an organization's model gateway
 *   with a suite token; a service account without any role and the audience `di-model-gateway` only, so the token the
 *   gateway receives opens nothing in the suite;
 * - Google as identity provider when its client id and secret are in the environment (DI2);
 * - with Google, the browser flow `suite browser`: e-mail first, then Google; no password page (DI1);
 * - the suite's sign-in theme `loginTheme` (keycloak/themes/, in the image of keycloak/Dockerfile); a Keycloak without
 *   it shows its built-in pages and logs an error, so the image goes out before this setting.
 */
export interface SuiteClient {
  clientId: string;
  name: string;
  roles: string[];
  email: boolean;
  /**
   * Roles only other suite applications' service accounts get (through `serviceRoles`), e.g. di-decision's
   * `decisions-reader` for DI Definition's copy of the decision index. Created with the client, never offered to
   * people or agents: the admin console and the role migration see only `roles`.
   */
  serviceOnlyRoles?: string[];
  /** One line on what the application does, for the admin console's Applications page; not sent to Keycloak. */
  description?: string;
  /**
   * The application serves only one organization of the installation (SUITE_ORGANIZATION of DI Identity): the console
   * offers it to no other (step 4 of docs/plan-administrator-firmy.md, D2). Removed when it serves many. Not sent to
   * Keycloak.
   */
  singleOrganization?: boolean;
}

/** A public client of one product (no secret): its token is for `audience` only and carries only that client's roles. */
export interface SuitePublicClient {
  clientId: string;
  name: string;
  audience: string;
  /**
   * More audiences without any of their roles (AN16: `di-identity` for the tf CLI, so `tf update` reads the agent
   * permissions matrix with the token of `tf login`). Each is an audience mapper `audience-<client>`; such a mapper of a
   * client no longer listed is removed. The service named must accept this client's person tokens itself.
   */
  extraAudiences?: string[];
  /** One line for the admin console's Applications page; not sent to Keycloak. */
  description?: string;
  redirectUris: string[];
  /**
   * OAuth 2.0 Device Authorization Grant (RFC 8628) for a command-line tool: the person opens the address it prints,
   * types the code and signs in in any browser (DI1: through their provider, no password). A client with it and no
   * `redirectUris` has no browser redirect flow at all.
   */
  deviceGrant?: boolean;
  /** Allows `offline_access` for this client only, with its own offline session limits. */
  offlineSession?: { idleSeconds: number; maxSeconds: number; why?: string };
  why?: string;
}

/**
 * The suite token an application sends to an organization's model gateway (AN14, contract 0.40.0, auth `suite_token`).
 * The gateway is the organization's, outside the suite: the application's own service token has roles in other suite
 * services, so it never goes there. This client's token has no role and no person claim; its only audience is the
 * organization's `di-model-gateway:<alias>`, asked with the scope `model-gateway-<alias>` (step 8a). Since step 8f a
 * token without that scope has no audience at all, so no gateway takes it. The gateway checks it with the suite's keys,
 * the audience and `azp`.
 */
export interface SuiteModelClient {
  clientId: string;
  name: string;
  /** The product client that uses it; its secret goes only to that application. */
  app: string;
  why?: string;
}

/** The prefix of an organization's gateway audience, `di-model-gateway:<alias>` (step 8a); no token carries it bare. */
export { MODEL_GATEWAY_AUDIENCE } from './model-scopes.ts';
/**
 * Scopes of a model gateway client: only `basic` (`sub`; `azp` names the client anyway). Not `service_account`, whose
 * `clientHost`/`clientAddress` would tell the gateway the suite server's address; no roles, no profile, no suite claims.
 */
const MODEL_CLIENT_SCOPES = ['basic'];

/** What makes the model gateway clients unsafe or inconsistent; empty when they are fine. */
export function modelClientProblems(suite: SuiteConfig): string[] {
  const problems: string[] = [];
  const products = new Set(suite.clients.map((c) => c.clientId));
  const taken = new Set([...products, ...(suite.publicClients ?? []).map((c) => c.clientId)]);
  for (const m of suite.modelClients ?? []) {
    if (taken.has(m.clientId)) problems.push(`model client ${m.clientId}: the client id is already a product or public client`);
    taken.add(m.clientId);
    if (!products.has(m.app)) problems.push(`model client ${m.clientId}: ${m.app} is not a product client`);
    if ((suite.serviceRoles ?? []).some((s) => s.client === m.clientId)) problems.push(`model client ${m.clientId}: it must not get service roles (its token goes outside the suite)`);
    if (suite.identityServiceAccount?.client === m.clientId) problems.push(`model client ${m.clientId}: it must not get realm-management roles`);
  }
  // A public client's extra audiences (AN16) are product clients other than its own audience, never the console.
  for (const c of suite.publicClients ?? []) {
    for (const a of c.extraAudiences ?? []) {
      if (!products.has(a) || a === c.audience || a === 'di-admin') problems.push(`public client ${c.clientId}: extra audience ${a} must be another product client, not the console`);
    }
  }
  return problems;
}

export interface SuiteConfig {
  realm: string;
  displayName: string;
  /** The realm's login theme: `suite` (keycloak/themes/suite, redesign step 8, docs/plan-motyw-logowania.md). */
  loginTheme?: string;
  personTokenSeconds: number;
  agentTokenSeconds: number;
  clients: SuiteClient[];
  publicClients?: SuitePublicClient[];
  /** Clients whose tokens applications send to an organization's model gateway (AN14); never with a role. */
  modelClients?: SuiteModelClient[];
  identityProviders: { alias: string; providerId: string; displayName: string; clientIdEnv: string; clientSecretEnv: string }[];
  /** Roles of other clients given to a client's service account (ADR 17 §2.4), e.g. di-channels → di-identity:people-reader. */
  serviceRoles?: { client: string; roles: string[]; why?: string }[];
  /** realm-management roles of the di-identity service account, for the people lookup API. */
  identityServiceAccount?: { client: string; realmManagementRoles: string[]; why?: string };
}

export const SUITE_FILE = new URL('../../keycloak/suite.json', import.meta.url);
export const loadSuite = (file: URL = SUITE_FILE): SuiteConfig => JSON.parse(readFileSync(file, 'utf8')) as SuiteConfig;

export const SUITE_SCOPE = 'suite-identity';
/**
 * First sign-in through an organization's own provider (AC1b.2, docs/plan-admin-console-ac1b.md): review the profile,
 * create a new user only if none has that e-mail, make them a member. Nothing links an existing account, so a
 * provider cannot take over a person who signs in with Google (checked on Keycloak 26.4.7, 2026-11-25).
 */
export const CREATE_ONLY_FLOW = 'first broker login - create only';
const CREATE_ONLY_STEPS = ['idp-review-profile', 'idp-create-user-if-unique', 'idp-add-organization-member'];
/**
 * The browser sign-in without a password page (DI1: people have no passwords). A copy of Keycloak's `browser` flow:
 * the session cookie, `kc_idp_hint`, and the organizations' e-mail-first page (an e-mail of an organization's domain
 * goes to its own provider) stay; the password form and its second factor are replaced by a redirect to the realm's
 * provider (Google), so any other e-mail continues there instead of to a password nobody has.
 */
export const BROWSER_FLOW = 'suite browser';
const BROWSER_FALLBACK_CONFIG = 'suite default provider';
/**
 * Scopes every product client gets; `email` only for DI3 clients. `basic` carries `sub` in Keycloak 26;
 * `service_account` (Keycloak adds it to clients with a service account) carries `client_id`, by which other suite
 * services recognise a service token (ADR 17 §2.4).
 */
const BASE_SCOPES = ['acr', 'basic', 'profile', 'roles', 'web-origins', 'service_account', SUITE_SCOPE];

interface Named {
  id: string;
  name?: string;
  clientId?: string;
  alias?: string;
}

const mapper = (name: string, protocolMapper: string, config: Record<string, string>) => ({ name, protocol: 'openid-connect', protocolMapper, config });

/**
 * Roles per organization (docs/plan-role-per-organizacja.md): the built-in `organization` scope carries the
 * organization claim, and with this mapper the claim is an object keyed by alias with each organization's roles from its
 * groups (`organization.<alias>.resource_access.<client>.roles`). Apps and agents ask for `organization:*`. A second
 * membership mapper in another scope makes the claim come out empty in about half the realms (measured on Keycloak
 * 26.7.5: the mappers run in no fixed order), so the suite scope has none.
 */
const ORGANIZATION_SCOPE = 'organization';
const ORGANIZATION_MAPPERS = [
  mapper('organization roles', 'oidc-organization-group-membership-mapper', {
    addGroupRoleMappings: 'true',
    'access.token.claim': 'true',
    'id.token.claim': 'true',
    'introspection.token.claim': 'true',
    'userinfo.token.claim': 'false',
  }),
];
/** Mappers of the suite scope that an earlier version created and this one removes. */
const RETIRED_SCOPE_MAPPERS = ['organization'];

const SCOPE_MAPPERS = [
  // Product roles also in the ID token: applications that read roles from it (DI Release Control reads
  // `resource_access.di-release-control.roles` from the ID token) need them there; the built-in `roles` scope puts
  // them only in the access token (checked on Keycloak 26.4).
  mapper('product roles in ID token', 'oidc-usermodel-client-role-mapper', {
    'claim.name': 'resource_access.${client_id}.roles',
    multivalued: 'true',
    'jsonType.label': 'String',
    'id.token.claim': 'true',
    'access.token.claim': 'false',
    'introspection.token.claim': 'false',
    'userinfo.token.claim': 'false',
  }),
  mapper('kind', 'oidc-usermodel-attribute-mapper', { 'user.attribute': 'kind', 'claim.name': 'kind', 'jsonType.label': 'String', 'access.token.claim': 'true', 'introspection.token.claim': 'true' }),
  mapper('owner', 'oidc-usermodel-attribute-mapper', { 'user.attribute': 'owner', 'claim.name': 'owner', 'jsonType.label': 'String', 'access.token.claim': 'true', 'introspection.token.claim': 'true' }),
];

/** Redirect addresses of a client from REDIRECT_<CLIENT_ID> (comma-separated), e.g. REDIRECT_DI_RELEASE. */
export const redirectsFor = (clientId: string, env: NodeJS.ProcessEnv): string[] =>
  (env[`REDIRECT_${clientId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`] ?? '').split(',').map((u) => u.trim()).filter(Boolean);

export async function configure(admin: Admin, suite: SuiteConfig, env: NodeJS.ProcessEnv = process.env, log: (line: string) => void = () => {}): Promise<void> {
  const R = `/${suite.realm}`;
  const problems = modelClientProblems(suite);
  if (problems.length) throw new Error(problems.join('; '));

  // Realm.
  const realmSettings = {
    realm: suite.realm,
    displayName: suite.displayName,
    // Empty is Keycloak's own theme, so removing the field from suite.json brings the built-in pages back.
    loginTheme: suite.loginTheme ?? '',
    enabled: true,
    organizationsEnabled: true,
    registrationAllowed: false,
    resetPasswordAllowed: false,
    rememberMe: false,
    sslRequired: 'external',
    bruteForceProtected: true,
    accessTokenLifespan: suite.personTokenSeconds,
    // Without it Keycloak ignores every offline session maximum, also a client's own (public clients, offline_access).
    offlineSessionMaxLifespanEnabled: true,
  };
  try {
    await admin.call('GET', R);
    await admin.call('PUT', R, realmSettings);
    log(`realm ${suite.realm}: updated`);
  } catch (err) {
    if (!(err instanceof AdminError) || err.status !== 404) throw err;
    await admin.call('POST', '', realmSettings);
    log(`realm ${suite.realm}: created`);
  }

  // Client scope with the suite claims.
  const scopes = await admin.call<Named[]>('GET', `${R}/client-scopes`);
  let scopeId = scopes.find((s) => s.name === SUITE_SCOPE)?.id;
  if (!scopeId) {
    scopeId = await admin.create(`${R}/client-scopes`, { name: SUITE_SCOPE, protocol: 'openid-connect', attributes: { 'include.in.token.scope': 'false', 'display.on.consent.screen': 'false' } });
    log(`client scope ${SUITE_SCOPE}: created`);
  }
  const present = await admin.call<Named[]>('GET', `${R}/client-scopes/${scopeId}/protocol-mappers/models`);
  for (const m of SCOPE_MAPPERS) {
    const old = present.find((p) => p.name === m.name);
    if (old) await admin.call('PUT', `${R}/client-scopes/${scopeId}/protocol-mappers/models/${old.id}`, { ...m, id: old.id });
    else await admin.call('POST', `${R}/client-scopes/${scopeId}/protocol-mappers/models`, m);
  }
  for (const old of present.filter((p) => RETIRED_SCOPE_MAPPERS.includes(p.name ?? ''))) {
    await admin.call('DELETE', `${R}/client-scopes/${scopeId}/protocol-mappers/models/${old.id}`);
    log(`client scope ${SUITE_SCOPE}: removed the mapper ${old.name} (the organization claim comes from the ${ORGANIZATION_SCOPE} scope)`);
  }
  const orgScopeId = scopes.find((s) => s.name === ORGANIZATION_SCOPE)?.id;
  if (!orgScopeId) throw new Error(`client scope ${ORGANIZATION_SCOPE} does not exist in realm ${suite.realm} (organizations not enabled?)`);
  const orgPresent = await admin.call<Named[]>('GET', `${R}/client-scopes/${orgScopeId}/protocol-mappers/models`);
  for (const m of ORGANIZATION_MAPPERS) {
    const old = orgPresent.find((p) => p.name === m.name);
    if (old) await admin.call('PUT', `${R}/client-scopes/${orgScopeId}/protocol-mappers/models/${old.id}`, { ...m, id: old.id });
    else await admin.call('POST', `${R}/client-scopes/${orgScopeId}/protocol-mappers/models`, m);
  }
  const scopeIds = new Map((await admin.call<Named[]>('GET', `${R}/client-scopes`)).map((s) => [s.name ?? '', s.id]));

  // Realm defaults: no email for new clients (DI3); the suite scope for every new client.
  const defaults = await admin.call<Named[]>('GET', `${R}/default-default-client-scopes`);
  if (defaults.some((d) => d.name === 'email')) await admin.call('DELETE', `${R}/default-default-client-scopes/${scopeIds.get('email')}`);
  if (!defaults.some((d) => d.name === SUITE_SCOPE)) await admin.call('PUT', `${R}/default-default-client-scopes/${scopeId}`);

  // Product clients.
  for (const c of suite.clients) {
    const redirects = redirectsFor(c.clientId, env);
    const body = {
      clientId: c.clientId,
      name: c.name,
      enabled: true,
      protocol: 'openid-connect',
      publicClient: false,
      clientAuthenticatorType: 'client-secret',
      standardFlowEnabled: true,
      implicitFlowEnabled: false,
      directAccessGrantsEnabled: false,
      serviceAccountsEnabled: true,
      redirectUris: redirects,
      webOrigins: ['+'],
      attributes: { 'pkce.code.challenge.method': 'S256', 'post.logout.redirect.uris': redirects.join('##') },
    };
    const found = await admin.call<Named[]>('GET', `${R}/clients?clientId=${encodeURIComponent(c.clientId)}`);
    let id = found[0]?.id;
    if (id) await admin.call('PUT', `${R}/clients/${id}`, { ...body, id });
    else id = await admin.create(`${R}/clients`, body);

    const mappers = await admin.call<Named[]>('GET', `${R}/clients/${id}/protocol-mappers/models`);
    const audience = mapper('audience', 'oidc-audience-mapper', { 'included.client.audience': c.clientId, 'access.token.claim': 'true', 'introspection.token.claim': 'true' });
    const old = mappers.find((m) => m.name === 'audience');
    if (old) await admin.call('PUT', `${R}/clients/${id}/protocol-mappers/models/${old.id}`, { ...audience, id: old.id });
    else await admin.call('POST', `${R}/clients/${id}/protocol-mappers/models`, audience);

    const roles = new Set((await admin.call<Named[]>('GET', `${R}/clients/${id}/roles`)).map((r) => r.name));
    for (const role of [...c.roles, ...(c.serviceOnlyRoles ?? [])]) if (!roles.has(role)) await admin.call('POST', `${R}/clients/${id}/roles`, { name: role });

    const want = new Set([...BASE_SCOPES, ...(c.email ? ['email'] : [])]);
    const have = await admin.call<Named[]>('GET', `${R}/clients/${id}/default-client-scopes`);
    for (const s of have) if (!want.has(s.name ?? '')) await admin.call('DELETE', `${R}/clients/${id}/default-client-scopes/${s.id}`);
    for (const name of want) {
      const sid = scopeIds.get(name);
      if (!sid) throw new Error(`client scope ${name} does not exist in realm ${suite.realm}`);
      if (!have.some((s) => s.name === name)) await admin.call('PUT', `${R}/clients/${id}/default-client-scopes/${sid}`);
    }
    log(`client ${c.clientId}: ${found.length ? 'updated' : 'created'} (roles ${c.roles.join(', ')}${c.email ? ', email' : ''}${redirects.length ? '' : ', no redirect addresses yet'})`);
  }

  // Service accounts: roles other suite applications need when they call each other (ADR 17 §2.4).
  const clientUuid = async (clientId: string): Promise<string> => {
    const found = (await admin.call<Named[]>('GET', `${R}/clients?clientId=${encodeURIComponent(clientId)}`))[0];
    if (!found) throw new Error(`client ${clientId} does not exist in realm ${suite.realm}`);
    return found.id;
  };
  const grantToServiceAccount = async (clientId: string, roleClient: string, roleNames: string[]) => {
    const sa = await admin.call<Named>('GET', `${R}/clients/${await clientUuid(clientId)}/service-account-user`);
    const target = await clientUuid(roleClient);
    const have = new Set((await admin.call<Named[]>('GET', `${R}/users/${sa.id}/role-mappings/clients/${target}`)).map((r) => r.name));
    const roles = [];
    for (const name of roleNames) if (!have.has(name)) roles.push(await admin.call('GET', `${R}/clients/${target}/roles/${encodeURIComponent(name)}`));
    if (roles.length) await admin.call('POST', `${R}/users/${sa.id}/role-mappings/clients/${target}`, roles);
  };
  for (const s of suite.serviceRoles ?? []) {
    const byClient = new Map<string, string[]>();
    for (const spec of s.roles) {
      const [roleClient, role] = spec.split(':');
      if (!roleClient || !role) throw new Error(`service role ${spec} is not <client>:<role>`);
      byClient.set(roleClient, [...(byClient.get(roleClient) ?? []), role]);
    }
    for (const [roleClient, roles] of byClient) await grantToServiceAccount(s.client, roleClient, roles);
    log(`service account ${s.client}: ${s.roles.join(', ')}`);
  }
  if (suite.identityServiceAccount) {
    await grantToServiceAccount(suite.identityServiceAccount.client, 'realm-management', suite.identityServiceAccount.realmManagementRoles);
    log(`service account ${suite.identityServiceAccount.client}: realm-management ${suite.identityServiceAccount.realmManagementRoles.join(', ')}`);
  }

  // Public clients (no secret, PKCE): only the roles of their product client reach the token (no full scope), and the
  // audience is that client, so other products' verifiers refuse the token.
  for (const c of suite.publicClients ?? []) {
    const redirects = [...c.redirectUris, ...redirectsFor(c.clientId, env)];
    const body = {
      clientId: c.clientId,
      name: c.name,
      enabled: true,
      protocol: 'openid-connect',
      publicClient: true,
      standardFlowEnabled: redirects.length > 0,
      implicitFlowEnabled: false,
      directAccessGrantsEnabled: false,
      serviceAccountsEnabled: false,
      fullScopeAllowed: false,
      redirectUris: redirects,
      webOrigins: [],
      attributes: {
        'pkce.code.challenge.method': 'S256',
        'post.logout.redirect.uris': '',
        'oauth2.device.authorization.grant.enabled': String(c.deviceGrant === true),
        ...(c.offlineSession
          ? {
              'client.offline.session.idle.timeout': String(c.offlineSession.idleSeconds),
              'client.offline.session.max.lifespan': String(c.offlineSession.maxSeconds),
            }
          : {}),
      },
    };
    const found = await admin.call<Named[]>('GET', `${R}/clients?clientId=${encodeURIComponent(c.clientId)}`);
    let id = found[0]?.id;
    if (id) await admin.call('PUT', `${R}/clients/${id}`, { ...body, id });
    else id = await admin.create(`${R}/clients`, body);

    const mappers = await admin.call<Named[]>('GET', `${R}/clients/${id}/protocol-mappers/models`);
    const audience = mapper('audience', 'oidc-audience-mapper', { 'included.client.audience': c.audience, 'access.token.claim': 'true', 'introspection.token.claim': 'true' });
    const old = mappers.find((m) => m.name === 'audience');
    if (old) await admin.call('PUT', `${R}/clients/${id}/protocol-mappers/models/${old.id}`, { ...audience, id: old.id });
    else await admin.call('POST', `${R}/clients/${id}/protocol-mappers/models`, audience);
    const extra = new Set(c.extraAudiences ?? []);
    for (const m of mappers) {
      if (m.name?.startsWith('audience-') && !extra.has(m.name.slice('audience-'.length))) await admin.call('DELETE', `${R}/clients/${id}/protocol-mappers/models/${m.id}`);
    }
    for (const target of extra) {
      const more = mapper(`audience-${target}`, 'oidc-audience-mapper', { 'included.client.audience': target, 'access.token.claim': 'true', 'introspection.token.claim': 'true' });
      const had = mappers.find((m) => m.name === `audience-${target}`);
      if (had) await admin.call('PUT', `${R}/clients/${id}/protocol-mappers/models/${had.id}`, { ...more, id: had.id });
      else await admin.call('POST', `${R}/clients/${id}/protocol-mappers/models`, more);
    }

    const target = await clientUuid(c.audience);
    const productRoles = await admin.call<Named[]>('GET', `${R}/clients/${target}/roles`);
    const mapped = new Set((await admin.call<Named[]>('GET', `${R}/clients/${id}/scope-mappings/clients/${target}`)).map((r) => r.name));
    const missing = productRoles.filter((r) => !mapped.has(r.name));
    if (missing.length) await admin.call('POST', `${R}/clients/${id}/scope-mappings/clients/${target}`, missing);

    const want = new Set(BASE_SCOPES.filter((s) => s !== 'service_account'));
    const have = await admin.call<Named[]>('GET', `${R}/clients/${id}/default-client-scopes`);
    for (const s of have) if (!want.has(s.name ?? '')) await admin.call('DELETE', `${R}/clients/${id}/default-client-scopes/${s.id}`);
    for (const name of want) {
      const sid = scopeIds.get(name);
      if (!sid) throw new Error(`client scope ${name} does not exist in realm ${suite.realm}`);
      if (!have.some((s) => s.name === name)) await admin.call('PUT', `${R}/clients/${id}/default-client-scopes/${sid}`);
    }
    // Optional scopes: `organization` (apps ask for `organization:*` to get each organization's roles,
    // docs/plan-role-per-organizacja.md) and `offline_access` only with `offlineSession` (MCP clients ask for it,
    // SEP-2207); its offline session ends by the limits above. `phone`, `address` and the other realm defaults are not
    // for products (DI3).
    const wantOptional = new Set(['organization', ...(c.offlineSession ? ['offline_access'] : [])]);
    const haveOptional = await admin.call<Named[]>('GET', `${R}/clients/${id}/optional-client-scopes`);
    for (const s of haveOptional) if (!wantOptional.has(s.name ?? '')) await admin.call('DELETE', `${R}/clients/${id}/optional-client-scopes/${s.id}`);
    for (const name of wantOptional) {
      const sid = scopeIds.get(name);
      if (!sid) throw new Error(`client scope ${name} does not exist in realm ${suite.realm}`);
      if (!haveOptional.some((s) => s.name === name)) await admin.call('PUT', `${R}/clients/${id}/optional-client-scopes/${sid}`);
    }
    const offline = c.offlineSession ? `offline_access for ${c.offlineSession.idleSeconds / 3600} h idle, ${c.offlineSession.maxSeconds / 86400} days at most` : 'no offline_access';
    const flow = c.deviceGrant ? (redirects.length ? 'PKCE and device code' : 'device code') : 'PKCE';
    log(`public client ${c.clientId}: ${found.length ? 'updated' : 'created'} (for ${c.audience}${extra.size ? `, also audience ${[...extra].join(', ')} without roles` : ''}, ${flow}, no email, ${offline})`);
  }

  // Model gateway clients (AN14): confidential, client credentials only, no full scope, no role on the service account
  // (any found is removed: the token leaves the suite) and no mapper of their own: the audience comes only from an
  // organization's scope. Step 8f removes the shared audience `di-model-gateway` that earlier runs gave them (M2).
  for (const c of suite.modelClients ?? []) {
    const body = {
      clientId: c.clientId,
      name: c.name,
      enabled: true,
      protocol: 'openid-connect',
      publicClient: false,
      clientAuthenticatorType: 'client-secret',
      standardFlowEnabled: false,
      implicitFlowEnabled: false,
      directAccessGrantsEnabled: false,
      serviceAccountsEnabled: true,
      fullScopeAllowed: false,
      redirectUris: [],
      webOrigins: [],
      attributes: { 'oauth2.device.authorization.grant.enabled': 'false', 'post.logout.redirect.uris': '' },
    };
    const found = await admin.call<Named[]>('GET', `${R}/clients?clientId=${encodeURIComponent(c.clientId)}`);
    let id = found[0]?.id;
    if (id) await admin.call('PUT', `${R}/clients/${id}`, { ...body, id });
    else id = await admin.create(`${R}/clients`, body);

    const mappers = await admin.call<Named[]>('GET', `${R}/clients/${id}/protocol-mappers/models`);
    for (const m of mappers) await admin.call('DELETE', `${R}/clients/${id}/protocol-mappers/models/${m.id}`);

    const want = new Set(MODEL_CLIENT_SCOPES);
    const have = await admin.call<Named[]>('GET', `${R}/clients/${id}/default-client-scopes`);
    for (const s of have) if (!want.has(s.name ?? '')) await admin.call('DELETE', `${R}/clients/${id}/default-client-scopes/${s.id}`);
    for (const name of want) {
      const sid = scopeIds.get(name);
      if (!sid) throw new Error(`client scope ${name} does not exist in realm ${suite.realm}`);
      if (!have.some((s) => s.name === name)) await admin.call('PUT', `${R}/clients/${id}/default-client-scopes/${sid}`);
    }
    // Optional: only the organizations' scopes (model-gateway-<alias>, added below); anything else goes.
    for (const s of await admin.call<Named[]>('GET', `${R}/clients/${id}/optional-client-scopes`)) {
      if (!(s.name ?? '').startsWith('model-gateway-')) await admin.call('DELETE', `${R}/clients/${id}/optional-client-scopes/${s.id}`);
    }

    const sa = await admin.call<Named>('GET', `${R}/clients/${id}/service-account-user`);
    const mappings = await admin.call<{ clientMappings?: Record<string, { id: string; mappings?: { id: string; name: string }[] }> }>('GET', `${R}/users/${sa.id}/role-mappings`);
    for (const m of Object.values(mappings.clientMappings ?? {})) {
      if (m.mappings?.length) await admin.call('DELETE', `${R}/users/${sa.id}/role-mappings/clients/${m.id}`, m.mappings);
    }
    log(`model client ${c.clientId}: ${found.length ? 'updated' : 'created'} (for ${c.app} at a model gateway, audience ${MODEL_GATEWAY_AUDIENCE}:<alias> by scope only, no roles)`);
  }

  // One scope per organization for a token to its model gateway (step 8a of docs/plan-model-wielu-firm.md, M1, M5).
  // Never removes an organization or another organization's scope.
  if ((suite.modelClients ?? []).length) {
    const aliases = await organizationAliases(admin, suite.realm);
    for (const alias of aliases) await ensureModelScope(admin, suite, alias);
    log(`model gateway scopes: ${aliases.length ? aliases.map(modelScopeName).join(', ') : 'none (no organization yet)'}`);
  }

  // Identity providers (Google first, DI2); skipped until the client id and secret are set.
  for (const p of suite.identityProviders) {
    const clientId = env[p.clientIdEnv]?.trim();
    const clientSecret = env[p.clientSecretEnv]?.trim();
    if (!clientId || !clientSecret) {
      log(`identity provider ${p.alias}: skipped (${p.clientIdEnv} and ${p.clientSecretEnv} are not set)`);
      continue;
    }
    const body = {
      alias: p.alias,
      providerId: p.providerId,
      displayName: p.displayName,
      enabled: true,
      trustEmail: true,
      storeToken: false,
      config: { clientId, clientSecret, syncMode: 'IMPORT', defaultScope: 'openid email profile', guiOrder: '1' },
    };
    const providers = await admin.call<Named[]>('GET', `${R}/identity-provider/instances`);
    if (providers.some((x) => x.alias === p.alias)) await admin.call('PUT', `${R}/identity-provider/instances/${p.alias}`, body);
    else await admin.call('POST', `${R}/identity-provider/instances`, body);

    // DI3: Google sends no username, and Keycloak would then take the e-mail, which reaches every application as
    // `preferred_username` (seen on Keycloak 26.4.7, 2026-11-25). The username is `<alias>.<subject>` instead, set again
    // at every sign-in (FORCE), so earlier e-mail usernames are replaced at the person's next sign-in.
    const username = {
      name: 'username from subject',
      identityProviderAlias: p.alias,
      identityProviderMapper: 'oidc-username-idp-mapper',
      config: { template: '${ALIAS}.${CLAIM.sub}', syncMode: 'FORCE' },
    };
    const idpMappers = await admin.call<Named[]>('GET', `${R}/identity-provider/instances/${p.alias}/mappers`);
    const oldMapper = idpMappers.find((m) => m.name === username.name);
    if (oldMapper) await admin.call('PUT', `${R}/identity-provider/instances/${p.alias}/mappers/${oldMapper.id}`, { ...username, id: oldMapper.id });
    else await admin.call('POST', `${R}/identity-provider/instances/${p.alias}/mappers`, username);
    log(`identity provider ${p.alias}: configured (username from the provider's subject, never the e-mail)`);
  }

  // The first sign-in flow for organizations' own providers; its steps are set again when they differ.
  const flows = await admin.call<Named[]>('GET', `${R}/authentication/flows`);
  if (!flows.some((f) => f.alias === CREATE_ONLY_FLOW)) {
    await admin.call('POST', `${R}/authentication/flows`, { alias: CREATE_ONLY_FLOW, providerId: 'basic-flow', topLevel: true, builtIn: false, description: 'AC1b.2: create a new user and make them a member; never link an existing account' });
  }
  const flowPath = `${R}/authentication/flows/${encodeURIComponent(CREATE_ONLY_FLOW)}/executions`;
  let steps = await admin.call<{ id: string; providerId: string; requirement: string }[]>('GET', flowPath);
  if (JSON.stringify(steps.map((e) => e.providerId)) !== JSON.stringify(CREATE_ONLY_STEPS)) {
    for (const e of steps) await admin.call('DELETE', `${R}/authentication/executions/${e.id}`);
    for (const provider of CREATE_ONLY_STEPS) await admin.call('POST', `${flowPath}/execution`, { provider });
    steps = await admin.call('GET', flowPath);
  }
  for (const e of steps) if (e.requirement !== 'REQUIRED') await admin.call('PUT', flowPath, { id: e.id, requirement: 'REQUIRED' });
  log(`authentication flow ${CREATE_ONLY_FLOW}: ${CREATE_ONLY_STEPS.join(', ')}`);

  await configureBrowserFlow(admin, R, log);

  // A person may not change their username (the review form at the first sign-in offered it): only an administrator.
  const profile = await admin.call<{ attributes: { name: string; permissions?: { view?: string[]; edit?: string[] } }[] }>('GET', `${R}/users/profile`);
  const usernameAttribute = profile.attributes.find((a) => a.name === 'username');
  if (usernameAttribute && JSON.stringify(usernameAttribute.permissions?.edit) !== JSON.stringify(['admin'])) {
    usernameAttribute.permissions = { view: usernameAttribute.permissions?.view ?? ['admin', 'user'], edit: ['admin'] };
    await admin.call('PUT', `${R}/users/profile`, profile);
  }
}

interface Execution {
  id: string;
  level: number;
  providerId?: string;
  displayName?: string;
  authenticationFlow?: boolean;
  requirement: string;
  authenticationConfig?: string;
}

/** `BROWSER_FLOW` as the realm's browser flow, rebuilt when its steps differ; skipped while no provider is configured. */
async function configureBrowserFlow(admin: Admin, R: string, log: (line: string) => void): Promise<void> {
  const providers = await admin.call<Named[]>('GET', `${R}/identity-provider/instances`);
  const fallback = providers.find((p) => p.alias === 'google')?.alias;
  if (!fallback) {
    log(`authentication flow ${BROWSER_FLOW}: skipped (no google provider yet; the password page stays, unusable)`);
    return;
  }
  const realm = await admin.call<{ browserFlow?: string }>('GET', R);
  const path = (alias: string) => `${R}/authentication/flows/${encodeURIComponent(alias)}/executions`;
  const flows = await admin.call<Named[]>('GET', `${R}/authentication/flows`);
  if (flows.some((f) => f.alias === BROWSER_FLOW) && !(await browserFlowFits(admin, R, path, fallback))) {
    if (realm.browserFlow === BROWSER_FLOW) await admin.call('PUT', R, { browserFlow: 'browser' });
    const id = flows.find((f) => f.alias === BROWSER_FLOW)?.id;
    await admin.call('DELETE', `${R}/authentication/flows/${id}`);
    flows.splice(flows.findIndex((f) => f.alias === BROWSER_FLOW), 1);
  }
  if (!flows.some((f) => f.alias === BROWSER_FLOW)) {
    await admin.call('POST', `${R}/authentication/flows/browser/copy`, { newName: BROWSER_FLOW });
    const steps = await admin.call<Execution[]>('GET', path(BROWSER_FLOW));
    const forms = formsOf(steps);
    if (!forms?.displayName) throw new Error(`authentication flow ${BROWSER_FLOW}: no "forms" step in the copy of browser`);
    for (const e of childrenOf(steps, forms)) await admin.call('DELETE', `${R}/authentication/executions/${e.id}`);
    await admin.call('POST', `${path(forms.displayName)}/execution`, { provider: 'identity-provider-redirector' });
    const redirect = childrenOf(await admin.call<Execution[]>('GET', path(BROWSER_FLOW)), forms)[0];
    if (!redirect) throw new Error(`authentication flow ${BROWSER_FLOW}: the redirect step was not added`);
    await admin.call('PUT', path(BROWSER_FLOW), { id: redirect.id, requirement: 'REQUIRED' });
    await admin.call('POST', `${R}/authentication/executions/${redirect.id}/config`, { alias: BROWSER_FALLBACK_CONFIG, config: { defaultProvider: fallback } });
  }
  if (realm.browserFlow !== BROWSER_FLOW) await admin.call('PUT', R, { browserFlow: BROWSER_FLOW });
  log(`authentication flow ${BROWSER_FLOW}: e-mail first (organizations' providers), then ${fallback}; no password page`);
}

const formsOf = (steps: Execution[]) => steps.find((e) => e.level === 0 && e.authenticationFlow && /forms$/.test(e.displayName ?? ''));

/** The executions inside a level-0 subflow: those after it, deeper, until the next level-0 step. */
function childrenOf(steps: Execution[], parent: Execution): Execution[] {
  const out: Execution[] = [];
  for (const e of steps.slice(steps.findIndex((s) => s.id === parent.id) + 1)) {
    if (e.level === 0) break;
    if (e.level === 1) out.push(e);
  }
  return out;
}

async function browserFlowFits(admin: Admin, R: string, path: (alias: string) => string, fallback: string): Promise<boolean> {
  const steps = await admin.call<Execution[]>('GET', path(BROWSER_FLOW));
  const forms = formsOf(steps);
  const inside = forms ? childrenOf(steps, forms) : [];
  if (!steps.some((e) => e.providerId === 'organization') || steps.some((e) => e.providerId === 'auth-username-password-form')) return false;
  const step = inside.length === 1 ? inside[0] : undefined;
  if (step?.providerId !== 'identity-provider-redirector' || step.requirement !== 'REQUIRED' || !step.authenticationConfig) return false;
  const config = await admin.call<{ config?: Record<string, string> }>('GET', `${R}/authentication/config/${step.authenticationConfig}`);
  return config.config?.defaultProvider === fallback;
}
