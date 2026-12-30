import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildApp } from '../src/app.ts';
import { createVerifier } from '../src/auth/oidc.ts';
import { loadVocabulary } from '../src/events/envelope.ts';
import { memoryEventStore } from '../src/events/store.ts';
import { memoryAdminStore } from '../src/admin/store.ts';
import {
  AGENT_NAME, CONTRACT_VERSION, KNOWN_SYSTEMS, LEVELS, MAX_AGENTS, MAX_SYSTEMS, SYSTEM, columnsOf, executeGrants, levelFor, permissionsProblems, rowsFromForm,
  type AgentPermissions,
} from '../src/admin/agent-permissions.ts';
import { agentPermissionsRoutes } from '../src/agent-permissions-api.ts';
import { AUDIENCE, ISSUER, JWKS, SECRET, agentToken, serviceToken, token } from './helpers.ts';
import { PUBLIC, setup, signIn, type App } from './admin-fixtures.ts';
import { permissionsStoreScenario } from './permissions-store-scenario.ts';

// AN16 step 2 (contract 0.45.0, dbqm45/pdi docs/plan-an16-uprawnienia-agentow.md): the organization's agent permissions
// matrix in DI Identity, the API it is read from, and the Permissions section of the Admin Console's Agents page.

const schema = JSON.parse(readFileSync('contract/agent-permissions.schema.json', 'utf8'));
const EXAMPLE = JSON.parse(readFileSync('contract/examples/agent-permissions.json', 'utf8')) as AgentPermissions;
const audit = JSON.parse(readFileSync('contract/agent-audit-event.schema.json', 'utf8'));

test('the checks in code follow the pinned contract, and its example passes', () => {
  assert.equal(JSON.parse(readFileSync('contract/contract.json', 'utf8')).version, CONTRACT_VERSION);
  assert.deepEqual(schema.$defs.level.enum, [...LEVELS]);
  assert.equal(schema.$defs.agent.properties.agent.pattern, AGENT_NAME.source);
  assert.equal(schema.$defs.agent.properties.systems.propertyNames.pattern, SYSTEM.source);
  assert.equal(schema.$defs.agent.properties.systems.maxProperties, MAX_SYSTEMS);
  assert.equal(schema.properties.agents.maxItems, MAX_AGENTS);
  // The levels above none are the audit log's action kinds (decision 4), so a record compares with a level directly.
  assert.deepEqual(LEVELS.slice(1), audit.properties.action.properties.kind.enum);
  assert.deepEqual(permissionsProblems(EXAMPLE), []);
  assert.deepEqual(permissionsProblems({ ...EXAMPLE, api_key: 'x' }), ['unexpected field in the matrix']);
  assert.deepEqual(permissionsProblems({ ...EXAMPLE, agents: [{ agent: '*', owner: { name: 'X' }, systems: {} }] }), ['agents.0.owner']);
  assert.deepEqual(permissionsProblems({ ...EXAMPLE, agents: [{ agent: 'jan', systems: { repo: 'admin' } }] }), ['agents.0.systems']);
  assert.deepEqual(permissionsProblems({ ...EXAMPLE, agents: [{ agent: 'Jan!', systems: {} }] }), ['agents.0.agent']);
  assert.deepEqual(permissionsProblems({ ...EXAMPLE, agents: [{ agent: 'jan', systems: {} }, { agent: 'jan', systems: {} }] }), ['agents.1.agent (twice)']);
  assert.deepEqual(permissionsProblems({ ...EXAMPLE, agents: [] }), [], 'an empty matrix is valid');
  assert.deepEqual(permissionsProblems({ ...EXAMPLE, agents: [{ agent: 'tf-plugin:reviewer', systems: { 'di-decision': 'read' } }] }), []);
});

