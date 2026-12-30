import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appUrlVariable, safeBaseUrl, suiteApplications } from '../src/admin/apps.ts';
import { loadSuite, modelClientProblems } from '../src/keycloak/configure.ts';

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
  assert.deepEqual(byId['di-channels']!.reads.map((c) => `${c.target}:${c.role}`), ['di-identity:people-reader', 'di-identity:model-connection-reader']);
  assert.deepEqual(byId['di-definition']!.reads.map((c) => `${c.target}:${c.role}`), ['di-decision:decisions-reader', 'di-identity:applications-reader', 'di-identity:model-connection-reader']);
  assert.deepEqual(byId['di-quality']!.reads.map((c) => `${c.target}:${c.role}`), ['di-identity:applications-reader', 'di-definition:items-reader', 'di-identity:model-connection-reader']);
  assert.deepEqual(byId['di-definition']!.readBy.map((c) => `${c.client}:${c.role}`), ['di-quality:items-reader']);
  assert.deepEqual(byId['di-definition']!.roles, ['viewer', 'editor', 'admin'], 'items-reader is for service accounts only');
  assert.equal(byId['di-definition']!.modelClient, 'di-definition-model', 'DI Definition calls a model gateway with a token of its own client');
  assert.equal(byId['di-channels']!.modelClient, 'di-channels-model', 'so does DI Channels');
  assert.equal(byId['di-quality']!.modelClient, 'di-quality-model', 'and DI Quality, for the qa command');
  assert.equal(byId['di-decision']!.modelClient, 'di-decision-model', 'and DI Decision, for the second review');
  assert.deepEqual(byId['di-decision']!.reads.map((c) => `${c.target}:${c.role}`), ['di-identity:applications-reader', 'di-identity:model-connection-reader', 'di-identity:agent-permissions-reader']);
  assert.equal(byId['di-release']!.modelClient, undefined);
  for (const app of ['di-decision', 'di-release', 'di-definition', 'di-release-control', 'sprintdeck', 'di-quality']) {
    assert.ok(byId[app]!.reads.some((c) => c.target === 'di-identity' && c.role === 'applications-reader'), `${app} may read the applications list`);
  }
  assert.ok(!byId['di-channels']!.reads.some((c) => c.role === 'applications-reader'), 'DI Channels has no page, so no switcher');
  assert.deepEqual(byId['di-decision']!.roles, ['viewer', 'editor', 'admin'], 'a service-only role is never offered to people');
});

test('a page address: PAGE_URL_… first, else APP_URL_… where that is a page; DI Decision\'s receiver never', () => {
  const url = (env: NodeJS.ProcessEnv) => Object.fromEntries(suiteApplications(loadSuite(), env).map((a) => [a.clientId, a.url]));
  const plain = url({ APP_URL_DI_DECISION: 'https://pdi.example.com', APP_URL_DI_CHANNELS: 'https://channels.example.com', APP_URL_DI_RELEASE: 'https://release.example.com/' });
  assert.equal(plain['di-decision'], null);
  assert.equal(plain['di-channels'], null);
  assert.equal(plain['di-release'], 'https://release.example.com/');
  assert.equal(plain['di-admin'], '/admin');
  const pages = url({ APP_URL_DI_DECISION: 'https://pdi.example.com', PAGE_URL_DI_DECISION: 'https://decide.example.com', PAGE_URL_DI_RELEASE: 'javascript:alert(1)', APP_URL_DI_RELEASE: 'https://release.example.com' });
  assert.equal(pages['di-decision'], 'https://decide.example.com/');
  assert.equal(pages['di-release'], 'https://release.example.com/', 'a PAGE_URL_… that is not https is ignored');
});

test('a connection between two products shows on both', () => {
  const suite = { ...loadSuite(), serviceRoles: [{ client: 'di-channels', roles: ['di-definition:viewer'], why: 'reads stories' }] };
  const byId = Object.fromEntries(suiteApplications(suite, {}).map((a) => [a.clientId, a]));
  assert.equal(byId['di-channels']!.reads[0]!.targetName, 'DI Definition');
  assert.equal(byId['di-definition']!.readBy[0]!.clientName, 'DI Channels');
});

test('a model gateway client never gets a role and belongs to one product client', () => {
  const suite = loadSuite();
  assert.deepEqual(modelClientProblems(suite), []);
  const bad = {
    ...suite,
    modelClients: [
      { clientId: 'di-definition-model', name: 'x', app: 'di-definition' },
      { clientId: 'di-release', name: 'x', app: 'di-release' },
      { clientId: 'x-model', name: 'x', app: 'nobody' },
    ],
    serviceRoles: [...(suite.serviceRoles ?? []), { client: 'di-definition-model', roles: ['di-decision:decisions-reader'] }],
  };
  const problems = modelClientProblems(bad);
  assert.ok(problems.some((p) => /di-definition-model: it must not get service roles/.test(p)));
  assert.ok(problems.some((p) => /di-release: the client id is already/.test(p)));
  assert.ok(problems.some((p) => /x-model: nobody is not a product client/.test(p)));
});
