import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildApp } from '../src/app.ts';
import { suiteApplications } from '../src/admin/apps.ts';
import { applicationsFor, applicationsRoutes, keycloakMemberRoles } from '../src/applications-api.ts';
import { createVerifier } from '../src/auth/oidc.ts';
import { loadVocabulary } from '../src/events/envelope.ts';
import { memoryEventStore } from '../src/events/store.ts';
import { AdminError, type Admin } from '../src/keycloak/admin.ts';
import { loadSuite } from '../src/keycloak/configure.ts';
import { AUDIENCE, ISSUER, JWKS, SECRET, agentToken, serviceToken, token } from './helpers.ts';

// The suite's applications for one person (contract 0.38.0, contract/applications.schema.json): other applications
// draw their app switcher from it (decision W5 of dbqm45/pdi docs/plan-redesign-suity.md).

const OLA = '4d3c2b1a-0f9e-4d8c-8b7a-6f5e4d3c2b1a';
const ENV = {
  APP_URL_DI_RELEASE: 'https://release.example.com',
  APP_URL_DI_DECISION: 'https://pdi.example.com',
  PAGE_URL_DI_DECISION: 'https://decide.example.com/',
  APP_URL_DI_DEFINITION: 'https://definition.example.com',
  APP_URL_DI_CHANNELS: 'https://channels.example.com',
  APP_URL_SPRINTDECK: 'javascript:alert(1)',
};
const APPLICATIONS = suiteApplications(loadSuite(), ENV);
const CONSOLE_URL = 'https://identity.example.com/admin';

const setup = (over: { roles?: Record<string, string[]>; off?: string[]; consoleUrl?: string | null; applications?: typeof APPLICATIONS; suiteOrganization?: string } = {}) => {
  const verifier = createVerifier({ issuer: ISSUER, audience: AUDIENCE, serviceClients: ['di-decision', 'di-channels'], fetchJwks: async () => JWKS });
  const app = buildApp({ version: 't', verifier, eventsSecret: SECRET, vocabulary: loadVocabulary(), events: memoryEventStore(), checkDatabase: async () => {} });
  const asked: string[] = [];
  const roles = over.roles ?? { [`acme/${OLA}`]: ['di-decision:editor', 'di-release:viewer'] };
  applicationsRoutes(app, {
    verifier,
    applications: over.applications ?? APPLICATIONS,
    ...(over.suiteOrganization ? { suiteOrganization: over.suiteOrganization } : {}),
    consoleUrl: over.consoleUrl === undefined ? CONSOLE_URL : over.consoleUrl,
    memberRoles: async (organization, sub) => {
      asked.push(`${organization}/${sub}`);
      return roles[`${organization}/${sub}`] ?? null;
    },
    appsOff: async () => over.off ?? [],
    now: () => new Date('2026-12-11T10:00:00.123Z'),
  });
  return { app, asked };
};

const reader = (client = 'di-decision') => serviceToken(client, { resource_access: { [AUDIENCE]: { roles: ['applications-reader'] } } });
const ask = (app: ReturnType<typeof setup>['app'], query: string, auth: string | null = reader()) =>
  app.inject({ url: `/api/suite/applications?${query}`, headers: auth ? { authorization: `Bearer ${auth}` } : {} });

/** The answer against the pinned contract schema: exactly its fields, its patterns, its required keys. */
const schemaProblems = (answer: Record<string, unknown>): string[] => {
  const schema = JSON.parse(readFileSync('contract/applications.schema.json', 'utf8'));
  const item = schema.$defs.application;
  const out: string[] = [];
  if (Object.keys(answer).sort().join() !== Object.keys(schema.properties).sort().join()) out.push('top-level fields');
  if (!new RegExp(schema.properties.organization.pattern).test(String(answer.organization))) out.push('organization');
  if (!new RegExp(schema.properties.generated_at.pattern).test(String(answer.generated_at))) out.push('generated_at');
  const list = answer.applications as Record<string, unknown>[];
  if (list.length > schema.properties.applications.maxItems) out.push('too many');
  for (const a of list) {
    if (Object.keys(a).sort().join() !== [...item.required].sort().join()) out.push(`${a.app}: fields`);
    if (!new RegExp(item.properties.app.pattern).test(String(a.app))) out.push(`${a.app}: app`);
    if (typeof a.name !== 'string' || !a.name || a.name.length > item.properties.name.maxLength) out.push(`${a.app}: name`);
    if (a.url !== null && !new RegExp(item.properties.url.pattern).test(String(a.url))) out.push(`${a.app}: url`);
    if (typeof a.access !== 'boolean') out.push(`${a.app}: access`);
  }
  return out;
};

