import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { applicationConnectionStates, connectionsSecretVariable, parseSummary, reportingApps, SUMMARY_ENUMS, type ReportingApp } from '../src/admin/connection-states.ts';
import { suiteConnections } from '../src/admin/connections.ts';
import { sign } from '../src/events/signature.ts';
import { fakeApp, summary, type FakeApp, type FakeAnswer } from './fake-app.ts';

// Connections step 1b, console side (docs/plan-admin-console-connections.md): the state each application reports in
// its signed summary (contract 0.29.0, contract/connections-summary.schema.json).

const RELEASE_SECRET = 'release-connections-secret-0123456789abcdef';
const DEFINITION_SECRET = 'definition-connections-secret-0123456789abcdef';
const tools = suiteConnections({});
const servers: FakeApp[] = [];
after(async () => {
  await Promise.all(servers.map((s) => s.close()));
});

async function start(secret: string, answer: (org: string) => FakeAnswer) {
  const s = await fakeApp(secret, answer);
  servers.push(s);
  return s;
}

const releaseOk = (org: string): FakeAnswer => ({
  kind: 'json',
  body: summary('di-release', org, [
    { tool: 'github', state: 'connected', scope: { count: 12, unit: 'repositories' }, connected_by: 'Marek', last_fetch_at: '2026-12-01T09:56:00Z', places: 2 },
    { tool: 'jira', state: 'error', scope: { count: 4, unit: 'boards' }, connected_by: 'Anna', error: 'Atlassian answered 401' },
  ]),
});

test('the schema enums in code are the pinned contract\'s, and the contract example passes', () => {
  const schema = JSON.parse(readFileSync('contract/connections-summary.schema.json', 'utf8'));
  const c = schema.$defs.connection.properties;
  assert.deepEqual(SUMMARY_ENUMS.tools, c.tool.enum);
  assert.deepEqual(SUMMARY_ENUMS.states, c.state.enum);
  assert.deepEqual(SUMMARY_ENUMS.units, c.scope.properties.unit.enum);
  assert.deepEqual(Object.keys(schema.properties).sort(), ['app', 'connections', 'generated_at', 'organization']);
  assert.deepEqual(Object.keys(c).sort(), ['connected_at', 'connected_by', 'error', 'last_fetch_at', 'places', 'scope', 'state', 'tool']);
  const example = JSON.parse(readFileSync('contract/examples/connections-summary.json', 'utf8'));
  const parsed = parseSummary(example, { app: 'di-release', organization: 'ck-global' });
  assert.ok('connections' in parsed);
  assert.deepEqual(parsed.connections[0], { tool: 'github', kind: 'connected', scope: { count: 12, unit: 'repositories' }, connectedBy: 'Marek', connectedAt: '2026-11-02T09:14:00Z', lastFetchAt: '2026-12-01T09:56:00Z', places: 2 });
});

test('answers outside the schema, or for another application or organization, are rejected', () => {
  const asked = { app: 'di-release', organization: 'acme' };
  const ok = summary('di-release', 'acme', [{ tool: 'github', state: 'connected' }]);
  assert.ok('connections' in parseSummary(ok, asked));
  const bad: [unknown, string][] = [
    [summary('di-definition', 'acme', []), 'the answer is for another application'],
    [summary('di-release', 'globex', []), 'the answer is for another organization'],
    [{ ...ok, token: 'x' }, 'unexpected field'],
    [{ ...ok, generated_at: 'yesterday' }, 'generated_at'],
    [summary('di-release', 'acme', [{ tool: 'gitlab', state: 'connected' }]), 'tool'],
    [summary('di-release', 'acme', [{ tool: 'github', state: 'fine' }]), 'state'],
    [summary('di-release', 'acme', [{ tool: 'github', state: 'connected', scope: { count: -1, unit: 'repositories' } }]), 'scope'],
    [summary('di-release', 'acme', [{ tool: 'github', state: 'connected', scope: { count: 1, unit: 'repos' } }]), 'scope'],
    [summary('di-release', 'acme', [{ tool: 'github', state: 'connected', connected_by: 'x'.repeat(121) }]), 'connected_by'],
    [summary('di-release', 'acme', [{ tool: 'github', state: 'error', error: 'x'.repeat(201) }]), 'error'],
    [summary('di-release', 'acme', [{ tool: 'github', state: 'connected', token: 'ghp_x' }]), 'unexpected field in a connection'],
    [summary('di-release', 'acme', Array.from({ length: 51 }, () => ({ tool: 'github', state: 'connected' }))), 'connections'],
    [[], 'not an object'],
  ];
  for (const [value, problem] of bad) assert.deepEqual(parseSummary(value, asked), { problem }, problem);
});

