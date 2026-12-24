import { createHash } from 'node:crypto';
import { adminRoutes, ADMIN_SESSION_COOKIE, ADMIN_LOGIN_COOKIE } from '../src/admin/routes.ts';
import { DOMAIN_TAKEN, DirectoryError, NOT_ADDABLE, type Directory, type Person, type AgentView, type RoleHolders } from '../src/admin/directory.ts';
import { suiteApplications, type Application } from '../src/admin/apps.ts';
import { suiteConnections, type ConnectionStateSource, type ToolView } from '../src/admin/connections.ts';
import type { Model, ModelState, OperatingModelClient } from '../src/admin/operating-model.ts';
import { NOT_SERVED, type ChannelsClient, type ChannelsState, type ChannelsUpdate, type SlackAnswer, type SlackInstall } from '../src/admin/channels-settings.ts';
import type { AppStatus, Check, Listing, ModelAppClient } from '../src/admin/model-connection.ts';
import { loadSuite } from '../src/keycloak/configure.ts';
import { memoryAdminStore } from '../src/admin/store.ts';
import { buildApp } from '../src/app.ts';
import { createVerifier } from '../src/auth/oidc.ts';
import { loadVocabulary } from '../src/events/envelope.ts';
import { memoryEventStore } from '../src/events/store.ts';
import { ISSUER, JWKS, SECRET, token } from './helpers.ts';

/**
 * The admin console's fakes (an issuer with the code flow and PKCE, Keycloak's directory, pdi and DI Channels), shared
 * by test/admin.test.ts and the browser check in browser-test/.
 */

export const PUBLIC = 'http://127.0.0.1:3200';
export const PRODUCTS = { 'di-release': ['viewer', 'editor', 'admin'], 'di-admin': ['admin'] };
export const ADMIN_SUB = '11111111-1111-4111-8111-111111111111';

// Roles per organization (docs/plan-role-per-organizacja.md): the console's roles in each organization of the token.
export const adminToken = (roles = ['admin'], organization: string[] = ['acme'], sub = ADMIN_SUB) =>
  token({
    aud: ['di-admin'], azp: 'di-admin', sub, name: 'Adm Test', email: 'adm@acme.test', resource_access: {},
    organization: Object.fromEntries(organization.map((o) => [o, { resource_access: { 'di-admin': { roles } } }])),
  });

