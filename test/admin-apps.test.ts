import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appUrlVariable, safeBaseUrl, suiteApplications } from '../src/admin/apps.ts';
import { loadSuite } from '../src/keycloak/configure.ts';

// The Applications page's catalogue (AC2 step 1, docs/plan-admin-console-ac2.md), built at start from suite.json and
// the environment.

test('the base address variable follows the REDIRECT_… naming', () => {
  assert.equal(appUrlVariable('di-release-control'), 'APP_URL_DI_RELEASE_CONTROL');
  assert.equal(appUrlVariable('sprintdeck'), 'APP_URL_SPRINTDECK');
});

test('only https addresses, or http on localhost, without credentials, query or fragment become links', () => {
  assert.equal(safeBaseUrl('https://shipscope.example.com/'), 'https://shipscope.example.com');
  assert.equal(safeBaseUrl(' https://suite.example.com/flags/ '), 'https://suite.example.com/flags');
  assert.equal(safeBaseUrl('http://localhost:5173'), 'http://localhost:5173');
  assert.equal(safeBaseUrl('http://127.0.0.1:4317/'), 'http://127.0.0.1:4317');
  assert.equal(safeBaseUrl('http://[::1]:3000'), 'http://[::1]:3000');
  for (const bad of [undefined, '', 'http://flags.example.com', 'ftp://x.example', 'javascript:alert(1)', 'https://user:pw@x.example', 'https://x.example/?a=1', 'https://x.example/#x', 'not a url']) {
    assert.equal(safeBaseUrl(bad), null, String(bad));
  }
});

test('every product client of suite.json except DI Identity, with its description, roles and settings', () => {
  const suite = loadSuite();
  const apps = suiteApplications(suite, { APP_URL_DI_RELEASE_CONTROL: 'https://flags.example.com' });
  assert.deepEqual(apps.map((a) => a.clientId), suite.clients.map((c) => c.clientId).filter((c) => c !== 'di-identity'));
  for (const a of apps) assert.ok(a.description, `${a.clientId} has a description in suite.json`);
  const byId = Object.fromEntries(apps.map((a) => [a.clientId, a]));
  assert.deepEqual(byId['di-release-control']!.settings, { kind: 'link', url: 'https://flags.example.com/settings' });
  assert.deepEqual(byId['di-release']!.settings, { kind: 'unset', variable: 'APP_URL_DI_RELEASE', note: 'Settings belong to a ShipScope workspace: open the workspace, then Settings.' });
  assert.equal(byId['di-decision']!.settings.kind, 'none');
  assert.equal(byId['di-channels']!.settings.kind, 'none');
  assert.equal(byId['di-admin']!.settings.kind, 'self');
  assert.deepEqual(byId['di-decision']!.alsoVia.map((p) => p.clientId), ['di-decision-mcp', 'di-agent-factory-cli']);
  assert.deepEqual(byId['di-channels']!.reads.map((c) => `${c.target}:${c.role}`), ['di-identity:people-reader']);
  assert.deepEqual(byId['di-definition']!.reads.map((c) => `${c.target}:${c.role}`), ['di-decision:decisions-reader']);
  assert.deepEqual(byId['di-decision']!.roles, ['viewer', 'editor', 'admin'], 'a service-only role is never offered to people');
});

test('a connection between two products shows on both', () => {
  const suite = { ...loadSuite(), serviceRoles: [{ client: 'di-channels', roles: ['di-definition:viewer'], why: 'reads stories' }] };
  const byId = Object.fromEntries(suiteApplications(suite, {}).map((a) => [a.clientId, a]));
  assert.equal(byId['di-channels']!.reads[0]!.targetName, 'DI Definition');
  assert.equal(byId['di-definition']!.readBy[0]!.clientName, 'DI Channels');
});