test('GET /api/suite/applications: the console first, then what the organization has on, with addresses from configuration', async () => {
  const { app, asked } = setup();
  const res = await ask(app, `organization=acme&sub=${OLA}`);
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.deepEqual(schemaProblems(body), []);
  assert.equal(body.organization, 'acme');
  assert.equal(body.generated_at, '2026-12-11T10:00:00Z');
  const byApp = Object.fromEntries(body.applications.map((a: { app: string }) => [a.app, a]));
  assert.deepEqual(body.applications[0], { app: 'di-admin', name: 'Admin Console', url: CONSOLE_URL, access: true });
  assert.deepEqual(byApp['di-decision'], { app: 'di-decision', name: 'DI Decision', url: 'https://decide.example.com/', access: true });
  assert.deepEqual(byApp['di-release'], { app: 'di-release', name: 'DI Release', url: 'https://release.example.com/', access: true });
  assert.deepEqual(byApp['di-definition'], { app: 'di-definition', name: 'DI Definition', url: 'https://definition.example.com/', access: false });
  assert.deepEqual(byApp['di-channels'], { app: 'di-channels', name: 'DI Channels', url: null, access: false }, 'DI Channels lives in Slack');
  assert.equal(byApp.sprintdeck.url, null, 'an address that is not https is never a link');
  assert.equal(byApp['di-identity'], undefined, 'the identity service itself is not an application of the switcher');
  assert.equal(new Set(body.applications.map((a: { app: string }) => a.app)).size, body.applications.length, 'each app once');
  assert.deepEqual(asked, [`acme/${OLA}`]);
  assert.doesNotMatch(res.body, /@|editor|viewer/, 'no e-mail and no role names');
  assert.doesNotMatch(res.body, /pdi\.example\.com/, 'DI Decision\'s receiver is not its page');
});

test('an application the organization turned off is left out; the console stays', async () => {
  const { app } = setup({ off: ['di-release', 'di-admin'] });
  const apps = (await ask(app, `organization=acme&sub=${OLA}`)).json().applications.map((a: { app: string }) => a.app);
  assert.ok(!apps.includes('di-release'));
  assert.equal(apps[0], 'di-admin');
});

test('an application serving only SUITE_ORGANIZATION is left out for any other organization (step 4)', async () => {
  const applications = APPLICATIONS.map((a) => ({ ...a, singleOrganization: a.clientId === 'di-decision' }));
  const roles = { [`acme/${OLA}`]: ['di-decision:editor'], [`globex/${OLA}`]: ['di-decision:editor'] };
  const { app } = setup({ applications, roles, suiteOrganization: 'acme' });
  const apps = async (organization: string) => (await ask(app, `organization=${organization}&sub=${OLA}`)).json().applications.map((a: { app: string }) => a.app);
  assert.ok((await apps('acme')).includes('di-decision'));
  const other = await apps('globex');
  assert.ok(!other.includes('di-decision'));
  assert.ok(other.includes('di-channels'), 'DI Definition is still there for it');
});

test('without the console its tile has no address, but stays', async () => {
  const { app } = setup({ consoleUrl: null });
  assert.deepEqual((await ask(app, `organization=acme&sub=${OLA}`)).json().applications[0], { app: 'di-admin', name: 'Admin Console', url: null, access: true });
});

