import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { TokenError, rolesIn, type Verifier } from '../auth/oidc.ts';
import { DOMAIN_TAKEN, DirectoryError, NOT_ADDABLE, type Directory, type Person } from './directory.ts';
import type { Application } from './apps.ts';
import { connectedTools, statesNotReported, type ConnectedTool, type ConnectionState, type ConnectionStateSource, type ToolView } from './connections.ts';
import { page, peopleBody, invitationsBody, joinedPage, signInBody, agentsBody, permissionsSection, appsBody, connectionsBody, logBody, operatingModelBody, channelsBody, slackResultOf, modelBody, refusal, confirmBody, homeBody, slackHandoffBody, type Confirmation, type HomeApp, type OperatingModelView, type ChannelsView, type ModelView } from './pages.ts';
import { CONTRACT_VERSION, columnsOf, executeGrants, permissionsProblems, rowsFromForm, type AgentPermissions } from './agent-permissions.ts';
import { AUTHS, REASON_TEXT, checkBaseUrl, connectionProblems, isModel, stamp, type Auth, type Check, type Listing, type ModelAppClient, type ModelConnection } from './model-connection.ts';
import { CONSOLE_ASSETS } from './assets.ts';
import { CHANNEL, CHANNELS_APP, NOT_SERVED, timeZones, validTimeZone, type ChannelsClient, type ChannelsSettings, type Field as ChannelsField } from './channels-settings.ts';
import { DECISION_APP, TYPE_NAME, modelProblems, type Model, type ModelState, type OperatingModelClient, type Person as ModelPerson, type Rule } from './operating-model.ts';
import { checkIssuer, checkMetadataUrl } from './discovery.ts';
import { appsOn, cannotTurnOff, cannotTurnOn, roleOfOffApp, unavailableIn } from './packages.ts';
import type { AdminSession, AdminStore, Invitation } from './store.ts';
import { SUITE_OWNER } from './owner-invitation.ts';
import { firstSteps } from './first-steps.ts';
import { PENDING_MAX, TXT_NAME, lookupTxt, normalDomain, systemTxtResolver, txtMatches, type TxtResolver } from './domains.ts';

/**
 * The admin console, stage AC1 (docs/plan-admin-console.md): people of the admin's organizations, their product
 * roles, the organizations' agents and the change log; AC1b.1 (docs/plan-admin-console-ac1b.md): invitations by link; AC2 step 1
 * (docs/plan-admin-console-ac2.md): the suite's applications, read only; Connections step 1 (docs/plan-admin-console-connections.md):
 * the external tools each application connects to, read only, with the state each application reports (step 1b); packages
 * (docs/plan-admin-console-packages.md): applications turned on or off per organization, with the dependencies between them. Sign-in through the suite (client `di-admin`, code flow with
 * PKCE); the access token is checked by the template's verifier; only a person with `di-admin:admin` gets in, and
 * only to the organizations in their token, as long as they administer them (docs/plan-administrator-firmy.md, step 2). Sessions live in the store (only a SHA-256 of the cookie value); every
 * change needs the form token of the session and this origin, and goes to the log.
 */
export const ADMIN_SESSION_COOKIE = 'di_admin_session';
export const ADMIN_LOGIN_COOKIE = 'di_admin_login';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LOGIN_TTL_MS = 10 * 60 * 1000;
/** How long a page trusts the last reading that the person administers the organization; a change never does. */
const STANDING_MS = 60 * 1000;
const TIMEOUT_MS = 5000;
/** How long the sidebar's Connected section shows a reading before asking the applications again (step 4). */
const SIDEBAR_STATES_MS = 5 * 60 * 1000;
const ADMIN_ROLE = 'di-admin:admin';
const ORG = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const ID = /^[A-Za-z0-9-]{1,64}$/;
const AGENT = /^agent-[a-z0-9-]{1,100}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;
const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const CHANGED_MEANWHILE = 'Someone changed the operating model meanwhile. Open the page again and repeat your change.';
const MODEL_CHANGED_MEANWHILE = 'Someone changed the AI model connection meanwhile. Open the page again and repeat your change.';
const PERMISSIONS_CHANGED_MEANWHILE = 'Someone changed the agent permissions meanwhile. Open the page again and repeat your change.';
const CHANNELS_CHANGED_MEANWHILE = 'Someone changed the channel settings meanwhile. Open the page again and repeat your change.';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface AdminInput {
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** The console's public origin, e.g. http://127.0.0.1:3200; the suite sends people back to /admin/callback. */
  publicUrl: string;
  /** Checks access tokens issued to `clientId`. */
  verifier: Verifier;
  store: AdminStore;
  directory: Directory;
  /** Product clients and their roles, from keycloak/suite.json (without di-identity itself). */
  products: Record<string, string[]>;
  /** The suite's applications for the Applications page (AC2 step 1), built at start from suite.json and APP_URL_…. */
  applications: Application[];
  /** The tools the applications connect to, for the Connections page (step 1), built at start from the catalogue and APP_URL_…. */
  connections: ToolView[];
  /** The live state of each application's connections (step 1b, `applicationConnectionStates`); without it every state is not reported. */
  connectionStates?: ConnectionStateSource;
  /** DI Decision's operating model through pdi's API (AC3); without it the page says DI Decision is not connected. */
  operatingModel?: OperatingModelClient;
  /** DI Channels' notification rules through its API (AC4); without it the page says DI Channels is not connected. */
  channelsSettings?: ChannelsClient;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** A console on localhost: an organization's provider may also be on localhost over http (AC1b.2). */
  allowLocalProviders?: boolean;
  /**
   * The applications the AI model page (AN14 step 2) asks to read the model list, to check a model and for their state,
   * in the order they are tried; those with APP_URL_… and MODEL_SECRET_… (`modelAppLinks`). Empty: none is connected.
   */
  modelApps?: ModelAppClient[];
  /**
   * SUITE_ORGANIZATION (step 4 of docs/plan-administrator-firmy.md, D2): the only organization that may use the
   * applications marked `singleOrganization`. Unset: every organization may use every application, as before.
   */
  suiteOrganization?: string;
  /** TXT records of a DNS name, for confirming a domain (step 6, D4); the system's resolver by default. */
  resolveTxt?: TxtResolver;
}

const random = () => randomBytes(32).toString('base64url');
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function cookie(request: FastifyRequest, name: string): string {
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return '';
}