test('levelFor: the own row, else the * row, else read; names and systems without case (decision 4)', () => {
  assert.equal(levelFor(EXAMPLE, 'jan', 'github'), 'propose');
  assert.equal(levelFor(EXAMPLE, 'JAN', 'GitHub'), 'propose');
  assert.equal(levelFor(EXAMPLE, 'jan', 'prod'), 'none', 'jan has no prod entry: the * row says none');
  assert.equal(levelFor(EXAMPLE, 'marek-devops', 'github'), 'execute');
  assert.equal(levelFor(EXAMPLE, 'someone-else', 'repo'), 'propose');
  assert.equal(levelFor(EXAMPLE, 'someone-else', 'slack'), 'read', 'neither row names slack');
  assert.equal(levelFor({ agents: [] }, 'jan', 'repo'), 'read');
  assert.equal(levelFor({ agents: [{ agent: 'jan', systems: {} }] }, '*', 'repo'), 'read', 'an agent called * is the * row, never an own row');
});

test('columnsOf and executeGrants: the known systems first, then those the rows add; every execute cell named', () => {
  assert.deepEqual(columnsOf(null), [...KNOWN_SYSTEMS]);
  assert.deepEqual(columnsOf({ agents: [{ agent: 'x', systems: { confluence: 'read', repo: 'none' } }] }), [...KNOWN_SYSTEMS, 'confluence']);
  assert.deepEqual(executeGrants(EXAMPLE), ['marek-devops@github']);
  assert.deepEqual(executeGrants(null), []);
});

test('rowsFromForm: rows from the form, removed and empty rows dropped, owners kept, one more system', () => {
  const columns = ['repo', 'prod'];
  const previous = [{ agent: 'jan', owner: { name: 'Jan Kowalski', id: 'u-jan' }, systems: { repo: 'propose' as const } }];
  const read = rowsFromForm({ rows: '4', agent_0: '*', lvl_0_0: 'read', lvl_0_1: 'none', agent_1: ' Jan ', lvl_1_0: 'execute', note_1: 'release bot', agent_2: 'old', remove_2: '1', agent_3: '', new_system: 'Confluence', lvl_0_new: 'none' }, columns, previous);
  assert.deepEqual(read, { rows: [
    { agent: '*', systems: { repo: 'read', prod: 'none', confluence: 'none' } },
    { agent: 'jan', owner: { name: 'Jan Kowalski', id: 'u-jan' }, systems: { repo: 'execute' }, note: 'release bot' },
  ] });
  assert.match(String((rowsFromForm({ rows: '1', agent_0: 'bad name' }, columns) as { problem: string }).problem), /not an agent name/);
  assert.match(String((rowsFromForm({ rows: '2', agent_0: 'jan', agent_1: 'JAN' }, columns) as { problem: string }).problem), /two rows/);
  assert.match(String((rowsFromForm({ rows: '1', agent_0: 'jan', new_system: 'no spaces' }, columns) as { problem: string }).problem), /system name/);
  assert.ok('problem' in rowsFromForm({ rows: 'x' }, columns));
  assert.deepEqual(rowsFromForm({ rows: '1', agent_0: 'jan', lvl_0_0: 'admin' }, columns), { rows: [{ agent: 'jan', systems: {} }] }, 'an unknown level is no entry');
});

test('the memory store keeps the matrix like Postgres does (test/db.test.ts runs the same)', async () => {
  await permissionsStoreScenario(memoryAdminStore());
});

// --- the API ---

const CLI = 'di-agent-factory-cli';
function api() {
  const verifier = createVerifier({ issuer: ISSUER, audience: AUDIENCE, authorizedParties: [CLI], serviceClients: ['di-decision'], fetchJwks: async () => JWKS });
  const app = buildApp({ version: 't', verifier, eventsSecret: SECRET, vocabulary: loadVocabulary(), events: memoryEventStore(), checkDatabase: async () => {} });
  const store = memoryAdminStore();
  agentPermissionsRoutes(app, { verifier, read: (o) => store.agentPermissions(o) });
  return { app, store };
}
const decision = serviceToken('di-decision', { resource_access: { [AUDIENCE]: { roles: ['agent-permissions-reader'] } } });
const read = (app: ReturnType<typeof api>['app'], query: string, auth: string | null) =>
  app.inject({ url: `/api/suite/agent-permissions?${query}`, headers: auth ? { authorization: `Bearer ${auth}` } : {} });

