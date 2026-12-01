import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectedSeveralTimes, statesNotReported, suiteConnections, TOOLS, writeExceptions } from '../src/admin/connections.ts';
import { loadSuite } from '../src/keycloak/configure.ts';

// The Connections page's catalogue (step 1, docs/plan-admin-console-connections.md): static, links only from APP_URL_….

test('the catalogue matches the plan: who uses which tool, Miro used by none', () => {
  const uses = Object.fromEntries(TOOLS.map((t) => [t.id, t.uses.map((u) => u.app)]));
  assert.deepEqual(uses, {
    github: ['di-release', 'di-decision', 'di-agent-factory'],
    jira: ['di-release', 'di-definition'],
    confluence: ['di-definition'],
    figma: ['di-definition'],
    openapi: ['di-definition'],
    slack: ['di-channels'],
    miro: [],
  });
  for (const t of TOOLS) for (const u of t.uses) {
    assert.ok(u.purpose && u.how, `${t.id}/${u.app} says what for and how`);
    assert.equal(u.access === 'write', Boolean(u.writes), `${t.id}/${u.app}: a write exception says what it writes`);
  }
});

test('application names match suite.json where the application has a client', () => {
  const suite = loadSuite();
  for (const t of TOOLS) for (const u of t.uses) {
    const client = suite.clients.find((c) => c.clientId === u.app);
    if (u.app === 'di-agent-factory') assert.equal(client, undefined);
    else assert.equal(client?.name, u.appName, u.app);
  }
});

test('the write exceptions and the tools connected several times come from the catalogue', () => {
  const tools = suiteConnections({});
  assert.deepEqual(writeExceptions(tools).map((x) => `${x.use.app}:${x.tool.id}`), ['di-decision:github', 'di-agent-factory:github', 'di-channels:slack']);
  assert.deepEqual(connectedSeveralTimes(tools).map((t) => t.id), ['github', 'jira']);
});

test('"Manage in …" uses the settings path of the Applications page and only safe addresses from configuration', () => {
  const tools = suiteConnections({ APP_URL_DI_RELEASE: 'https://shipscope.example.com/', APP_URL_DI_DEFINITION: 'javascript:alert(1)' });
  const use = (tool: string, app: string) => tools.find((t) => t.id === tool)!.uses.find((u) => u.app === app)!;
  assert.deepEqual(use('github', 'di-release').manage, { kind: 'link', url: 'https://shipscope.example.com/', note: 'Settings belong to a ShipScope workspace: open the workspace, then Settings.' });
  assert.deepEqual(use('figma', 'di-definition').manage, { kind: 'unset', variable: 'APP_URL_DI_DEFINITION' });
  assert.equal(use('github', 'di-decision').manage.kind, 'none');
  assert.equal(use('slack', 'di-channels').manage.kind, 'none');
  assert.equal(use('github', 'di-agent-factory').manage.kind, 'none');
});

test('step 1 reports no state and asks no application', async () => {
  assert.deepEqual(await statesNotReported('acme'), {});
});
