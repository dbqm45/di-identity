import { readFileSync } from 'node:fs';
import { buildApp } from './app.ts';
import { createVerifier, discoveryJwks } from './auth/oidc.ts';
import { loadConfig } from './config.ts';
import { createPool } from './db/pool.ts';
import { runMigrations } from './db/migrate.ts';
import { loadVocabulary } from './events/envelope.ts';
import { postgresEventStore } from './events/store.ts';
import { keycloakServiceAdmin } from './keycloak/admin.ts';
import { lookupByEmail, lookupBySub } from './keycloak/people.ts';
import { peopleRoutes } from './people-api.ts';
import { applicationsRoutes, keycloakMemberRoles } from './applications-api.ts';
import { adminRoutes } from './admin/routes.ts';
import { safeBaseUrl, suiteApplications } from './admin/apps.ts';
import { suiteConnections } from './admin/connections.ts';
import { applicationConnectionStates, reportingApps } from './admin/connection-states.ts';
import { operatingModelClient, operatingModelLink } from './admin/operating-model.ts';
import { channelsSettingsClient, channelsSettingsLink } from './admin/channels-settings.ts';
import { keycloakDirectory } from './admin/directory.ts';
import { discoverIssuer, fetchSamlMetadata } from './admin/discovery.ts';
import { postgresAdminStore } from './admin/store.ts';
import { modelAppClient, modelAppLinks } from './admin/model-connection.ts';
import { modelConnectionRoutes } from './model-connection-api.ts';
import { agentPermissionsRoutes } from './agent-permissions-api.ts';
import { loadSuite } from './keycloak/configure.ts';
import { suiteOrganizationOf } from './admin/packages.ts';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const config = loadConfig(process.env, version);
// The only organization the applications marked `singleOrganization` in suite.json serve (step 4 of
// docs/plan-administrator-firmy.md); unset = every organization may use every application.
const suiteOrganization = suiteOrganizationOf(process.env);
const pool = createPool(config);
await runMigrations(pool);

const verifier = createVerifier({
  issuer: config.oidcIssuer,
  audience: config.oidcAudience,
  authorizedParties: config.oidcAuthorizedParties,
  serviceClients: config.oidcServiceClients,
  fetchJwks: discoveryJwks(config.oidcIssuer),
});
const app = buildApp({
  version,
  verifier,
  eventsSecret: config.eventsSecret,
  vocabulary: loadVocabulary(),
  events: postgresEventStore(pool),
  checkDatabase: async () => {
    await pool.query('SELECT 1');
  },
  logger: true,
});

// An organization's model connection for the suite's applications (AN14 step 2, contract 0.40.0): read from this
// service's database, with a service token holding model-connection-reader.
modelConnectionRoutes(app, { verifier, read: (() => {
  const store = postgresAdminStore(pool);
  return (organization: string) => store.modelConnection(organization);
})() });

// An organization's agent permissions matrix (AN16 step 2, contract 0.45.0), for its people and agents and for suite
// applications with agent-permissions-reader. A person's token from `tf login` (client di-agent-factory-cli) is accepted
// here, and only here: its audience includes this service for this route (keycloak/suite.json `extraAudiences`).
agentPermissionsRoutes(app, {
  verifier: createVerifier({
    issuer: config.oidcIssuer,
    audience: config.oidcAudience,
    authorizedParties: [...config.oidcAuthorizedParties, 'di-agent-factory-cli'],
    serviceClients: config.oidcServiceClients,
    fetchJwks: discoveryJwks(config.oidcIssuer),
  }),
  read: (() => {
    const store = postgresAdminStore(pool);
    return (organization: string) => store.agentPermissions(organization);
  })(),
});

// The people lookup for other suite applications (DI Channels), with the di-identity service account. Off until its
// secret is set: KEYCLOAK_URL (internal) and DI_IDENTITY_CLIENT_SECRET (client di-identity in the suite realm), or
// SUITE_CLIENT_SECRET_DI_IDENTITY as `npm run identity -- secrets --env-file .env` writes it.
const keycloakUrl = process.env.KEYCLOAK_URL?.trim();
const clientSecret = process.env.DI_IDENTITY_CLIENT_SECRET?.trim() || process.env.SUITE_CLIENT_SECRET_DI_IDENTITY?.trim();
if (keycloakUrl && clientSecret) {
  const admin = keycloakServiceAdmin({ url: keycloakUrl, realm: 'suite', clientId: config.oidcAudience, clientSecret });
  // E-mails only for applications that may know them (DI3): the clients with `email: true` in keycloak/suite.json.
  const emailClients = loadSuite().clients.filter((c) => c.email).map((c) => c.clientId);
  peopleRoutes(app, {
    verifier,
    lookup: (email) => lookupByEmail(admin, 'suite', email),
    lookupSub: (sub) => lookupBySub(admin, 'suite', sub),
    emailClients,
  });
  // The suite's applications for a person (contract 0.38.0): other applications draw their app switcher from it, with a
  // service token holding applications-reader. The console's tile links to its start page only when the console is on.
  const suite = loadSuite();
  const products = Object.fromEntries(suite.clients.filter((c) => c.clientId !== 'di-identity').map((c) => [c.clientId, c.roles]));
  const consoleOn = Boolean(process.env.ADMIN_CLIENT_SECRET?.trim() || process.env.SUITE_CLIENT_SECRET_DI_ADMIN?.trim());
  const consoleBase = safeBaseUrl(process.env.ADMIN_PUBLIC_URL);
  applicationsRoutes(app, {
    verifier,
    applications: suiteApplications(suite, process.env, config.oidcAudience),
    consoleUrl: consoleOn && consoleBase ? `${consoleBase}/admin` : null,
    memberRoles: keycloakMemberRoles(admin, suite.realm, products),
    appsOff: (() => {
      const store = postgresAdminStore(pool);
      return (organization: string) => store.appsOff(organization);
    })(),
    ...(suiteOrganization ? { suiteOrganization } : {}),
  });
} else {
  app.log.warn('people lookup is off: set KEYCLOAK_URL and DI_IDENTITY_CLIENT_SECRET (or run: npm run identity -- secrets --env-file .env)');
}