test('only applications with an address and a long enough secret are asked', () => {
  assert.equal(connectionsSecretVariable('di-release'), 'CONNECTIONS_SECRET_DI_RELEASE');
  const { apps, skipped } = reportingApps(tools, {
    APP_URL_DI_RELEASE: 'https://shipscope.example.com/',
    CONNECTIONS_SECRET_DI_RELEASE: RELEASE_SECRET,
    APP_URL_DI_DEFINITION: 'https://definition.example.com',
    CONNECTIONS_SECRET_DI_DEFINITION: 'short',
    CONNECTIONS_SECRET_DI_CHANNELS: DEFINITION_SECRET,
    APP_URL_DI_DECISION: 'https://pdi.example.com',
  });
  assert.deepEqual(apps, [{ app: 'di-release', base: 'https://shipscope.example.com', secret: RELEASE_SECRET }]);
  assert.deepEqual(skipped, [
    'CONNECTIONS_SECRET_DI_DEFINITION is shorter than 32 characters',
    'CONNECTIONS_SECRET_DI_CHANNELS is set but APP_URL_DI_CHANNELS is not an https address (http only on localhost)',
  ]);
  assert.ok(!skipped.join(' ').includes(DEFINITION_SECRET));
  assert.deepEqual(reportingApps(tools, { APP_URL_DI_RELEASE: 'http://shipscope.example.com', CONNECTIONS_SECRET_DI_RELEASE: RELEASE_SECRET }).apps, []);
});

test('each answer maps onto its rows; the signature covers the path with the query; apps are asked in parallel', async () => {
  const release = await start(RELEASE_SECRET, (org) => ({ ...releaseOk(org), delay: 300 }) as FakeAnswer);
  const definition = await start(DEFINITION_SECRET, (org) => ({
    kind: 'json',
    delay: 300,
    body: summary('di-definition', org, [{ tool: 'jira', state: 'expired', connected_by: 'Ola' }, { tool: 'figma', state: 'not_connected' }, { tool: 'slack', state: 'connected' }]),
  }));
  const apps: ReportingApp[] = [
    { app: 'di-release', base: release.base, secret: RELEASE_SECRET },
    { app: 'di-definition', base: definition.base, secret: DEFINITION_SECRET },
  ];
  const began = Date.now();
  const states = await applicationConnectionStates({ tools, apps })('acme');
  assert.ok(Date.now() - began < 550, 'both asked at once');
  assert.deepEqual(states['di-release:github'], { kind: 'connected', scope: { count: 12, unit: 'repositories' }, connectedBy: 'Marek', lastFetchAt: '2026-12-01T09:56:00Z', places: 2 });
  assert.deepEqual(states['di-release:jira'], { kind: 'error', scope: { count: 4, unit: 'boards' }, connectedBy: 'Anna', error: 'Atlassian answered 401' });
  assert.deepEqual(states['di-definition:jira'], { kind: 'expired', connectedBy: 'Ola' });
  assert.deepEqual(states['di-definition:figma'], { kind: 'not_connected' });
  assert.deepEqual(states['di-definition:confluence'], { kind: 'not_reported' });
  assert.deepEqual(states['di-definition:openapi'], { kind: 'not_reported' });
  // A tool the catalogue does not give this application is ignored; applications not asked have no state.
  assert.equal(states['di-definition:slack'], undefined);
  assert.equal(states['di-decision:github'], undefined);
  const [req] = release.requests;
  assert.equal(req?.url, '/api/suite/connections?organization=acme');
  const ts = String(req?.headers['x-di-timestamp']);
  assert.equal(req?.headers['x-di-signature'], sign(RELEASE_SECRET, ts, '/api/suite/connections?organization=acme'));
  assert.equal(definition.requests.length, 1);
});