test('GET /api/suite/agent-permissions: the matrix as the contract has it, 404 without one, 400 for a bad alias', async () => {
  const { app, store } = api();
  assert.equal((await read(app, 'organization=ck-global', decision)).statusCode, 404);
  await store.saveAgentPermissions(EXAMPLE, null);
  const res = await read(app, 'organization=ck-global', decision);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(res.json(), EXAMPLE);
  assert.equal((await read(app, 'organization=Not%20An%20Alias', decision)).statusCode, 400);
  assert.equal((await read(app, '', decision)).statusCode, 400);
});

test('who reads it: a person or an agent of the organization (tf login), a suite application with the role; nobody else', async () => {
  const { app, store } = api();
  await store.saveAgentPermissions(EXAMPLE, null);
  await store.saveAgentPermissions({ ...EXAMPLE, organization: 'globex' }, null);
  const person = token({ azp: CLI, organization: ['ck-global'], resource_access: {} });
  assert.equal((await read(app, 'organization=ck-global', person)).statusCode, 200, 'tf update with the token of tf login');
  assert.equal((await read(app, 'organization=globex', person)).statusCode, 403, 'not their organization');
  assert.equal((await read(app, 'organization=nowhere', person)).statusCode, 403, 'the same answer as for an existing one');
  assert.equal((await read(app, 'organization=ck-global', agentToken({ organization: ['ck-global'] }))).statusCode, 200);
  assert.equal((await read(app, 'organization=ck-global', agentToken({ organization: ['acme'] }))).statusCode, 403);
  assert.equal((await read(app, 'organization=globex', decision)).statusCode, 200, 'a suite application reads any organization it is asked about');
  const other = serviceToken('di-decision', { resource_access: { [AUDIENCE]: { roles: ['people-reader'] } } });
  assert.equal((await read(app, 'organization=ck-global', other)).statusCode, 403);
  assert.equal((await read(app, 'organization=ck-global', null)).statusCode, 401);
  const elsewhere = token({ azp: 'some-other-client', organization: ['ck-global'] });
  assert.equal((await read(app, 'organization=ck-global', elsewhere)).statusCode, 401, 'only the listed clients');
});

// --- the Admin Console ---

const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '';
const baseOf = (html: string) => /name="base" value="([^"]*)"/.exec(html)?.[1] ?? '';
const post = (app: App, url: string, session: string, form: Record<string, string>) =>
  app.inject({ method: 'POST', url, headers: { cookie: session, 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC }, payload: new URLSearchParams(form).toString() });

async function console() {
  let clock = Date.parse('2026-12-30T10:00:00Z');
  const t = setup({ now: () => clock });
  const { session } = await signIn(t.app, t.issuer);
  const open = async () => {
    const res = await t.app.inject({ url: '/admin/o/acme/agents', headers: { cookie: session! } });
    return { res, csrf: csrfOf(res.body), base: baseOf(res.body) };
  };
  return { ...t, session: session!, open, tick: (ms: number) => (clock += ms) };
}