export function fakeIssuer() {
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
export function fakeDirectory() {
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
  /** Each question whether a person still administers an organization; `down`: Keycloak does not answer it. */
  const standingAsked: string[] = [];
  const down = { value: false };
  const domains = new Map([['acme', ['acme.test']], ['globex', ['globex.test']]]);
  const providers = new Map<string, { alias: string; kind: 'oidc' | 'saml'; issuer: string; clientId: string; metadataUrl: string; domain: string; secret: string }>();
  const directory: Directory = {
    async people(org) { return structuredClone(people.get(org) ?? []); },
    async administers(org, id) {
      standingAsked.push(`${org} ${id}`);
      if (down.value) throw new Error('connect ECONNREFUSED keycloak:8080');
      return Boolean(people.get(org)?.find((p) => p.id === id)?.roles.includes('di-admin:admin'));
    },
    async add(org, email) {
      const p = [...people.values()].flat().find((x) => x.email === email) ?? known.get(email);
      const mine = people.get(org)!.some((x) => x.id === p?.id);
      if (!p || (!mine && [...people.values()].flat().some((x) => x.id === p.id))) throw new DirectoryError(NOT_ADDABLE);
      if (!mine) people.get(org)!.push(p);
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
    async domains(org) { return [...(domains.get(org) ?? [])]; },
    async domainTaken(org, domain) { return [...domains].some(([o, list]) => o !== org && list.includes(domain)); },
    async addDomain(org, domain) {
      if ([...domains].some(([o, list]) => o !== org && list.includes(domain))) throw new DirectoryError(DOMAIN_TAKEN);
      const list = domains.get(org) ?? [];
      if (!list.includes(domain)) domains.set(org, [...list, domain]);
    },
    async removeDomain(org, domain) {
      const list = domains.get(org) ?? [];
      if (!list.includes(domain)) return false;
      domains.set(org, list.filter((d) => d !== domain));
      return true;
    },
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
  return { directory, people, agents, providers, domains, grantLog, standingAsked, down };
}

export function setup(options: { now?: () => number; applications?: Application[]; connections?: ToolView[]; connectionStates?: ConnectionStateSource; operatingModel?: OperatingModelClient; channelsSettings?: ChannelsClient; modelApps?: ModelAppClient[]; resolveTxt?: (name: string) => Promise<string[][]>; products?: Record<string, string[]>; suiteOrganization?: string; onRoute?: (route: { method: string | string[]; url: string }) => void } = {}) {
  const issuer = fakeIssuer();
  const dir = fakeDirectory();
  const store = memoryAdminStore(options.now);
  const app = buildApp({
    version: '0.0.0', eventsSecret: SECRET, vocabulary: loadVocabulary(), events: memoryEventStore(), checkDatabase: async () => {},
    verifier: createVerifier({ issuer: ISSUER, audience: 'di-identity', fetchJwks: async () => JWKS }),
  });
  // Sees every route the console registers (test/admin-isolation.test.ts).
  if (options.onRoute) app.addHook('onRoute', options.onRoute);
  adminRoutes(app, {
    issuer: ISSUER, clientId: 'di-admin', clientSecret: 'dummy-admin-secret', publicUrl: PUBLIC,
    verifier: createVerifier({ issuer: ISSUER, audience: 'di-admin', fetchJwks: async () => JWKS }),
    store, directory: dir.directory, products: options.products ?? PRODUCTS, applications: options.applications ?? suiteApplications(loadSuite(), {}),
    connections: options.connections ?? suiteConnections({}), fetchImpl: issuer.fetchImpl, ...(options.now ? { now: options.now } : {}),
    ...(options.connectionStates ? { connectionStates: options.connectionStates } : {}),
    ...(options.operatingModel ? { operatingModel: options.operatingModel } : {}),
    ...(options.channelsSettings ? { channelsSettings: options.channelsSettings } : {}),
    ...(options.modelApps ? { modelApps: options.modelApps } : {}),
    ...(options.suiteOrganization ? { suiteOrganization: options.suiteOrganization } : {}),
    ...(options.resolveTxt ? { resolveTxt: options.resolveTxt } : {}),
  });
  return { app, issuer, store, ...dir };
}

export type App = ReturnType<typeof setup>['app'];
export const cookieOf = (setCookie: string | string[] | undefined, name: string) =>
  [setCookie ?? []].flat().find((c) => c.startsWith(`${name}=`) && !c.startsWith(`${name}=;`))?.split(';')[0];

export async function signIn(app: App, issuer: ReturnType<typeof fakeIssuer>) {
  const start = await app.inject({ url: '/admin/login' });
  const login = cookieOf(start.headers['set-cookie'], ADMIN_LOGIN_COOKIE) ?? '';
  const back = await app.inject({ url: `/admin/callback?${issuer.approve(String(start.headers.location))}`, headers: { cookie: login } });
  return { back, session: cookieOf(back.headers['set-cookie'], ADMIN_SESSION_COOKIE) };
}

/** pdi's side as the console sees it: the stored model, its history and every write it received. */
export function fakeDecision(initial: Model | null = null, over: Partial<ModelState> = {}) {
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

export const CH_DEFAULTS: ChannelsState['settings'] = {
  quiet_hours: { from: 18, until: 8, weekends: true, time_zone: 'Europe/Warsaw' }, approver: null, watch: [], suggestions: { problems: true, decisions: true },
};

/** DI Channels' side as the console sees it: the stored settings, the environment's fields and every write it received. */
export function fakeChannels(over: Partial<ChannelsState> = {}) {
  const s = {
    settings: structuredClone(CH_DEFAULTS), history: [] as ChannelsState['history'], writes: [] as ChannelsUpdate[], refuse: 0, clock: 0,
    /** false: DI Channels serves no workspace for the organization (404 on read). */
    served: true,
    connects: [] as { organization: string; by: { name: string; id: string } }[],
    disconnects: [] as string[],
    connectAnswer: null as SlackAnswer<SlackInstall> | null,
    disconnectAnswer: null as SlackAnswer<true> | null,
  };
  const state = (organization: string): ChannelsState => ({
    organization, settings: s.settings, managed: [], editable: true, slack: { state: 'connected', team: 'Acme <Slack>', missing_scopes: [] }, history: s.history, ...over,
  });
  const client: ChannelsClient = {
    async read(organization) { return s.served ? { state: state(organization) } : { unavailable: NOT_SERVED }; },
    async write(organization, update) {
      s.writes.push(structuredClone(update));
      if (s.refuse) return { refused: s.refuse, problems: s.refuse === 422 ? ['quiet_hours.time_zone is not a known time zone'] : [] };
      if ((s.settings.updated_at ?? null) !== update.base) return { refused: 409, problems: [] };
      s.settings = { ...CH_DEFAULTS, ...update.settings, updated_at: `2026-12-08T11:00:0${s.clock++}Z` };
      s.history.unshift({ at: s.settings.updated_at!, by: update.by.name, what: update.what });
      return { state: state(organization) };
    },
    async connectSlack(organization, by) {
      s.connects.push({ organization, by });
      return s.connectAnswer ?? { ok: { organization, install_url: `https://slack.com/oauth/v2/authorize?client_id=1.2&state=st-${organization}`, expires_at: '2026-12-23T12:10:00Z' } };
    },
    async disconnectSlack(organization) {
      s.disconnects.push(organization);
      const answer = s.disconnectAnswer ?? { ok: true as const };
      if ('ok' in answer) s.served = false;
      return answer;
    },
  };
  return { s, client };
}

/**
 * An application as the AI model page sees it (AN14 step 2): what it answers to a list, a check and its state. `noKey`
 * answers like an application without a key for the gateway; `down` like one that cannot be reached.
 */
export function fakeModelApp(app = 'di-definition', over: { models?: string[]; protocol?: 'openai' | 'anthropic'; noKey?: boolean; down?: boolean; fail?: Check['reason'] } = {}) {
  const asked: string[] = [];
  const at = '2026-12-18T10:00:00Z';
  const client: ModelAppClient = {
    app,
    async list(organization) {
      asked.push(`list ${organization}`);
      if (over.down) return { unavailable: 'the application could not be reached' };
      const listing: Listing = over.noKey
        ? { at, outcome: 'failed', reason: 'no_key', protocol: null, models: [] }
        : { at, outcome: 'listed', protocol: over.protocol ?? 'anthropic', models: over.models ?? ['delivery-default', 'delivery-fast', 'delivery-large'] };
      return { value: listing };
    },
    async check(organization, request) {
      asked.push(`check ${organization} ${request.model} ${request.by.name}`);
      if (over.down) return { unavailable: 'no answer in time' };
      const check: Check = over.noKey ? { model: request.model, at, outcome: 'failed', reason: 'no_key' }
        : over.fail ? { model: request.model, at, outcome: 'failed', reason: over.fail }
        : { model: request.model, at, outcome: 'passed', latency_ms: 840 };
      return { value: check };
    },
    async status(organization) {
      asked.push(`status ${organization}`);
      if (over.down) return { unavailable: 'the application could not be reached' };
      const status: AppStatus = over.noKey ? { app, source: 'suite', ai: 'off', reason: 'no_key', key: 'missing' } : { app, source: 'suite', ai: 'on', key: 'not_needed', model: 'delivery-default' };
      return { value: status };
    },
  };
  return { client, asked };
}