test('failures leave that application\'s rows "State unknown" with a short reason, never the body', async () => {
  const cases: [FakeAnswer, string][] = [
    [{ kind: 'json', status: 404, body: { message: 'Not Found' } }, 'the application does not report it'],
    [{ kind: 'raw', body: 'not json at all' }, 'invalid answer (not JSON)'],
    [{ kind: 'json', status: 500, body: { leaked: 'INTERNAL-DETAIL' } }, 'HTTP 500'],
    [{ kind: 'slow', ms: 1000 }, 'no answer in time'],
    [{ kind: 'redirect', location: 'https://evil.example/' }, 'redirect refused'],
    [{ kind: 'large', bytes: 300 * 1024 }, 'the answer is too large'],
    [{ kind: 'json', body: summary('di-definition', 'acme', []) }, 'invalid answer (the answer is for another application)'],
    [{ kind: 'json', body: summary('di-release', 'globex', []) }, 'invalid answer (the answer is for another organization)'],
  ];
  for (const [answer, reason] of cases) {
    const server = await start(RELEASE_SECRET, () => answer);
    const logs: unknown[] = [];
    const states = await applicationConnectionStates({ tools, apps: [{ app: 'di-release', base: server.base, secret: RELEASE_SECRET }], timeoutMs: 150, log: (m, f) => logs.push([m, f]) })('acme');
    assert.deepEqual(states['di-release:github'], { kind: 'unavailable', reason }, reason);
    assert.deepEqual(states['di-release:jira'], { kind: 'unavailable', reason }, reason);
    assert.deepEqual(logs, [['connections summary unavailable', { app: 'di-release', organization: 'acme', reason }]]);
    assert.equal(server.requests.length, 1, 'no redirect followed');
  }
  // A wrong secret: the application refuses the signature (401).
  const strict = await start(RELEASE_SECRET, releaseOk);
  const logs: string[] = [];
  const wrong = 'a-wrong-secret-of-at-least-32-characters!!';
  const states = await applicationConnectionStates({ tools, apps: [{ app: 'di-release', base: strict.base, secret: wrong }], log: (m, f) => logs.push(JSON.stringify([m, f])) })('acme');
  assert.deepEqual(states['di-release:github'], { kind: 'unavailable', reason: 'signature refused' });
  assert.doesNotMatch(logs.join(''), new RegExp(`${wrong}|v1=`));
  // Nothing listens: unreachable.
  const gone = await start(RELEASE_SECRET, releaseOk);
  await gone.close();
  const none = await applicationConnectionStates({ tools, apps: [{ app: 'di-release', base: gone.base, secret: RELEASE_SECRET }] })('acme');
  assert.deepEqual(none['di-release:github'], { kind: 'unavailable', reason: 'the application could not be reached' });
});

test('answers are kept 60 s per organization: reloading asks nothing new', async () => {
  const server = await start(RELEASE_SECRET, releaseOk);
  let clock = Date.now();
  const source = applicationConnectionStates({ tools, apps: [{ app: 'di-release', base: server.base, secret: RELEASE_SECRET }], now: () => clock });
  await source('acme');
  clock += 30_000;
  await source('acme');
  assert.equal(server.requests.length, 1);
  await source('globex');
  assert.equal(server.requests.length, 2);
  clock += 31_000;
  await source('acme');
  assert.equal(server.requests.length, 3);
  // No configured application: nothing asked, nothing reported.
  assert.deepEqual(await applicationConnectionStates({ tools, apps: [] })('acme'), {});
});

test('an alias the contract cannot carry is not sent', async () => {
  const server = await start(RELEASE_SECRET, releaseOk);
  const states = await applicationConnectionStates({ tools, apps: [{ app: 'di-release', base: server.base, secret: RELEASE_SECRET }] })('acme_eu');
  assert.deepEqual(states['di-release:github'], { kind: 'unavailable', reason: 'the organization alias does not fit the contract' });
  assert.equal(server.requests.length, 0);
});