test('AP-01: without a matrix the page says agents work as before; saving creates it, logged with its execute cells', async () => {
  const t = await console();
  const page = await t.open();
  assert.equal(page.res.statusCode, 200);
  assert.match(page.res.body, /<h2 id="permissions">Permissions<\/h2>/);
  assert.match(page.res.body, /acme has no matrix yet: agents work as before/);
  assert.match(page.res.body, /Agents with an account in acme: tomasz/);
  assert.equal(page.base, '');
  // Columns: the known systems; rows: * and one empty row. github is column 1, prod column 8.
  const res = await post(t.app, '/admin/o/acme/agents/permissions', t.session, {
    csrf: page.csrf, base: '', rows: '2', agent_0: '*', lvl_0_0: 'propose', lvl_0_8: 'none', agent_1: 'tomasz', lvl_1_1: 'execute', note_1: 'release',
  });
  assert.equal(res.statusCode, 303);
  const saved = await t.store.agentPermissions('acme');
  assert.deepEqual(saved?.agents, [{ agent: '*', systems: { repo: 'propose', prod: 'none' } }, { agent: 'tomasz', systems: { github: 'execute' }, note: 'release' }]);
  assert.deepEqual(saved?.updated_by, { name: 'Adm Test', id: (await t.store.events.at(-1))!.actorSub });
  assert.deepEqual(permissionsProblems(saved), []);
  assert.equal(t.store.events.at(-1)?.kind, 'agent_permissions_changed');
  assert.match(t.store.events.at(-1)!.subject, /created: 2 row\(s\); execute: tomasz@github/);
  const again = await t.open();
  assert.match(again.res.body, /These agents act without anyone's consent in: tomasz@github/);
  assert.match(again.res.body, /Remove the matrix/);
  assert.equal(again.base, saved?.updated_at);
});

test('AP-02: a change made meanwhile is refused; an unchanged form changes and logs nothing; a bad name is a 400', async () => {
  const t = await console();
  const first = await t.open();
  assert.equal((await post(t.app, '/admin/o/acme/agents/permissions', t.session, { csrf: first.csrf, base: '', rows: '1', agent_0: '*', lvl_0_0: 'read' })).statusCode, 303);
  const events = t.store.events.length;
  const stale = await post(t.app, '/admin/o/acme/agents/permissions', t.session, { csrf: first.csrf, base: '', rows: '1', agent_0: '*', lvl_0_0: 'none' });
  assert.equal(stale.statusCode, 409);
  assert.match(stale.body, /changed the agent permissions meanwhile/);
  const now = await t.open();
  assert.equal((await post(t.app, '/admin/o/acme/agents/permissions', t.session, { csrf: now.csrf, base: now.base, rows: '1', agent_0: '*', lvl_0_0: 'read' })).statusCode, 303);
  assert.equal(t.store.events.length, events, 'the same matrix again is no change');
  const bad = await post(t.app, '/admin/o/acme/agents/permissions', t.session, { csrf: now.csrf, base: now.base, rows: '1', agent_0: 'Robot 1' });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.body, /not an agent name/);
  assert.equal((await t.store.agentPermissions('acme'))?.agents[0]?.systems.repo, 'read');
});

test('AP-03: removing the matrix is asked first, then logged; a stale form is refused', async () => {
  const t = await console();
  const page = await t.open();
  await post(t.app, '/admin/o/acme/agents/permissions', t.session, { csrf: page.csrf, base: '', rows: '2', agent_0: '*', agent_1: 'tomasz', lvl_1_0: 'propose' });
  const ask = await t.app.inject({ url: '/admin/o/acme/agents/permissions/remove', headers: { cookie: t.session } });
  assert.equal(ask.statusCode, 200);
  assert.match(ask.body, /Remove the agent permissions matrix of acme\?/);
  assert.match(ask.body, /its 2 rows go/i);
  const base = baseOf(ask.body);
  assert.equal((await post(t.app, '/admin/o/acme/agents/permissions/remove', t.session, { csrf: page.csrf, base: '2020-01-01T00:00:00Z' })).statusCode, 409);
  assert.equal((await post(t.app, '/admin/o/acme/agents/permissions/remove', t.session, { csrf: page.csrf, base })).statusCode, 303);
  assert.equal(await t.store.agentPermissions('acme'), null);
  assert.equal(t.store.events.at(-1)?.kind, 'agent_permissions_removed');
  assert.equal((await t.app.inject({ url: '/admin/o/acme/agents/permissions/remove', headers: { cookie: t.session } })).statusCode, 404);
});

test('AP-04: a value from the matrix is escaped on the page', async () => {
  const t = await console();
  await t.store.saveAgentPermissions({ ...EXAMPLE, organization: 'acme', updated_by: { name: '<b>Eve</b>' }, agents: [{ agent: '*', systems: {}, note: '<script>x</script>' }] }, null);
  const page = await t.open();
  assert.doesNotMatch(page.res.body, /<script>x<\/script>|<b>Eve<\/b>/);
  assert.match(page.res.body, /&lt;script&gt;x&lt;\/script&gt;/);
});