test('a person outside the organization is a 404, and bad parameters a 400, before any lookup', async () => {
  const { app, asked } = setup();
  assert.equal((await ask(app, `organization=globex&sub=${OLA}`)).statusCode, 404);
  assert.equal((await ask(app, 'organization=acme&sub=00000000-0000-4000-8000-000000000000')).statusCode, 404);
  asked.length = 0;
  for (const q of ['organization=acme', `sub=${OLA}`, `organization=Acme&sub=${OLA}`, `organization=acme&sub=ola`, `organization=${'a'.repeat(64)}&sub=${OLA}`]) {
    assert.equal((await ask(app, q)).statusCode, 400, q);
  }
  assert.deepEqual(asked, []);
});

test('only a suite application with applications-reader may ask: not a person, an agent, or another role', async () => {
  const { app, asked } = setup();
  const q = `organization=acme&sub=${OLA}`;
  assert.equal((await ask(app, q, null)).statusCode, 401);
  assert.equal((await ask(app, q, serviceToken('di-decision'))).statusCode, 403, 'people-reader is not enough');
  assert.equal((await ask(app, q, token({ resource_access: { [AUDIENCE]: { roles: ['applications-reader'] } } }))).statusCode, 403);
  assert.equal((await ask(app, q, agentToken({ resource_access: { [AUDIENCE]: { roles: ['applications-reader'] } } }))).statusCode, 403);
  assert.equal((await ask(app, q, reader('di-release'))).statusCode, 401, 'a service this instance does not accept');
  assert.equal((await ask(app, q, reader('di-channels'))).statusCode, 200);
  assert.deepEqual(asked, [`acme/${OLA}`]);
});

test('applicationsFor: access means any role of that application, in the suite order', () => {
  const list = applicationsFor({ applications: APPLICATIONS, consoleUrl: null, off: [], roles: ['di-definition:viewer'], organization: 'acme' });
  assert.deepEqual(list.filter((a) => a.access).map((a) => a.app), ['di-admin', 'di-definition']);
  assert.deepEqual(list.slice(1).map((a) => a.app), APPLICATIONS.filter((a) => a.clientId !== 'di-admin').map((a) => a.clientId));
});

test('keycloakMemberRoles: product roles from the organization\'s role groups, null for a non-member', async () => {
  const calls: string[] = [];
  const admin: Admin = {
    async call<T>(method: string, path: string): Promise<T> {
      calls.push(`${method} ${path}`);
      if (path.startsWith('/suite/organizations/members/missing/')) throw new AdminError(404, 'not found');
      if (path.startsWith('/suite/organizations/members/')) return [{ alias: 'acme' }] as T;
      if (path.startsWith('/suite/organizations?')) return [{ id: 'org-1', alias: 'acme' }] as T;
      if (path.startsWith('/suite/organizations/org-1/groups?')) {
        return [{ id: 'g1', name: 'di-decision:editor' }, { id: 'g2', name: 'di-release:viewer' }, { id: 'g3', name: 'di-decision:admin' }] as T;
      }
      if (path.startsWith('/suite/organizations/org-1/groups/g1/members?')) return [{ id: OLA }, { id: 'someone-else' }] as T;
      if (path.startsWith('/suite/organizations/org-1/groups/g2/members?')) return [{ id: OLA }] as T;
      if (path.startsWith('/suite/organizations/org-1/groups/g3/members?')) return [{ id: 'someone-else' }] as T;
      throw new Error(`unexpected ${method} ${path}`);
    },
    async create() {
      throw new Error('no writes');
    },
    async form() {
      throw new Error('no writes');
    },
    url: 'http://keycloak.test',
  };
  const rolesOf = keycloakMemberRoles(admin, 'suite', { 'di-decision': ['viewer', 'editor', 'admin'] });
  assert.equal(await rolesOf('acme', 'missing'), null);
  assert.equal(await rolesOf('globex', OLA), null);
  assert.deepEqual(await rolesOf('acme', OLA), ['di-decision:editor'], 'only the product roles the suite knows, only this person\'s');
  assert.ok(calls.every((c) => c.startsWith('GET ')), 'reads only');
});