// The admin console, stage AC1 (docs/plan-admin-console.md): sign-in with the di-admin client, changes with the
// di-identity service account. Off until both secrets are set (`npm run identity -- secrets --env-file .env` writes them)
// and the realm has the redirect address REDIRECT_DI_ADMIN=<ADMIN_PUBLIC_URL>/* (configure).
const adminSecret = process.env.ADMIN_CLIENT_SECRET?.trim() || process.env.SUITE_CLIENT_SECRET_DI_ADMIN?.trim();
if (keycloakUrl && clientSecret && adminSecret) {
  const suite = loadSuite();
  const products = Object.fromEntries(suite.clients.filter((c) => c.clientId !== 'di-identity').map((c) => [c.clientId, c.roles]));
  const service = keycloakServiceAdmin({ url: keycloakUrl, realm: suite.realm, clientId: config.oidcAudience, clientSecret });
  const publicUrl = process.env.ADMIN_PUBLIC_URL?.trim() || `http://127.0.0.1:${config.port}`;
  // A console on localhost is local mode: an organization's own provider may be a local Keycloak realm over http.
  const allowLocalProviders = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(publicUrl).hostname);
  // Connections step 1b: the state each application reports, asked only of the applications with APP_URL_<CLIENT_ID>
  // and CONNECTIONS_SECRET_<CLIENT_ID> (the same value as the application's own secret for the console).
  const connections = suiteConnections(process.env);
  const reporting = reportingApps(connections, process.env);
  for (const problem of reporting.skipped) app.log.warn(`connections state: ${problem}; that application is not asked`);
  // AC3: DI Decision's operating model through pdi, only with APP_URL_DI_DECISION and OPERATING_MODEL_SECRET_DI_DECISION.
  const modelLink = operatingModelLink(process.env);
  if (modelLink && 'skipped' in modelLink) app.log.warn(`operating model: ${modelLink.skipped}; the page says DI Decision is not connected`);
  // AC4: DI Channels' notification rules, only with APP_URL_DI_CHANNELS and CHANNELS_ADMIN_SECRET_DI_CHANNELS.
  const channelsLink = channelsSettingsLink(process.env);
  if (channelsLink && 'skipped' in channelsLink) app.log.warn(`channels settings: ${channelsLink.skipped}; the page says DI Channels is not connected`);
  // AN14 step 2: the applications the AI model page asks to list and check, only those with APP_URL_<CLIENT_ID> and
  // MODEL_SECRET_<CLIENT_ID> (the same value as the application's own secret for the console's model requests).
  const model = modelAppLinks(process.env, suite.clients.map((c) => c.clientId).filter((c) => !['di-identity', 'di-admin'].includes(c)));
  for (const problem of model.skipped) app.log.warn(`AI model: ${problem}; that application is not asked`);
  adminRoutes(app, {
    issuer: config.oidcIssuer,
    clientId: 'di-admin',
    clientSecret: adminSecret,
    publicUrl,
    verifier: createVerifier({ issuer: config.oidcIssuer, audience: 'di-admin', fetchJwks: discoveryJwks(config.oidcIssuer) }),
    store: postgresAdminStore(pool),
    directory: keycloakDirectory(
      service,
      suite.realm,
      products,
      (issuer) => discoverIssuer(issuer, { allowLocal: allowLocalProviders }),
      (url) => fetchSamlMetadata(url, { allowLocal: allowLocalProviders }),
    ),
    products,
    // The Applications page (AC2 step 1): links to each application's settings only from APP_URL_<CLIENT_ID>.
    applications: suiteApplications(suite, process.env, config.oidcAudience),
    // The Connections page (step 1): a static catalogue; "Manage in …" links also only from APP_URL_<CLIENT_ID>.
    connections,
    connectionStates: applicationConnectionStates({ tools: connections, apps: reporting.apps, log: (msg, fields) => app.log.warn(fields, msg) }),
    ...(modelLink && 'base' in modelLink ? { operatingModel: operatingModelClient(modelLink) } : {}),
    ...(channelsLink && 'base' in channelsLink ? { channelsSettings: channelsSettingsClient(channelsLink) } : {}),
    allowLocalProviders,
    modelApps: model.links.map((link) => modelAppClient(link)),
    ...(suiteOrganization ? { suiteOrganization } : {}),
  });
  app.log.info(`admin console: ${publicUrl}/admin`);
} else {
  app.log.warn('admin console is off: set KEYCLOAK_URL, the di-identity secret and ADMIN_CLIENT_SECRET (or SUITE_CLIENT_SECRET_DI_ADMIN)');
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void app.close().then(() => pool.end());
  });
}

await app.listen({ port: config.port, host: config.host });