export function adminRoutes(app: FastifyInstance, input: AdminInput): void {
  const now = input.now ?? Date.now;
  const fetchImpl = input.fetchImpl ?? fetch;
  const origin = new URL(input.publicUrl).origin;
  const secure = input.publicUrl.startsWith('https://') ? '; Secure' : '';
  const redirectUri = `${origin}/admin/callback`;
  // A sign-in in progress; `join` is the token hash of the invitation it was started for (AC1b.1).
  const pending = new Map<string, { verifier: string; expires: number; join?: string }>();
  let discovery: { authorization_endpoint: string; token_endpoint: string; at: number } | null = null;

  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_request, body, done) => {
    // A repeated field (the roles of an invitation) becomes a list.
    const out: Record<string, string | string[]> = {};
    for (const [k, v] of new URLSearchParams(body as string)) {
      const had = out[k];
      out[k] = had === undefined ? v : [had, v].flat();
    }
    done(null, out);
  });

  const discover = async () => {
    if (discovery && now() - discovery.at < 3_600_000) return discovery;
    const res = await fetchImpl(`${input.issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
    const meta = (await res.json()) as Record<string, unknown>;
    if (!res.ok || meta.issuer !== input.issuer || typeof meta.authorization_endpoint !== 'string' || typeof meta.token_endpoint !== 'string') {
      throw new Error('the identity service metadata does not match the issuer');
    }
    discovery = { authorization_endpoint: meta.authorization_endpoint, token_endpoint: meta.token_endpoint, at: now() };
    return discovery;
  };

  const html = (reply: FastifyReply, status: number, body: string) =>
    reply
      .code(status)
      .header('content-type', 'text/html; charset=utf-8')
      .header('content-security-policy', "default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'")
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'same-origin')
      .header('cache-control', 'no-store')
      .send(body);

  const sessionOf = async (request: FastifyRequest): Promise<{ idHash: string; session: AdminSession } | null> => {
    const id = cookie(request, ADMIN_SESSION_COOKIE);
    if (!id) return null;
    const idHash = sha256(id);
    const session = await input.store.session(idHash);
    return session ? { idHash, session } : null;
  };

  const UNCHECKED = 'The suite identity service did not answer, so your role could not be checked. Try again in a moment.';
  /** When each person was last read to administer an organization; only a yes is kept. */
  const standings = new Map<string, number>();
  const standingKey = (org: string, sub: string) => `${org}\n${sub}`;
  const administers = async (org: string, sub: string): Promise<boolean> => {
    const at = now();
    for (const [k, v] of standings) if (at - v >= STANDING_MS) standings.delete(k);
    const yes = await input.directory.administers(org, sub);
    if (yes) standings.set(standingKey(org, sub), at);
    else standings.delete(standingKey(org, sub));
    return yes;
  };
  /**
   * The session as it holds now: without `org` among the organizations it administers when the role was taken away after
   * the sign-in (a session only loses, it never gains). `fresh`: read now, for a change; a page takes a reading of the
   * last STANDING_MS. Null when Keycloak did not answer: then the 503 page is already sent.
   */
  const standing = async (request: FastifyRequest, reply: FastifyReply, session: AdminSession, org: string, fresh = false): Promise<AdminSession | null> => {
    if (!session.organizations.includes(org)) return session;
    const read = standings.get(standingKey(org, session.sub));
    if (!fresh && read !== undefined && now() - read < STANDING_MS) return session;
    try {
      if (await administers(org, session.sub)) return session;
    } catch (err) {
      request.log.warn({ err: (err as Error).message }, 'the admin role could not be checked');
      await html(reply, 503, refusal(UNCHECKED));
      return null;
    }
    return { ...session, organizations: session.organizations.filter((o) => o !== org) };
  };

  // --- sign-in ---

  const startSignIn = async (request: FastifyRequest, reply: FastifyReply, join?: string) => {
    let meta;
    try {
      meta = await discover();
    } catch (err) {
      request.log.warn({ err: (err as Error).message }, 'the suite identity service is not reachable');
      return html(reply, 502, refusal('The suite identity service is not reachable. Try again in a moment.'));
    }
    for (const [k, v] of pending) if (v.expires < now()) pending.delete(k);
    const state = random();
    const verifier = random();
    pending.set(state, { verifier, expires: now() + LOGIN_TTL_MS, ...(join ? { join } : {}) });
    const url = new URL(meta.authorization_endpoint);
    url.search = new URLSearchParams({
      client_id: input.clientId, response_type: 'code', scope: 'openid profile email organization:*', redirect_uri: redirectUri, state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    }).toString();
    reply.header('set-cookie', `${ADMIN_LOGIN_COOKIE}=${state}; Path=/admin/callback; Max-Age=${LOGIN_TTL_MS / 1000}; HttpOnly; SameSite=Lax${secure}`);
    return reply.redirect(url.toString());
  };

  app.get('/admin/login', async (request, reply) => startSignIn(request, reply));

  const isOpen = (i: Invitation) => !i.usedAt && !i.revokedAt && i.expiresAt.getTime() > now();
  const GONE = 'This invitation was already used, revoked or has expired. Ask the administrator for a new link.';
  /**
   * Why an invitation cannot be taken now, or null: it is over, or its author no longer administers the organization.
   * The suite owner's link for the first administrator (`org invite-admin`, step 7) has no such author to check.
   */
  const cannotJoin = async (request: FastifyRequest, invitation: Invitation | null): Promise<{ status: number; message: string } | null> => {
    if (!invitation || !isOpen(invitation)) return { status: 410, message: GONE };
    if (invitation.createdBySub === SUITE_OWNER.sub) return null;
    try {
      return (await input.directory.administers(invitation.organization, invitation.createdBySub)) ? null : { status: 410, message: GONE };
    } catch (err) {
      request.log.warn({ err: (err as Error).message }, 'the author of an invitation could not be checked');
      return { status: 503, message: 'The suite identity service did not answer. The invitation is still there: open the link again in a moment.' };
    }
  };

  // An invitation link (AC1b.1): the person signs in through the suite first; the callback lets them join.
  app.get('/admin/join/:token', async (request, reply) => {
    const { token } = request.params as { token: string };
    const invitation = TOKEN.test(token) ? await input.store.invitationByHash(sha256(token)) : null;
    if (!invitation) return html(reply, 404, refusal('No such invitation.'));
    const refused = await cannotJoin(request, invitation);
    if (refused) return html(reply, refused.status, refusal(refused.message));
    return startSignIn(request, reply, sha256(token));
  });

  app.get('/admin/callback', async (request, reply) => {
    const q = request.query as Record<string, unknown>;
    const state = typeof q.state === 'string' ? q.state : '';
    const code = typeof q.code === 'string' ? q.code : '';
    reply.header('set-cookie', `${ADMIN_LOGIN_COOKIE}=; Path=/admin/callback; Max-Age=0; HttpOnly; SameSite=Lax${secure}`);
    const entry = state ? pending.get(state) : undefined;
    if (state) pending.delete(state);
    const fromCookie = cookie(request, ADMIN_LOGIN_COOKIE);
    if (!entry || !fromCookie || !same(fromCookie, state) || entry.expires < now() || !code) {
      return html(reply, 400, refusal('The sign-in expired or did not start here. <a href="/admin/login">Sign in again</a>.', true));
    }
    let identity;
    try {
      const meta = await discover();
      const res = await fetchImpl(meta.token_endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: input.clientId, client_secret: input.clientSecret, code_verifier: entry.verifier }).toString(),
      });
      const tokens = (await res.json()) as { access_token?: unknown };
      if (!res.ok || typeof tokens.access_token !== 'string') throw new TokenError('the identity service did not accept the sign-in');
      identity = await input.verifier.verify(tokens.access_token);
    } catch (err) {
      request.log.warn({ err: (err as Error).message }, 'admin console sign-in failed');
      return html(reply, 502, refusal('The sign-in through the suite failed. <a href="/admin/login">Try again</a>.', true));
    }
    if (entry.join) {
      const invitation = await input.store.invitationByHash(entry.join);
      const refused = await cannotJoin(request, invitation);
      if (refused || !invitation) return html(reply, refused?.status ?? 410, refusal(refused?.message ?? GONE));
      if (identity.kind !== 'person') return html(reply, 403, refusal('An invitation is for a person, not an agent.'));
      if (!(await input.store.useInvitation(invitation.id, identity.sub, new Date(now())))) return html(reply, 410, refusal(GONE));
      const { person } = await input.directory.join(invitation.organization, identity.sub);
      // An application turned off since the invitation was made: its roles are left out (packages).
      const { on } = await onIn(invitation.organization);
      const granted = invitation.roles.filter((r) => !person.roles.includes(r) && !roleOfOffApp(r, on));
      for (const role of granted) await input.directory.grant(invitation.organization, person.id, role);
      await input.store.record({
        organization: invitation.organization, actorSub: identity.sub, actorName: identity.name, kind: 'invitation_accepted',
        subject: `${person.name}: ${invitation.roles.join(', ')}`,
      });
      return html(reply, 200, joinedPage(invitation.organization, granted));
    }
    // Only the organizations where this person is an admin of the console (roles per organization,
    // docs/plan-role-per-organizacja.md; while the suite moves over, a token without them falls back to the realm-wide role).
    const administered = identity.kind === 'person' ? identity.organizations.filter((o) => rolesIn(identity, o).includes('admin')) : [];
    if (identity.kind === 'person' && !identity.organizations.length) return html(reply, 403, refusal('Your suite account is in no organization.'));
    // Every person of an organization gets the suite's start page (decision 6); only a person is signed in here.
    const memberOf = identity.kind === 'person' ? identity.organizations.filter((o) => ORG.test(o)) : [];
    if (!memberOf.length) {
      return html(reply, 403, refusal('The admin console is for people with the admin role of DI Admin Console (di-admin:admin) in their organization.'));
    }
    const id = random();
    await input.store.saveSession(sha256(id), {
      sub: identity.sub, name: identity.name, organizations: administered.filter((o) => ORG.test(o)), memberOf, csrf: random(), expiresAt: new Date(now() + SESSION_TTL_MS),
    });
    reply.header('set-cookie', `${ADMIN_SESSION_COOKIE}=${id}; Path=/admin; Max-Age=${SESSION_TTL_MS / 1000}; HttpOnly; SameSite=Lax${secure}`);
    return reply.redirect('/admin');
  });

  // --- pages ---

  // The stylesheet (its name carries a hash of its content) and the fonts: public, cached for good.
  app.get('/admin/assets/:name', async (request, reply) => {
    const asset = CONSOLE_ASSETS.assets.get((request.params as { name: string }).name);
    if (!asset) return reply.code(404).header('content-type', 'text/plain; charset=utf-8').send('Not found');
    return reply
      .header('content-type', asset.type)
      .header('cache-control', 'public, max-age=31536000, immutable')
      .header('x-content-type-options', 'nosniff')
      .header('cross-origin-resource-policy', 'same-origin')
      .send(asset.body);
  });

  app.get('/admin', async (request, reply) => {
    const found = await sessionOf(request);
    if (!found) return reply.redirect('/admin/login');
    const home = memberOrgs(found.session)[0];
    return home ? reply.redirect(`/admin/o/${home}`) : html(reply, 403, refusal('Your suite account is in no organization.'));
  });

  /**
   * The suite's start page (docs/plan-admin-console-wyglad.md, decision 6) for every member of the organization: the
   * applications turned on there where the person holds a role (roles read from the directory, not from the session),
   * and the rest of them without access. Links only from APP_URL_…; it shows and changes nothing else.
   */
  app.get('/admin/o/:org', async (request, reply) => {
    const found = await sessionOf(request);
    if (!found) return reply.redirect('/admin/login');
    const org = (request.params as { org: string }).org;
    if (!memberOrgs(found.session).includes(org)) return html(reply, 404, refusal('No such organization.'));
    const session = await standing(request, reply, found.session, org);
    if (!session) return reply;
    const [people, { on }] = await Promise.all([input.directory.people(org), onIn(org)]);
    // Removed from the organization since the sign-in: it is not theirs any more.
    const me = people.find((p) => p.id === session.sub);
    if (!me) return html(reply, 404, refusal('No such organization.'));
    const roles = me.roles;
    const isAdmin = session.organizations.includes(org);
    const apps: HomeApp[] = input.applications.filter((a) => on.has(a.clientId)).map((a) => {
      const own = roles.filter((r) => r.startsWith(`${a.clientId}:`)).map((r) => r.slice(a.clientId.length + 1));
      const url = a.clientId === 'di-admin' ? (isAdmin ? `/admin/o/${org}/people` : null) : a.url;
      return { clientId: a.clientId, name: a.name, description: a.description, roles: own, url };
    });
    const connected = isAdmin ? await connectedFor(org) : undefined;
    // The administrator's first steps (step 5 of docs/plan-administrator-firmy.md), from the organization's state.
    const steps = isAdmin
      ? await Promise.all([input.directory.domains(org), input.directory.provider(org), input.store.modelConnection(org)]).then(([domains, provider, model]) => firstSteps({
        org, people, on, domains, provider: Boolean(provider), model: Boolean(model),
        slack: connected?.find((t) => t.id === 'slack')?.state ?? 'unknown',
      }))
      : [];
    return html(reply, 200, page({ session, org, section: 'home', apps: input.applications, connected }, homeBody(org, session.name, apps, steps)));
  });

  /**
   * What the organization has on (every application unless an admin turned it off, never one unavailable to it), the
   * products limited to those, and why each unavailable application is (`unavailableIn`).
   */
  const onIn = async (org: string) => {
    const all = [...new Set([...Object.keys(input.products), ...input.applications.map((a) => a.clientId)])];
    const unavailable = unavailableIn(org, input.applications, input.suiteOrganization, nameOf);
    const on = appsOn(all, await input.store.appsOff(org), unavailable.keys());
    return { on, unavailable, products: Object.fromEntries(Object.entries(input.products).filter(([client]) => on.has(client))) };
  };
  /** Why a role of an application cannot be given in the organization now: unavailable to it, or off there; else null. */
  const roleRefusal = (role: string, use: { on: Set<string>; unavailable: Map<string, string> }): string | null => {
    const client = role.split(':')[0] ?? '';
    if (use.unavailable.has(client)) return use.unavailable.get(client)!;
    return roleOfOffApp(role, use.on) ? `${nameOf(client)} is off in this organization: turn it on on the Applications page first.` : null;
  };
  /**
   * The sidebar's Connected section (step 4): the states of the last reading, kept SIDEBAR_STATES_MS per organization so
   * a page does not ask every application. A stale reading is shown at once and refreshed behind it; only the first
   * reading of an organization is waited for. A failing source leaves every state unknown.
   */
  const sidebarStates = new Map<string, { at: number; states: Record<string, ConnectionState>; refreshing?: Promise<void> }>();
  const readStates = async (org: string) => {
    const states = await (input.connectionStates ?? statesNotReported)(org).catch(() => ({}));
    sidebarStates.set(org, { at: now(), states });
    return states;
  };
  const connectedFor = async (org: string): Promise<ConnectedTool[]> => {
    const kept = sidebarStates.get(org);
    if (!kept) return connectedTools(input.connections, await readStates(org));
    if (now() - kept.at >= SIDEBAR_STATES_MS && !kept.refreshing) kept.refreshing = readStates(org).then(() => {});
    return connectedTools(input.connections, kept.states);
  };
  const nameOf = (clientId: string) => input.applications.find((a) => a.clientId === clientId)?.name ?? clientId;

  /** Where the person may open the start page: every organization they are a member of (and administer). */
  const memberOrgs = (session: AdminSession) => [...new Set([...(session.memberOf ?? []), ...session.organizations])];
  /** A console page of an organization this person is only a member of: the admin role is missing, not the organization. */
  const notAdmin = (reply: FastifyReply, session: AdminSession, org: string) =>
    memberOrgs(session).includes(org)
      ? html(reply, 403, refusal(`This page is for people with the admin role of DI Admin Console (di-admin:admin) in ${org}. <a href="/admin/o/${org}">Back to the start page</a>.`, true))
      : html(reply, 404, refusal('No such organization.'));

  /**
   * The Invitations page; the authors of open links are read, as a link works only while its author is an
   * admin. One that cannot be read is shown as open: taking the link checks it again.
   */
  const invitationsPage = async (session: AdminSession, org: string, created?: string) => {
    const invitations = await input.store.invitations(org);
    const authors = [...new Set(invitations.filter(isOpen).map((i) => i.createdBySub))];
    const still = await Promise.all(authors.map((sub) => sub === session.sub || sub === SUITE_OWNER.sub || input.directory.administers(org, sub).catch(() => true)));
    return invitationsBody(org, invitations, (await onIn(org)).products, session.csrf, new Date(now()), new Set(authors.filter((_, i) => !still[i])), created);
  };

  const pageFor = (section: 'people' | 'invitations' | 'sign-in' | 'agents' | 'apps' | 'connections' | 'operating-model' | 'channels' | 'model' | 'log') => async (request: FastifyRequest, reply: FastifyReply) => {
    const found = await sessionOf(request);
    if (!found) return reply.redirect('/admin/login');
    const org = (request.params as { org: string }).org;
    const session = await standing(request, reply, found.session, org);
    if (!session) return reply;
    if (!session.organizations.includes(org)) return notAdmin(reply, session, org);
    // The Connections page reads the states itself and leaves them for the sidebar.
    const states = section === 'connections' ? await readStates(org) : undefined;
    const ctx = { session, org, section, apps: input.applications, connected: states ? connectedTools(input.connections, states) : await connectedFor(org) };
    if (section === 'people') return html(reply, 200, page(ctx, peopleBody(org, await input.directory.people(org), (await onIn(org)).products, session.csrf)));
    if (section === 'invitations') {
      return html(reply, 200, page(ctx, await invitationsPage(session, org)));
    }
    if (section === 'sign-in') {
      const [provider, domains, pending] = await Promise.all([input.directory.provider(org), input.directory.domains(org), input.store.pendingDomains(org)]);
      return html(reply, 200, page(ctx, signInBody(org, provider, domains, session.csrf, `${input.issuer}/broker/org-${org}/endpoint`, pending)));
    }
    if (section === 'agents') {
      const [agents, matrix] = await Promise.all([input.directory.agents(org), input.store.agentPermissions(org)]);
      const names = agents.map((a) => a.clientId.replace(/^agent-/, '').replace(new RegExp(`-${org}$`), ''));
      return html(reply, 200, page(ctx, agentsBody(org, agents, session.csrf, permissionsSection(org, matrix, names, session.csrf))));
    }
    if (section === 'apps') {
      const [holders, { on, unavailable }] = await Promise.all([input.directory.roleHolders(org), onIn(org)]);
      return html(reply, 200, page(ctx, appsBody(org, input.applications, holders, { on, unavailable, csrf: session.csrf })));
    }
    if (section === 'connections') {
      // The page renders whatever the applications answer; a failing source only leaves every state unknown.
      return html(reply, 200, page(ctx, connectionsBody(org, input.connections, states ?? {}, now())));
    }
    if (section === 'operating-model') return html(reply, 200, page(ctx, operatingModelBody(org, await operatingModelView(session, org))));
    if (section === 'channels') {
      const result = slackResultOf((request.query as Record<string, unknown>).slack);
      return html(reply, 200, page(ctx, channelsBody(org, await channelsView(session, org), result)));
    }
    if (section === 'model') return html(reply, 200, page(ctx, modelBody(org, await modelView(session, org))));
    return html(reply, 200, page(ctx, logBody(await input.store.latest(org, 100))));
  };
  app.get('/admin/o/:org/people', pageFor('people'));
  app.get('/admin/o/:org/invitations', pageFor('invitations'));
  app.get('/admin/o/:org/sign-in', pageFor('sign-in'));
  app.get('/admin/o/:org/agents', pageFor('agents'));
  app.get('/admin/o/:org/apps', pageFor('apps'));
  app.get('/admin/o/:org/connections', pageFor('connections'));
  app.get('/admin/o/:org/operating-model', pageFor('operating-model'));
  app.get('/admin/o/:org/channels', pageFor('channels'));
  app.get('/admin/o/:org/model', pageFor('model'));
  app.get('/admin/o/:org/log', pageFor('log'));

  // --- operating model (AC3, docs/plan-admin-console-ac3.md) ---

  const DECISION_ADMIN = `${DECISION_APP}:admin`;
  /** Who may be chosen (DI Decision's editors and admins) and whether this person may change the model. */
  const decisionPeople = async (session: AdminSession, org: string) => {
    const people = await input.directory.people(org);
    const candidates = people
      .filter((p) => p.roles.includes(`${DECISION_APP}:editor`) || p.roles.includes(DECISION_ADMIN))
      .map((p) => ({ name: p.name, id: p.id }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { candidates, canEdit: Boolean(people.find((p) => p.id === session.sub)?.roles.includes(DECISION_ADMIN)) };
  };
  const operatingModelView = async (session: AdminSession, org: string): Promise<OperatingModelView> => {
    if (!input.operatingModel) return { kind: 'not_connected' };
    if (!(await onIn(org)).on.has(DECISION_APP)) return { kind: 'off' };
    const [answer, who] = await Promise.all([input.operatingModel.read(org), decisionPeople(session, org)]);
    if ('state' in answer) return { kind: 'state', state: answer.state, ...who, csrf: session.csrf };
    return { kind: 'unavailable', reason: 'unavailable' in answer ? answer.unavailable : `DI Decision answered ${answer.refused}` };
  };

  /**
   * Every change of the model: the console's checks, DI Decision connected and on, the author an admin of DI Decision
   * here (read from the directory at each change, never from the session), the model read fresh and the form's `base`
   * still its `updated_at`; then the whole new model goes to pdi with that base.
   */
  const modelChange = async (
    request: FastifyRequest,
    reply: FastifyReply,
    org: string,
    build: (state: ModelState, candidates: ModelPerson[]) => { model: Model; what: string } | { status: number; message: string },
  ) => {
    const session = await change(request, reply, org);
    if (!session) return reply;
    if (!input.operatingModel) return html(reply, 404, refusal('DI Decision is not connected to the console.'));
    if (!(await onIn(org)).on.has(DECISION_APP)) return html(reply, 409, refusal('DI Decision is off in this organization.'));
    const { candidates, canEdit } = await decisionPeople(session, org);
    if (!canEdit) return html(reply, 403, refusal(`Only a person with the admin role of DI Decision (${DECISION_ADMIN}) in ${org} changes the operating model.`));
    const read = await input.operatingModel.read(org);
    if (!('state' in read)) return html(reply, 502, refusal(`The operating model could not be read: ${'unavailable' in read ? read.unavailable : `DI Decision answered ${read.refused}`}.`));
    if (!read.state.editable) return html(reply, 409, refusal(`The operating model cannot be changed here: ${read.state.reason ?? 'DI Decision does not allow it'}.`));
    const base = read.state.model?.updated_at ?? null;
    if (String((request.body as Record<string, unknown>).base ?? '') !== (base ?? '')) return html(reply, 409, refusal(CHANGED_MEANWHILE));
    const built = build(read.state, candidates);
    if ('status' in built) return html(reply, built.status, refusal(built.message));
    const { updated_at: _seen, ...model } = built.model;
    const problems = modelProblems(model);
    if (problems.length) return html(reply, 422, refusal(`The model would not be valid: ${problems.join('; ')}.`));
    const answer = await input.operatingModel.write(org, { model: model as Model, base, by: { name: session.name, id: session.sub }, what: built.what });
    if ('state' in answer) {
      await record(session, org, 'operating_model_changed', built.what);
      return back(reply, org, 'operating-model');
    }
    if ('unavailable' in answer) return html(reply, 502, refusal(`DI Decision did not take the change: ${answer.unavailable}.`));
    if (answer.refused === 409) return html(reply, 409, refusal(CHANGED_MEANWHILE));
    if (answer.refused === 422) return html(reply, 422, refusal(`DI Decision refused the model: ${answer.problems.join('; ') || 'it is not valid'}.`));
    if (answer.refused === 403) return html(reply, 409, refusal('DI Decision does not let the console change its operating model now.'));
    return html(reply, 502, refusal(`DI Decision did not take the change (HTTP ${answer.refused}).`));
  };

  /** A rule from the form; a person only from the candidates or the one the rule already names. */
  const ruleFrom = (body: Record<string, unknown>, isType: boolean, current: Rule | undefined, candidates: ModelPerson[]): Rule | string => {
    const field = (k: string) => String(body[k] ?? '').trim();
    const person = (id: string) => candidates.find((c) => c.id === id) ?? [current?.decider, current?.deputy].find((p) => p?.id === id) ?? null;
    const rule: Rule = {};
    const decider = field('decider');
    if (decider) {
      const p = person(decider);
      if (!p) return 'Choose a decider with a role of DI Decision.';
      rule.decider = { name: p.name, id: p.id };
    } else if (!isType) return 'Choose the decider.';
    const deputy = field('deputy');
    if (deputy === 'none') {
      if (isType) rule.deputy = null;
    } else if (deputy) {
      const p = person(deputy);
      if (!p) return 'Choose a deputy with a role of DI Decision.';
      rule.deputy = { name: p.name, id: p.id };
    }
    const protectedField = field('deputy_protected');
    if (protectedField === 'yes' || protectedField === 'no') rule.deputy_protected = protectedField === 'yes';
    else if (protectedField) return 'Deputy at protected types: yes, no or empty.';
    const owner = field('service_owner');
    if (owner === 'inform' || owner === 'may') rule.service_owner = owner;
    else if (owner) return 'Service owner: only informed or may approve.';
    const days = field('business_days');
    if (days) {
      if (!/^\d{1,2}$/.test(days) || Number(days) < 1 || Number(days) > 20) return 'The deadline is 1 to 20 business days.';
      rule.business_days = Number(days);
    }
    return rule;
  };

  app.post('/admin/o/:org/operating-model/rule', async (request, reply) => {
    const { org } = request.params as { org: string };
    const body = (request.body ?? {}) as Record<string, unknown>;
    return modelChange(request, reply, org, (state, candidates) => {
      const type = String(body.type ?? '').trim();
      const model = state.model;
      if (!type) {
        const rule = ruleFrom(body, false, model ?? undefined, candidates);
        if (typeof rule === 'string') return { status: 400, message: rule };
        const after = String(body.deputy_after_deadline ?? '');
        if (!['', 'yes', 'no'].includes(after)) return { status: 400, message: 'Deputy after the deadline: yes, no or empty.' };
        const next: Model = { ...(rule as Model), ...(after ? { deputy_after_deadline: after === 'yes' } : {}), ...(model?.types ? { types: model.types } : {}) };
        return { model: next, what: model ? 'default rule changed' : 'operating model created' };
      }
      if (!model) return { status: 409, message: 'Create the default rule first.' };
      if (type.length > 80 || !TYPE_NAME.test(type)) return { status: 400, message: 'A decision type is lower-case words joined by dots, e.g. gate.b3.' };
      const had = model.types?.[type];
      if (!had && Object.keys(model.types ?? {}).length >= 100) return { status: 409, message: 'At most 100 types have a rule of their own.' };
      const rule = ruleFrom(body, true, had, candidates);
      if (typeof rule === 'string') return { status: 400, message: rule };
      return { model: { ...model, types: { ...model.types, [type]: rule } }, what: `rule ${type} ${had ? 'changed' : 'added'}` };
    });
  });

  app.post('/admin/o/:org/operating-model/remove', async (request, reply) => {
    const { org } = request.params as { org: string };
    const type = String(((request.body ?? {}) as Record<string, unknown>).type ?? '');
    return modelChange(request, reply, org, (state) => {
      if (!state.model?.types || !Object.hasOwn(state.model.types, type)) return { status: 404, message: 'No rule for that type.' };
      const { [type]: _gone, ...types } = state.model.types;
      return { model: { ...state.model, types }, what: `rule ${type} removed` };
    });
  });

  // --- channels (AC4, docs/plan-admin-console-ac4.md) ---

  const CHANNELS_ADMIN = `${CHANNELS_APP}:admin`;
  /** Who may be the fallback approver (DI Decision's editors and admins) and whether this person may change the rules. */
  const channelsPeople = async (session: AdminSession, org: string) => {
    const people = await input.directory.people(org);
    const candidates = people
      .filter((p) => p.roles.includes(`${DECISION_APP}:editor`) || p.roles.includes(DECISION_ADMIN))
      .map((p) => ({ name: p.name, id: p.id }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return { candidates, canEdit: Boolean(people.find((p) => p.id === session.sub)?.roles.includes(CHANNELS_ADMIN)) };
  };
  const channelsView = async (session: AdminSession, org: string): Promise<ChannelsView> => {
    if (!input.channelsSettings) return { kind: 'not_connected' };
    if (!(await onIn(org)).on.has(CHANNELS_APP)) return { kind: 'off' };
    const [answer, who] = await Promise.all([input.channelsSettings.read(org), channelsPeople(session, org)]);
    if ('state' in answer) return { kind: 'state', state: answer.state, ...who, csrf: session.csrf, timeZones: timeZones() };
    if ('unavailable' in answer && answer.unavailable === NOT_SERVED) return { kind: 'not_served', canEdit: who.canEdit, csrf: session.csrf };
    return { kind: 'unavailable', reason: 'unavailable' in answer ? answer.unavailable : `DI Channels answered ${answer.refused}` };
  };

  /** The rules from the form, for the fields the environment does not set; a person only from the candidates or the current one. */
  const channelsFrom = (body: Record<string, unknown>, current: ChannelsSettings, managed: ChannelsField[], candidates: ModelPerson[]): Omit<ChannelsSettings, 'updated_at'> | string => {
    const field = (k: string) => String(body[k] ?? '').trim();
    const out: Omit<ChannelsSettings, 'updated_at'> = {};
    if (!managed.includes('quiet_hours') && (field('quiet_from') || field('quiet_until') || field('time_zone'))) {
      const [from, until] = [field('quiet_from'), field('quiet_until')];
      if (!/^\d{1,2}$/.test(from) || !/^\d{1,2}$/.test(until) || Number(from) > 23 || Number(until) > 23) return 'Quiet hours start and end at a full hour, 0 to 23.';
      const zone = field('time_zone');
      if (!validTimeZone(zone)) return 'Choose a time zone such as Europe/Warsaw.';
      out.quiet_hours = { from: Number(from), until: Number(until), weekends: field('weekends') === 'yes', time_zone: zone };
    }
    if (!managed.includes('approver')) {
      const id = field('approver');
      if (id === 'none' || id === '') out.approver = null;
      else {
        const p = candidates.find((c) => c.id === id) ?? (current.approver?.id === id ? current.approver : null);
        if (!p) return 'Choose an approver with a role of DI Decision.';
        out.approver = { name: p.name, id: p.id };
      }
    }
    if (!managed.includes('watch')) {
      const ids = [...new Set(field('watch').split(/[\s,;]+/).filter(Boolean))];
      if (!ids.every((c) => CHANNEL.test(c))) return 'Channel ids look like C0123ABCD (public channels only).';
      if (ids.length > 20) return 'At most 20 watched channels.';
      out.watch = ids;
    }
    out.suggestions = { problems: field('suggest_problems') === 'yes', decisions: field('suggest_decisions') === 'yes' };
    return out;
  };

  // Connecting and disconnecting the organization's Slack workspace (step 4 of dbqm45/di-channels
  // docs/plan-wielodostepnosc.md, contract 0.43.0): DI Channels keeps the token; the console only asks.
  /** Why this person may not connect or disconnect Slack in this organization, or null. */
  const slackRefusal = async (session: AdminSession, org: string): Promise<{ status: number; message: string } | null> => {
    if (!input.channelsSettings) return { status: 404, message: 'DI Channels is not connected to the console.' };
    if (!(await onIn(org)).on.has(CHANNELS_APP)) return { status: 409, message: 'DI Channels is off in this organization.' };
    if (!(await channelsPeople(session, org)).canEdit) return { status: 403, message: `Only a person with the admin role of DI Channels (${CHANNELS_ADMIN}) in ${org} connects or disconnects Slack.` };
    return null;
  };
  const withReason = (text: string, reason: string) => (reason ? `${text}: ${reason}.` : `${text}.`);

  app.post('/admin/o/:org/channels/slack/connect', async (request, reply) => {
    const { org } = request.params as { org: string };
    const session = await change(request, reply, org);
    if (!session) return reply;
    const refused = await slackRefusal(session, org);
    if (refused) return html(reply, refused.status, refusal(refused.message));
    const answer = await input.channelsSettings!.connectSlack(org, { name: session.name, id: session.sub });
    if ('ok' in answer) {
      await record(session, org, 'channels_slack_connect_started', 'Slack install started');
      return html(reply, 200, page({ session, org, section: 'channels', apps: input.applications }, slackHandoffBody(org, answer.ok.install_url, answer.ok.expires_at)));
    }
    if ('unavailable' in answer) return html(reply, 502, refusal(`DI Channels did not give an install address: ${answer.unavailable}.`));
    if (answer.refused === 409) return html(reply, 409, refusal(withReason('DI Channels cannot connect Slack from the console yet', answer.reason)));
    if (answer.refused === 404) return html(reply, 409, refusal('This DI Channels does not offer connecting Slack from the console (it needs version 0.1.20 or later).'));
    return html(reply, 502, refusal(withReason(`DI Channels did not give an install address (HTTP ${answer.refused})`, answer.reason)));
  });

  app.post('/admin/o/:org/channels/slack/disconnect', async (request, reply) => {
    const { org } = request.params as { org: string };
    const session = await change(request, reply, org);
    if (!session) return reply;
    const refused = await slackRefusal(session, org);
    if (refused) return html(reply, refused.status, refusal(refused.message));
    const answer = await input.channelsSettings!.disconnectSlack(org);
    if ('ok' in answer) {
      await record(session, org, 'channels_slack_disconnected', 'Slack workspace disconnected');
      return back(reply, org, 'channels');
    }
    if ('unavailable' in answer) return html(reply, 502, refusal(`DI Channels did not disconnect Slack: ${answer.unavailable}.`));
    if (answer.refused === 409) return html(reply, 409, refusal(withReason('DI Channels keeps this workspace', answer.reason)));
    if (answer.refused === 404) return html(reply, 404, refusal(withReason('No Slack workspace is connected from the console', answer.reason)));
    return html(reply, 502, refusal(withReason(`DI Channels did not disconnect Slack (HTTP ${answer.refused})`, answer.reason)));
  });

  const LABELS: Record<ChannelsField, string> = { quiet_hours: 'quiet hours', approver: 'approver', watch: 'watched channels', suggestions: 'suggestions' };

  app.post('/admin/o/:org/channels/settings', async (request, reply) => {
    const { org } = request.params as { org: string };
    const session = await change(request, reply, org);
    if (!session) return reply;
    if (!input.channelsSettings) return html(reply, 404, refusal('DI Channels is not connected to the console.'));
    if (!(await onIn(org)).on.has(CHANNELS_APP)) return html(reply, 409, refusal('DI Channels is off in this organization.'));
    const { candidates, canEdit } = await channelsPeople(session, org);
    if (!canEdit) return html(reply, 403, refusal(`Only a person with the admin role of DI Channels (${CHANNELS_ADMIN}) in ${org} changes the channel settings.`));
    const read = await input.channelsSettings.read(org);
    if (!('state' in read)) return html(reply, 502, refusal(`The settings could not be read: ${'unavailable' in read ? read.unavailable : `DI Channels answered ${read.refused}`}.`));
    if (!read.state.editable) return html(reply, 409, refusal(`The settings cannot be changed here: ${read.state.reason ?? 'DI Channels does not allow it'}.`));
    const base = read.state.settings.updated_at ?? null;
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (String(body.base ?? '') !== (base ?? '')) return html(reply, 409, refusal(CHANNELS_CHANGED_MEANWHILE));
    const settings = channelsFrom(body, read.state.settings, read.state.managed, candidates);
    if (typeof settings === 'string') return html(reply, 400, refusal(settings));
    const changed = (Object.keys(settings) as ChannelsField[]).filter((f) => JSON.stringify(settings[f]) !== JSON.stringify(read.state.settings[f]));
    if (!changed.length) return back(reply, org, 'channels');
    const what = `${changed.map((f) => LABELS[f]).join(', ')} changed`;
    const answer = await input.channelsSettings.write(org, { settings, base, by: { name: session.name, id: session.sub }, what });
    if ('state' in answer) {
      await record(session, org, 'channels_settings_changed', what);
      return back(reply, org, 'channels');
    }
    if ('unavailable' in answer) return html(reply, 502, refusal(`DI Channels did not take the change: ${answer.unavailable}.`));
    if (answer.refused === 409) return html(reply, 409, refusal(CHANNELS_CHANGED_MEANWHILE));
    if (answer.refused === 422) return html(reply, 422, refusal(`DI Channels refused the settings: ${answer.problems.join('; ') || 'they are not valid'}.`));
    if (answer.refused === 403) return html(reply, 409, refusal('DI Channels does not let the console change these settings now.'));
    return html(reply, 502, refusal(`DI Channels did not take the change (HTTP ${answer.refused}).`));
  });

  // --- AI model (AN14 step 2, decision DS5, contract 0.40.0) ---
  // The organization's own gateway or provider API: the admin gives the address and how the applications authenticate;
  // an application lists the models (the protocol comes from that answer) and checks a chosen one. DI Identity keeps the
  // connection and never a key (DS2), and never sends a request to the gateway itself.

  const modelApps = input.modelApps ?? [];
  const modelView = async (session: AdminSession, org: string): Promise<ModelView> => {
    const connection = await input.store.modelConnection(org);
    // Each application's own state, asked at once; one that does not answer only shows so.
    const statuses = await Promise.all(modelApps.map(async (a) => ({ app: a.app, answer: await a.status(org) })));
    return {
      connection,
      apps: statuses.map(({ app, answer }) => ('value' in answer ? { app, status: answer.value } : { app, unavailable: answer.unavailable })),
      csrf: session.csrf,
      allowLocal: Boolean(input.allowLocalProviders),
      ...(input.suiteOrganization && org !== input.suiteOrganization ? { keysFor: input.suiteOrganization } : {}),
    };
  };
  const person = (session: AdminSession) => ({ name: session.name.slice(0, 120) || session.sub, id: session.sub });
  /** The connection read fresh, only when the form's `base` is still its `updated_at`. */
  const modelBase = async (request: FastifyRequest, reply: FastifyReply, org: string): Promise<ModelConnection | null> => {
    const connection = await input.store.modelConnection(org);
    if (!connection) {
      await html(reply, 404, refusal('This organization has no AI model connection. Open the page again.'));
      return null;
    }
    if (String((request.body as Record<string, unknown>).base ?? '') !== connection.updated_at) {
      await html(reply, 409, refusal(MODEL_CHANGED_MEANWHILE));
      return null;
    }
    return connection;
  };
  /** A new `updated_at`: now, and later than the one it replaces (two changes within a second stay apart). */
  const nextStamp = (previous: string | null) => {
    const at = stamp(now());
    return previous && at <= previous ? stamp(Date.parse(previous) + 1000) : at;
  };
  const saveModel = async (reply: FastifyReply, session: AdminSession, connection: ModelConnection, base: string | null, kind: string, what: string) => {
    const problems = connectionProblems(connection);
    if (problems.length) return html(reply, 422, refusal(`The connection would not be valid: ${problems.join('; ')}.`));
    if (!(await input.store.saveModelConnection(connection, base))) return html(reply, 409, refusal(MODEL_CHANGED_MEANWHILE));
    await record(session, connection.organization, kind, what);
    return back(reply, connection.organization, 'model');
  };
  /** The first application that answers for real; one without a key for the gateway lets the next one try. */
  const askApps = async <T extends Listing | Check>(ask: (a: ModelAppClient) => Promise<{ value: T } | { unavailable: string }>) => {
    const notes: string[] = [];
    let last: T | null = null;
    for (const a of modelApps) {
      const answer = await ask(a);
      if (!('value' in answer)) {
        notes.push(`${a.app}: ${answer.unavailable}`);
        continue;
      }
      last = { ...answer.value, via: a.app };
      if (answer.value.reason !== 'no_key') return { value: last, notes };
      notes.push(`${a.app}: ${REASON_TEXT.no_key}`);
    }
    return { value: last, notes };
  };
  const NO_APP = 'No application of the suite is connected to this page yet: an application answers here once APP_URL_<CLIENT_ID> and MODEL_SECRET_<CLIENT_ID> are set for it (DI Definition first).';

  app.post('/admin/o/:org/model/address', async (request, reply) => {
    const { org } = request.params as { org: string };
    const session = await change(request, reply, org);
    if (!session) return reply;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const checked = checkBaseUrl(String(body.base_url ?? ''), Boolean(input.allowLocalProviders));
    if ('problem' in checked) return html(reply, 400, refusal(checked.problem));
    const auth = String(body.auth ?? '') as Auth;
    if (!AUTHS.includes(auth)) return html(reply, 400, refusal('Choose how the applications authenticate at the gateway.'));
    const current = await input.store.modelConnection(org);
    const base = current?.updated_at ?? null;
    if (String(body.base ?? '') !== (base ?? '')) return html(reply, 409, refusal(MODEL_CHANGED_MEANWHILE));
    if (current && current.base_url === checked.url && current.auth === auth) return back(reply, org, 'model');
    // Another gateway: what was read and chosen there no longer says anything; the same gateway keeps it.
    const same = current?.base_url === checked.url;
    const next: ModelConnection = {
      organization: org, base_url: checked.url, auth,
      protocol: same ? current.protocol : null,
      default_model: same ? current.default_model : null,
      fast_model: same ? current.fast_model : null,
      ...(same && current.listing ? { listing: current.listing } : {}),
      ...(same && current.checks ? { checks: current.checks } : {}),
      updated_at: nextStamp(base), updated_by: person(session),
    };
    const what = current ? `${same ? 'authentication' : 'address'} changed: ${checked.url}, ${auth}` : `connected: ${checked.url}, ${auth}`;
    return saveModel(reply, session, next, base, 'model_connection_changed', what);
  });

  app.post('/admin/o/:org/model/list', async (request, reply) => {
    const { org } = request.params as { org: string };
    const session = await change(request, reply, org);
    if (!session) return reply;
    const connection = await modelBase(request, reply, org);
    if (!connection) return reply;
    if (!modelApps.length) return html(reply, 409, refusal(NO_APP));
    const { value, notes } = await askApps((a) => a.list(org));
    if (!value) return html(reply, 502, refusal(`No application could read the model list: ${notes.join('; ')}.`));
    await input.store.setModelListing(org, value);
    await record(session, org, 'model_listed', value.outcome === 'listed' ? `${value.models.length} models, ${value.protocol}, via ${value.via}` : `failed (${value.reason}), via ${value.via}`);
    return back(reply, org, 'model');
  });

  app.post('/admin/o/:org/model/models', async (request, reply) => {
    const { org } = request.params as { org: string };
    const session = await change(request, reply, org);
    if (!session) return reply;
    const connection = await modelBase(request, reply, org);
    if (!connection) return reply;
    const listing = connection.listing;
    if (listing?.outcome !== 'listed') return html(reply, 409, refusal('Read the model list first: the models are chosen from it.'));
    const body = (request.body ?? {}) as Record<string, unknown>;
    const chosen = String(body.default_model ?? '');
    const fast = String(body.fast_model ?? '');
    if (!isModel(chosen) || !listing.models.includes(chosen)) return html(reply, 400, refusal('Choose the default model from the list.'));
    if (fast && (!isModel(fast) || !listing.models.includes(fast))) return html(reply, 400, refusal('Choose the fast model from the list, or none.'));
    if (fast === chosen) return html(reply, 400, refusal('The fast model is another model than the default one; leave it empty to use the default for everything.'));
    const next: ModelConnection = { ...connection, protocol: listing.protocol, default_model: chosen, fast_model: fast || null, updated_at: nextStamp(connection.updated_at), updated_by: person(session) };
    if (next.default_model === connection.default_model && next.fast_model === connection.fast_model && next.protocol === connection.protocol) return back(reply, org, 'model');
    return saveModel(reply, session, next, connection.updated_at, 'model_models_chosen', `default ${chosen}${fast ? `, fast ${fast}` : ', no fast model'}`);
  });

  app.post('/admin/o/:org/model/check', async (request, reply) => {
    const { org } = request.params as { org: string };
    const session = await change(request, reply, org);
    if (!session) return reply;
    const connection = await modelBase(request, reply, org);
    if (!connection) return reply;
    const which = String((request.body as Record<string, unknown>).which ?? '');
    const model = which === 'default' ? connection.default_model : which === 'fast' ? connection.fast_model : null;
    if (!model) return html(reply, 400, refusal('Choose the model first.'));
    if (!modelApps.length) return html(reply, 409, refusal(NO_APP));
    const by = person(session);
    const { value, notes } = await askApps((a) => a.check(org, { model, by }));
    if (!value) return html(reply, 502, refusal(`No application could check the model: ${notes.join('; ')}.`));
    if (value.model !== model) return html(reply, 502, refusal(`${value.via} answered for another model.`));
    await input.store.setModelCheck(org, { ...value, by });
    await record(session, org, 'model_checked', `${which} ${model}: ${value.outcome}${value.reason ? ` (${value.reason})` : ''}, via ${value.via}`);
    return back(reply, org, 'model');
  });

  app.post('/admin/o/:org/model/remove', async (request, reply) => {
    const { org } = request.params as { org: string };
    const session = await change(request, reply, org);
    if (!session) return reply;
    const connection = await modelBase(request, reply, org);
    if (!connection) return reply;
    if (!(await input.store.removeModelConnection(org))) return html(reply, 409, refusal(MODEL_CHANGED_MEANWHILE));
    await record(session, org, 'model_connection_removed', connection.base_url);
    return back(reply, org, 'model');
  });

  // --- changes ---

  /** The checks every change passes: a session, this origin, the session's form token and (when given) the organization. */
  const change = async (request: FastifyRequest, reply: FastifyReply, org?: string): Promise<AdminSession | null> => {
    const found = await sessionOf(request);
    if (!found) {
      await reply.redirect('/admin/login', 303);
      return null;
    }
    const from = request.headers.origin ?? request.headers.referer ?? '';
    if (!from || new URL(from, 'http://invalid').origin !== origin) {
      await html(reply, 403, refusal('This change did not come from the admin console.'));
      return null;
    }
    const csrf = String((request.body as Record<string, unknown> | undefined)?.csrf ?? '');
    if (!same(csrf, found.session.csrf)) {
      await html(reply, 403, refusal('The form expired. Open the page again.'));
      return null;
    }
    if (org === undefined) return found.session;
    if (!found.session.organizations.includes(org)) {
      await html(reply, 404, refusal('No such organization.'));
      return null;
    }
    const session = await standing(request, reply, found.session, org, true);
    if (session && !session.organizations.includes(org)) {
      await notAdmin(reply, session, org);
      return null;
    }
    return session;
  };

  const record = (session: AdminSession, org: string, kind: string, subject: string) =>
    input.store.record({ organization: org, actorSub: session.sub, actorName: session.name, kind, subject });

  const label = (p: Person) => (p.email ? `${p.name} <${p.email}>` : p.name);
  const back = (reply: FastifyReply, org: string, section: string) => reply.redirect(`/admin/o/${org}/${section}`, 303);
  const productRole = (role: string) => {
    const [client, name] = role.split(':');
    return Boolean(client && name && input.products[client]?.includes(name));
  };

  app.post('/admin/logout', async (request, reply) => {
    const session = await change(request, reply);
    if (!session) return reply;
    const found = await sessionOf(request);
    if (found) await input.store.endSession(found.idHash);
    reply.header('set-cookie', `${ADMIN_SESSION_COOKIE}=; Path=/admin; Max-Age=0; HttpOnly; SameSite=Lax${secure}`);
    return reply.redirect('/admin/login', 303);
  });

  app.post('/admin/o/:org/people/add', async (request, reply) => {
    const { org } = request.params as { org: string };
    const session = await change(request, reply, org);
    if (!session) return reply;
    const email = String((request.body as Record<string, unknown>).email ?? '').trim().toLowerCase();
    if (!EMAIL.test(email)) return html(reply, 400, refusal('Give the e-mail address the person signs in with.'));
    try {
      const added = await input.directory.add(org, email);
      await record(session, org, 'person_added', label(added));
    } catch (err) {
      if (!(err instanceof DirectoryError)) throw err;
      return html(reply, 409, refusal(`${NOT_ADDABLE} <a href="/admin/o/${org}/invitations">Make an invitation link</a> and send it to them: they join when they take it.`, true));
    }
    return back(reply, org, 'people');
  });

  /** A person of this organization, or a 404 page (another organization's person is not there). */
  const personIn = async (reply: FastifyReply, org: string, id: string): Promise<{ person: Person; people: Person[] } | null> => {
    const people = ID.test(id) ? await input.directory.people(org) : [];
    const person = people.find((p) => p.id === id);
    if (!person) {
      await html(reply, 404, refusal('No such person in this organization.'));
      return null;
    }
    return { person, people };
  };
  const lastAdmin = (people: Person[], id: string) => {
    // Only the organization's own admins (roles per organization, step 6): a realm-wide grant gives nothing here.
    const admins = people.filter((p) => p.roles.includes(ADMIN_ROLE));
    return admins.length === 1 && admins[0]!.id === id;
  };

  app.post('/admin/o/:org/people/:id/remove', async (request, reply) => {
    const { org, id } = request.params as { org: string; id: string };
    const session = await change(request, reply, org);
    if (!session) return reply;
    const found = await personIn(reply, org, id);
    if (!found) return reply;
    if (lastAdmin(found.people, id)) return html(reply, 409, refusal('The organization would be left without its last administrator.'));
    await input.directory.remove(org, id);
    standings.delete(standingKey(org, id));
    await record(session, org, 'person_removed', label(found.person));
    return back(reply, org, 'people');
  });

  for (const action of ['grant', 'revoke'] as const) {
    app.post(`/admin/o/:org/people/:id/${action}`, async (request, reply) => {
      const { org, id } = request.params as { org: string; id: string };
      const session = await change(request, reply, org);
      if (!session) return reply;
      const role = String((request.body as Record<string, unknown>).role ?? '');
      if (!productRole(role)) return html(reply, 400, refusal('No such product role.'));
      const found = await personIn(reply, org, id);
      if (!found) return reply;
      const refused = action === 'grant' ? roleRefusal(role, await onIn(org)) : null;
      if (refused) return html(reply, 409, refusal(refused));
      if (action === 'revoke' && role === ADMIN_ROLE && lastAdmin(found.people, id)) {
        return html(reply, 409, refusal('The organization would be left without its last administrator.'));
      }
      await (action === 'grant' ? input.directory.grant(org, id, role) : input.directory.revoke(org, id, role));
      if (role === ADMIN_ROLE) standings.delete(standingKey(org, id));
      await record(session, org, action === 'grant' ? 'role_granted' : 'role_revoked', `${found.person.name}: ${role}`);
      return back(reply, org, 'people');
    });
  }

  app.post('/admin/o/:org/invitations', async (request, reply) => {
    const { org } = request.params as { org: string };
    const session = await change(request, reply, org);
    if (!session) return reply;
    const given = (request.body as Record<string, unknown>).role;
    const roles = [...new Set([given ?? []].flat().map(String))].sort();
    if (!roles.length || !roles.every(productRole)) return html(reply, 400, refusal('Choose at least one product role.'));
    const use = await onIn(org);
    const refused = roles.map((r) => roleRefusal(r, use)).find(Boolean);
    if (refused) return html(reply, 409, refusal(refused));
    const token = random();
    await input.store.createInvitation(sha256(token), {
      id: randomUUID(), organization: org, roles, createdBySub: session.sub, createdByName: session.name, expiresAt: new Date(now() + INVITATION_TTL_MS),
    });
    await record(session, org, 'invitation_created', roles.join(', '));
    const ctx = { session, org, section: 'invitations' as const };
    return html(reply, 200, page(ctx, await invitationsPage(session, org, `${origin}/admin/join/${token}`)));
  });

  app.post('/admin/o/:org/invitations/:id/revoke', async (request, reply) => {
    const { org, id } = request.params as { org: string; id: string };
    const session = await change(request, reply, org);
    if (!session) return reply;
    if (!UUID.test(id) || !(await input.store.revokeInvitation(org, id, new Date(now())))) return html(reply, 404, refusal('No open invitation like that in this organization.'));
    await record(session, org, 'invitation_revoked', id);
    return back(reply, org, 'invitations');
  });

  // Packages (docs/plan-admin-console-packages.md): an application turned on or off in the organization, within the
  // dependencies of REQUIREMENTS. Turning off needs no holder of its roles left in the organization.
  for (const action of ['turn-on', 'turn-off'] as const) {
    app.post(`/admin/o/:org/apps/:clientId/${action}`, async (request, reply) => {
      const { org, clientId } = request.params as { org: string; clientId: string };
      const session = await change(request, reply, org);
      if (!session) return reply;
      const appRoles = Object.hasOwn(input.products, clientId) ? input.products[clientId]! : input.applications.find((a) => a.clientId === clientId)?.roles;
      if (!appRoles) return html(reply, 404, refusal('No such application.'));
      const { on, unavailable } = await onIn(org);
      if (action === 'turn-on') {
        if (on.has(clientId)) return back(reply, org, 'apps');
        const why = unavailable.get(clientId) ?? cannotTurnOn(clientId, on, nameOf);
        if (why) return html(reply, 409, refusal(why));
        await input.store.setAppOff(org, clientId, false, session.sub);
        await record(session, org, 'app_turned_on', nameOf(clientId));
        return back(reply, org, 'apps');
      }
      if (!on.has(clientId)) return back(reply, org, 'apps');
      const holders = await input.directory.roleHolders(org);
      const roles = appRoles.map((r) => holders.roles[`${clientId}:${r}`] ?? { people: [], agents: [] });
      const count = { people: new Set(roles.flatMap((h) => h.people)).size, agents: new Set(roles.flatMap((h) => h.agents)).size };
      const why = cannotTurnOff(clientId, on, count, nameOf);
      if (why) return html(reply, 409, refusal(why));
      await input.store.setAppOff(org, clientId, true, session.sub);
      await record(session, org, 'app_turned_off', nameOf(clientId));
      return back(reply, org, 'apps');
    });
  }

  app.post('/admin/o/:org/sign-in', async (request, reply) => {
    const { org } = request.params as { org: string };
    const session = await change(request, reply, org);
    if (!session) return reply;
    const body = request.body as Record<string, unknown>;
    const text = (k: string, max: number) => String(body[k] ?? '').trim().slice(0, max);
    if (body.kind === 'saml') {
      let metadataUrl;
      try {
        metadataUrl = checkMetadataUrl(text('metadataUrl', 1000), input.allowLocalProviders ?? false);
      } catch (err) {
        return html(reply, 400, refusal((err as Error).message));
      }
      const domain = text('domain', 253);
      try {
        await input.directory.setSamlProvider(org, { metadataUrl, domain });
      } catch (err) {
        if (!(err instanceof DirectoryError)) throw err;
        return html(reply, 409, refusal(err.message));
      }
      await record(session, org, 'provider_set', `SAML ${metadataUrl} (${domain})`);
      return back(reply, org, 'sign-in');
    }
    let issuer;
    try {
      issuer = checkIssuer(text('issuer', 500), input.allowLocalProviders ?? false);
    } catch (err) {
      return html(reply, 400, refusal((err as Error).message));
    }
    const clientId = text('clientId', 200);
    const clientSecret = String(body.clientSecret ?? '');
    const domain = text('domain', 253);
    if (!/^[\x21-\x7e]{1,200}$/.test(clientId)) return html(reply, 400, refusal('Give the client id from your provider.'));
    if (clientSecret.length > 1000) return html(reply, 400, refusal('The client secret is too long.'));
    try {
      await input.directory.setProvider(org, { issuer, clientId, domain, ...(clientSecret ? { clientSecret } : {}) });
    } catch (err) {
      if (!(err instanceof DirectoryError)) throw err;
      return html(reply, 409, refusal(err.message));
    }
    await record(session, org, 'provider_set', `${issuer} (${domain})`);
    return back(reply, org, 'sign-in');
  });

  // The organization's domains (step 6 of docs/plan-administrator-firmy.md, D4): added here, confirmed by a TXT record
  // in DNS, only then in Keycloak. A refusal never says which organization has a domain.
  const resolveTxt = input.resolveTxt ?? systemTxtResolver();
  const domainIn = (request: FastifyRequest) => normalDomain(String((request.body as Record<string, unknown> | undefined)?.domain ?? '').slice(0, 300));

  app.post('/admin/o/:org/sign-in/domains', async (request, reply) => {
    const { org } = request.params as { org: string };
    const session = await change(request, reply, org);
    if (!session) return reply;
    const domain = domainIn(request);
    if (!domain) return html(reply, 400, refusal('Give a domain name, such as example.com.'));
    if ((await input.directory.domains(org)).includes(domain)) return back(reply, org, 'sign-in');
    const pending = await input.store.pendingDomains(org);
    if (!pending.some((d) => d.domain === domain)) {
      if (pending.length >= PENDING_MAX) return html(reply, 409, refusal(`At most ${PENDING_MAX} domains can wait for their DNS record: remove one first.`));
      if (await input.directory.domainTaken(org, domain)) return html(reply, 409, refusal(DOMAIN_TAKEN));
      await input.store.addPendingDomain({ organization: org, domain, token: random(), createdBySub: session.sub, createdByName: session.name });
      await record(session, org, 'domain_requested', domain);
    }
    return back(reply, org, 'sign-in');
  });

  app.post('/admin/o/:org/sign-in/domains/check', async (request, reply) => {
    const { org } = request.params as { org: string };
    const session = await change(request, reply, org);
    if (!session) return reply;
    const domain = domainIn(request);
    const waiting = domain ? (await input.store.pendingDomains(org)).find((d) => d.domain === domain) : undefined;
    if (!domain || !waiting) return html(reply, 404, refusal('No domain like that waits for its DNS record in this organization.'));
    let records;
    try {
      records = await lookupTxt(resolveTxt, TXT_NAME(domain));
    } catch (err) {
      request.log.warn({ err: (err as Error).message }, 'TXT lookup for a domain failed');
      return html(reply, 503, refusal('DNS did not answer. Try Check again in a moment.'));
    }
    if (!txtMatches(records, waiting.token)) {
      return html(reply, 409, refusal(`The console did not find the record at ${TXT_NAME(domain)} yet. A new DNS record can take a while to show: try Check again later.`));
    }
    try {
      await input.directory.addDomain(org, domain);
    } catch (err) {
      if (!(err instanceof DirectoryError)) throw err;
      return html(reply, 409, refusal(err.message));
    }
    await input.store.removePendingDomain(org, domain);
    await record(session, org, 'domain_confirmed', domain);
    return back(reply, org, 'sign-in');
  });

  /** Why the domain cannot be removed, or null; `kind` says where it is. */
  const domainToRemove = async (org: string, domain: string | null): Promise<{ kind: 'pending' | 'confirmed' } | { status: number; message: string }> => {
    if (domain && (await input.store.pendingDomains(org)).some((d) => d.domain === domain)) return { kind: 'pending' };
    if (!domain || !(await input.directory.domains(org)).includes(domain)) return { status: 404, message: 'No domain like that in this organization.' };
    if ((await input.directory.provider(org))?.domain === domain) {
      return { status: 409, message: `The sign-in of ${org} uses it: remove that sign-in, or save it with another domain, first.` };
    }
    return { kind: 'confirmed' };
  };

  app.post('/admin/o/:org/sign-in/domains/remove', async (request, reply) => {
    const { org } = request.params as { org: string };
    const session = await change(request, reply, org);
    if (!session) return reply;
    const domain = domainIn(request);
    const found = await domainToRemove(org, domain);
    if ('status' in found) return html(reply, found.status, refusal(found.message));
    if (found.kind === 'pending') await input.store.removePendingDomain(org, domain!);
    else await input.directory.removeDomain(org, domain!);
    await record(session, org, 'domain_removed', domain!);
    return back(reply, org, 'sign-in');
  });

  app.post('/admin/o/:org/sign-in/remove', async (request, reply) => {
    const { org } = request.params as { org: string };
    const session = await change(request, reply, org);
    if (!session) return reply;
    if (!(await input.directory.removeProvider(org))) return html(reply, 404, refusal('This organization has no sign-in of its own.'));
    await record(session, org, 'provider_removed', `org-${org}`);
    return back(reply, org, 'sign-in');
  });

  app.post('/admin/o/:org/agents/disable-all', async (request, reply) => {
    const { org } = request.params as { org: string };
    const session = await change(request, reply, org);
    if (!session) return reply;
    const on = (await input.directory.agents(org)).filter((a) => a.enabled);
    for (const a of on) await input.directory.setAgent(a.clientId, false);
    await record(session, org, 'agents_all_disabled', on.map((a) => a.clientId).join(', ') || 'none was on');
    return back(reply, org, 'agents');
  });

  for (const action of ['disable', 'enable'] as const) {
    app.post(`/admin/o/:org/agents/:clientId/${action}`, async (request, reply) => {
      const { org, clientId } = request.params as { org: string; clientId: string };
      const session = await change(request, reply, org);
      if (!session) return reply;
      const agents = AGENT.test(clientId) ? await input.directory.agents(org) : [];
      if (!agents.some((a) => a.clientId === clientId)) return html(reply, 404, refusal('No such agent in this organization.'));
      await input.directory.setAgent(clientId, action === 'enable');
      await record(session, org, action === 'enable' ? 'agent_enabled' : 'agent_disabled', clientId);
      return back(reply, org, 'agents');
    });
  }

  // AN16 step 2 (contract 0.45.0): the agent permissions matrix, saved whole from one form; a person with the admin role
  // of the organization only (an agent never reaches the console, DI4). Every save names the execute cells in the log.
  app.post('/admin/o/:org/agents/permissions', async (request, reply) => {
    const { org } = request.params as { org: string };
    const session = await change(request, reply, org);
    if (!session) return reply;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const current = await input.store.agentPermissions(org);
    const base = current?.updated_at ?? null;
    if (String(body.base ?? '') !== (base ?? '')) return html(reply, 409, refusal(PERMISSIONS_CHANGED_MEANWHILE));
    const read = rowsFromForm(body, columnsOf(current), current?.agents ?? []);
    if ('problem' in read) return html(reply, 400, refusal(read.problem));
    const next: AgentPermissions = { contract_version: CONTRACT_VERSION, organization: org, updated_at: nextStamp(base), updated_by: person(session), agents: read.rows };
    const problems = permissionsProblems(next);
    if (problems.length) return html(reply, 422, refusal(`The matrix would not be valid: ${problems.join('; ')}.`));
    if (current && JSON.stringify(current.agents) === JSON.stringify(next.agents)) return back(reply, org, 'agents#permissions');
    if (!(await input.store.saveAgentPermissions(next, base))) return html(reply, 409, refusal(PERMISSIONS_CHANGED_MEANWHILE));
    const grants = executeGrants(next);
    await record(session, org, 'agent_permissions_changed', `${current ? 'changed' : 'created'}: ${next.agents.length} row(s); execute: ${grants.join(', ') || 'none'}`);
    return back(reply, org, 'agents#permissions');
  });

  app.post('/admin/o/:org/agents/permissions/remove', async (request, reply) => {
    const { org } = request.params as { org: string };
    const session = await change(request, reply, org);
    if (!session) return reply;
    const current = await input.store.agentPermissions(org);
    if (!current) return html(reply, 404, refusal('This organization has no agent permissions matrix.'));
    if (String((request.body as Record<string, unknown>).base ?? '') !== current.updated_at) return html(reply, 409, refusal(PERMISSIONS_CHANGED_MEANWHILE));
    if (!(await input.store.removeAgentPermissions(org, current.updated_at))) return html(reply, 409, refusal(PERMISSIONS_CHANGED_MEANWHILE));
    await record(session, org, 'agent_permissions_removed', `${current.agents.length} row(s)`);
    return back(reply, org, 'agents');
  });

  // --- destructive actions asked first (docs/plan-admin-console-wyglad.md, step 2) ---
  // A GET of the address a destructive form posts to shows what goes and what follows, with the same form behind a red
  // button. It changes nothing; the POST keeps every check of its own and still works without this page.

  type Section = 'people' | 'invitations' | 'sign-in' | 'agents' | 'operating-model' | 'model' | 'channels';
  const confirmFor = (section: Section, build: (org: string, session: AdminSession, request: FastifyRequest) => Promise<Confirmation | { status: number; message: string }>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const found = await sessionOf(request);
      if (!found) return reply.redirect('/admin/login');
      const org = (request.params as { org: string }).org;
      const session = await standing(request, reply, found.session, org);
      if (!session) return reply;
      if (!session.organizations.includes(org)) return notAdmin(reply, session, org);
      const built = await build(org, session, request);
      if ('status' in built) return html(reply, built.status, refusal(built.message));
      return html(reply, 200, page({ session, org, section, apps: input.applications }, confirmBody(built, session.csrf)));
    };
  const peopleOf = async (org: string, id: string) => {
    const people = ID.test(id) ? await input.directory.people(org) : [];
    return { people, person: people.find((p) => p.id === id) };
  };
  const NO_PERSON = { status: 404, message: 'No such person in this organization.' };
  const LAST_ADMIN = { status: 409, message: 'The organization would be left without its last administrator.' };

  app.get('/admin/o/:org/channels/slack/disconnect', confirmFor('channels', async (org, session) => {
    const refused = await slackRefusal(session, org);
    if (refused) return refused;
    const read = await input.channelsSettings!.read(org);
    if (!('state' in read) || read.state.slack.source !== 'console') return { status: 404, message: 'No Slack workspace is connected from the console in this organization.' };
    const team = read.state.slack.team ? ` (${read.state.slack.team})` : '';
    return {
      question: `Disconnect Slack${team} from ${org}?`,
      effects: [
        `DI Channels stops answering in this workspace and stops sending ${org}'s notifications there.`,
        'DI Channels asks Slack to revoke the app\'s token. The app stays listed in the workspace until someone removes it there.',
        'The notification rules stay in DI Channels and apply again after connecting.',
      ],
      action: `/admin/o/${org}/channels/slack/disconnect`, button: 'Disconnect Slack', cancel: `/admin/o/${org}/channels`,
    };
  }));

  app.get('/admin/o/:org/people/:id/remove', confirmFor('people', async (org, _session, request) => {
    const { id } = request.params as { id: string };
    const { people, person } = await peopleOf(org, id);
    if (!person) return NO_PERSON;
    if (lastAdmin(people, id)) return LAST_ADMIN;
    return {
      question: `Remove ${person.name} from ${org}?`,
      effects: [
        person.roles.length ? `${person.name} loses every role in ${org}: ${person.roles.join(', ')}.` : `${person.name} holds no role in ${org}.`,
        'The applications see it at their next sign-in; their suite account stays, and they can be added again.',
      ],
      action: `/admin/o/${org}/people/${id}/remove`, button: `Remove from ${org}`, cancel: `/admin/o/${org}/people`,
    };
  }));

  app.get('/admin/o/:org/people/:id/revoke', confirmFor('people', async (org, _session, request) => {
    const { id } = request.params as { id: string };
    const role = String((request.query as Record<string, unknown>).role ?? '');
    if (!productRole(role)) return { status: 400, message: 'No such product role.' };
    const { people, person } = await peopleOf(org, id);
    if (!person) return NO_PERSON;
    if (!person.roles.includes(role)) return { status: 404, message: `${person.name} does not hold ${role} in ${org}.` };
    if (role === ADMIN_ROLE && lastAdmin(people, id)) return LAST_ADMIN;
    return {
      question: `Take ${role} away from ${person.name}?`,
      effects: [`${nameOf(role.split(':')[0]!)} no longer gives ${person.name} the ${role.split(':')[1]} role in ${org} from their next sign-in.`],
      action: `/admin/o/${org}/people/${id}/revoke`, fields: { role }, button: 'Take the role away', cancel: `/admin/o/${org}/people`,
    };
  }));

  app.get('/admin/o/:org/invitations/:id/revoke', confirmFor('invitations', async (org, _session, request) => {
    const { id } = request.params as { id: string };
    const invitation = UUID.test(id) ? (await input.store.invitations(org)).find((i) => i.id === id) : undefined;
    if (!invitation || invitation.usedAt || invitation.revokedAt || invitation.expiresAt.getTime() <= now()) {
      return { status: 404, message: 'No open invitation like that in this organization.' };
    }
    return {
      question: 'Revoke this invitation?',
      effects: [`It was for ${invitation.roles.join(', ')}, created by ${invitation.createdByName}.`, 'The link stops working at once; nobody has joined with it yet.'],
      action: `/admin/o/${org}/invitations/${id}/revoke`, button: 'Revoke the invitation', cancel: `/admin/o/${org}/invitations`,
    };
  }));

  app.get('/admin/o/:org/sign-in/remove', confirmFor('sign-in', async (org) => {
    const provider = await input.directory.provider(org);
    if (!provider) return { status: 404, message: 'This organization has no sign-in of its own.' };
    return {
      question: `Remove the sign-in of ${org}?`,
      effects: [
        `People with an address at ${provider.domain} can no longer sign in through ${provider.kind === 'saml' ? 'SAML' : 'OpenID Connect'} at ${provider.issuer}.`,
        'They stay in the organization with their roles, and sign in again once another sign-in is set.',
      ],
      action: `/admin/o/${org}/sign-in/remove`, button: 'Remove the sign-in', cancel: `/admin/o/${org}/sign-in`,
    };
  }));

  app.get('/admin/o/:org/sign-in/domains/remove', confirmFor('sign-in', async (org, _session, request) => {
    const domain = normalDomain(String((request.query as Record<string, unknown>).domain ?? '').slice(0, 300));
    const found = await domainToRemove(org, domain);
    if ('status' in found) return found;
    return {
      question: `Remove ${domain} from ${org}?`,
      effects: found.kind === 'pending'
        ? ['It stops waiting for its DNS record; the record can go from your DNS.']
        : [`People with an address at ${domain} no longer belong to ${org} by their address. Those already in it stay.`],
      action: `/admin/o/${org}/sign-in/domains/remove`, fields: { domain: domain! }, button: 'Remove the domain', cancel: `/admin/o/${org}/sign-in`,
    };
  }));

  app.get('/admin/o/:org/agents/disable-all', confirmFor('agents', async (org) => {
    const on = (await input.directory.agents(org)).filter((a) => a.enabled);
    return {
      question: `Turn off every agent of ${org}?`,
      effects: [
        on.length ? `${on.length === 1 ? '1 agent is' : `${on.length} agents are`} on now: ${on.map((a) => a.clientId).join(', ')}.` : 'No agent is on now.',
        'New tokens stop at once; issued ones expire within minutes. Each agent can be turned on again on its own.',
      ],
      action: `/admin/o/${org}/agents/disable-all`, button: 'Turn off every agent', cancel: `/admin/o/${org}/agents`,
    };
  }));

  app.get('/admin/o/:org/agents/permissions/remove', confirmFor('agents', async (org) => {
    const matrix = await input.store.agentPermissions(org);
    if (!matrix) return { status: 404, message: 'This organization has no agent permissions matrix.' };
    return {
      question: `Remove the agent permissions matrix of ${org}?`,
      effects: [
        `Its ${matrix.agents.length === 1 ? 'row goes' : `${matrix.agents.length} rows go`}; the agent factory keeps its last copy until its next tf update, then works as before.`,
        'Agents then follow only each repository\'s own policy, as before the matrix.',
      ],
      action: `/admin/o/${org}/agents/permissions/remove`, fields: { base: matrix.updated_at },
      button: 'Remove the matrix', cancel: `/admin/o/${org}/agents`,
    };
  }));

  app.get('/admin/o/:org/operating-model/remove', confirmFor('operating-model', async (org, session, request) => {
    const type = String((request.query as Record<string, unknown>).type ?? '');
    const view = await operatingModelView(session, org);
    if (view.kind !== 'state') return { status: 409, message: 'The operating model cannot be read now.' };
    if (!view.canEdit) return { status: 403, message: `Only a person with the admin role of DI Decision (${DECISION_ADMIN}) in ${org} changes the operating model.` };
    const model = view.state.model;
    if (!model?.types || !Object.hasOwn(model.types, type)) return { status: 404, message: 'No rule for that type.' };
    return {
      question: `Remove the rule for ${type}?`,
      effects: ['Decisions of this type follow the default rule again.', 'DI Decision notes the change with your name.'],
      action: `/admin/o/${org}/operating-model/remove`, fields: { type, base: model.updated_at ?? '' },
      button: 'Remove the rule', cancel: `/admin/o/${org}/operating-model`,
    };
  }));

  app.get('/admin/o/:org/model/remove', confirmFor('model', async (org) => {
    const connection = await input.store.modelConnection(org);
    if (!connection) return { status: 404, message: 'This organization has no AI model connection.' };
    return {
      question: `Remove the AI model connection of ${org}?`,
      effects: [
        `The applications stop using ${connection.base_url}${connection.default_model ? ` and ${connection.default_model}` : ''} at their next reading (within minutes).`,
        'Each application then takes its own environment variables again, or turns its AI off without them.',
      ],
      action: `/admin/o/${org}/model/remove`, fields: { base: connection.updated_at },
      button: 'Remove the connection', cancel: `/admin/o/${org}/model`,
    };
  }));
}
