import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { channelsSettingsClient, channelsSettingsLink, parseChannelsState, settingsProblems, type ChannelsState } from '../src/admin/channels-settings.ts';
import { signatureProblem } from '../src/events/signature.ts';

// AC4, console side (docs/plan-admin-console-ac4.md): the client of DI Channels' settings API (contract 0.37.0).

const SECRET = 'channels-admin-secret-0123456789abcdef';
const SETTINGS = {
  updated_at: '2026-12-08T10:00:00Z', quiet_hours: { from: 18, until: 8, weekends: true, time_zone: 'Europe/Warsaw' },
  approver: { name: 'Ola', id: 'p-ola' }, watch: ['C0ABC'], suggestions: { problems: true, decisions: false },
};
const state = (organization = 'acme', over: Record<string, unknown> = {}): ChannelsState => ({
  organization, settings: SETTINGS, managed: [], editable: true, slack: { state: 'connected', team: 'Acme', missing_scopes: [] }, history: [], ...over,
}) as ChannelsState;

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;
const servers: { close: () => void }[] = [];
after(() => servers.forEach((s) => s.close()));

/** DI Channels as it checks the console: HMAC over "<ts>.<METHOD>.<path with query>.<body>", 5-minute window. */
async function fakeChannels(handle: Handler) {
  const seen: { method: string; url: string; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', body });
      const problem = signatureProblem({
        secret: SECRET, timestamp: req.headers['x-di-timestamp'] as string, signature: req.headers['x-di-signature'] as string, body: `${req.method}.${req.url}.${body}`,
      });
      if (problem) return void res.writeHead(401).end('{"error":"signature"}');
      handle(req, body, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  servers.push({ close: () => { server.closeAllConnections(); server.close(); } });
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}
const json = (res: ServerResponse, status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));

test('the checks in code follow the pinned contract, and its example passes', () => {
  const schema = JSON.parse(readFileSync('contract/channels-settings.schema.json', 'utf8'));
  const d = schema.$defs;
  assert.deepEqual(Object.keys(d.settings.properties).sort(), ['approver', 'quiet_hours', 'suggestions', 'updated_at', 'watch']);
  assert.deepEqual(Object.keys(d.settings.properties.quiet_hours.properties).sort(), ['from', 'time_zone', 'until', 'weekends']);
  assert.deepEqual(Object.keys(d.state.properties).sort(), ['editable', 'history', 'managed', 'organization', 'reason', 'settings', 'slack']);
  assert.deepEqual(d.state.properties.slack.properties.state.enum, ['connected', 'expired', 'error', 'unknown']);
  assert.deepEqual(d.state.properties.managed.items.enum, ['quiet_hours', 'approver', 'watch', 'suggestions']);
  assert.deepEqual(Object.keys(d.update.properties).sort(), ['base', 'by', 'settings', 'what']);
  assert.equal(d.settings.properties.watch.items.pattern, '^C[A-Z0-9]{2,20}$');
  // Contract 0.43.0: where the workspace comes from, and connecting it from the console.
  assert.deepEqual(Object.keys(d.state.properties.slack.properties).sort(), ['connected_at', 'connected_by', 'missing_scopes', 'source', 'state', 'team']);
  assert.deepEqual(d.state.properties.slack.properties.source.enum, ['env', 'console']);
  assert.deepEqual(Object.keys(d.install_request.properties), ['by']);
  assert.deepEqual(Object.keys(d.install.properties).sort(), ['expires_at', 'install_url', 'organization']);
  assert.equal(d.install.properties.install_url.pattern, '^https://slack\\.com/oauth/v2/authorize\\?');
  assert.equal(d.install.properties.install_url.maxLength, 2000);
  assert.deepEqual(settingsProblems(JSON.parse(readFileSync('contract/examples/channels-settings.json', 'utf8'))), []);
});

test('the console asks DI Channels only with an address and its own long enough secret', () => {
  assert.equal(channelsSettingsLink({}), null);
  assert.deepEqual(channelsSettingsLink({ APP_URL_DI_CHANNELS: 'https://channels.example.com/', CHANNELS_ADMIN_SECRET_DI_CHANNELS: SECRET }), { base: 'https://channels.example.com', secret: SECRET });
  assert.match(JSON.stringify(channelsSettingsLink({ APP_URL_DI_CHANNELS: 'https://channels.example.com', CHANNELS_ADMIN_SECRET_DI_CHANNELS: 'short' })), /shorter than 32/);
  assert.match(JSON.stringify(channelsSettingsLink({ APP_URL_DI_CHANNELS: 'http://channels.example.com', CHANNELS_ADMIN_SECRET_DI_CHANNELS: SECRET })), /not an https address/);
  assert.match(JSON.stringify(channelsSettingsLink({ APP_URL_DI_CHANNELS: 'https://c.example.com', CHANNELS_ADMIN_SECRET_DI_CHANNELS: SECRET, CONNECTIONS_SECRET_DI_CHANNELS: SECRET })), /must differ/);
  assert.doesNotMatch(JSON.stringify(channelsSettingsLink({ CHANNELS_ADMIN_SECRET_DI_CHANNELS: SECRET })), new RegExp(SECRET));
});

test('DI Channels\' answer must fit $defs.state and name the organization asked', () => {
  assert.ok('state' in parseChannelsState(state(), 'acme'));
  assert.ok('state' in parseChannelsState(state('acme', { settings: { ...SETTINGS, approver: null }, managed: ['approver'], editable: false, reason: 'x' }), 'acme'));
  const bad: [unknown, string][] = [
    [state('globex'), 'the answer is for another organization'],
    [{ ...state(), token: 'xoxb-1' }, 'unexpected field'],
    [state('acme', { settings: { ...SETTINGS, approver: { name: 'Ola', id: 'p', email: 'o@x' } } }), 'settings'],
    [state('acme', { settings: { ...SETTINGS, quiet_hours: { ...SETTINGS.quiet_hours, until: 24 } } }), 'settings'],
    [state('acme', { settings: { ...SETTINGS, watch: ['G0PRIV'] } }), 'settings'],
    [state('acme', { managed: ['colour'] }), 'managed'],
    [state('acme', { slack: { state: 'fine', missing_scopes: [] } }), 'slack'],
    [state('acme', { slack: { state: 'connected', missing_scopes: ['<b>'] } }), 'slack'],
    [state('acme', { history: [{ at: 'yesterday', by: 'x', what: 'y' }] }), 'history'],
    [state('acme', { slack: { state: 'connected', missing_scopes: [], source: 'file' } }), 'slack'],
    [state('acme', { slack: { state: 'connected', missing_scopes: [], connected_at: 'today' } }), 'slack'],
    [state('acme', { slack: { state: 'connected', missing_scopes: [], connected_by: { name: 'Ola', id: 'p', email: 'o@x' } } }), 'slack'],
    [state('acme', { slack: { state: 'connected', missing_scopes: [], token: 'xoxb-1' } }), 'slack'],
  ];
  for (const [value, problem] of bad) assert.deepEqual(parseChannelsState(value, 'acme'), { problem }, problem);
});

test('GET and PUT are signed over method, path and body; refusals come back with the status and short problems', async () => {
  let next: (res: ServerResponse) => void = (res) => json(res, 200, state());
  const ch = await fakeChannels((_req, _body, res) => next(res));
  const client = channelsSettingsClient({ base: ch.base, secret: SECRET, timeoutMs: 200 });
  assert.deepEqual(await client.read('acme'), { state: state() });
  assert.deepEqual(ch.seen[0], { method: 'GET', url: '/api/suite/channels-settings?organization=acme', body: '' });
  const { updated_at: _u, ...settings } = SETTINGS;
  const update = { settings, base: '2026-12-08T10:00:00Z', by: { name: 'Adm', id: 'p-adm' }, what: 'quiet hours changed' };
  assert.ok('state' in (await client.write('acme', update)));
  assert.deepEqual(JSON.parse(ch.seen[1]!.body), update);
  next = (res) => json(res, 422, { problems: ['quiet_hours.time_zone is not a known time zone', '<script>'] });
  assert.deepEqual(await client.write('acme', update), { refused: 422, problems: ['quiet_hours.time_zone is not a known time zone'] });
  next = (res) => res.writeHead(404).end();
  assert.deepEqual(await client.read('acme'), { unavailable: 'DI Channels has no Slack workspace for this organization' });
  next = (res) => res.writeHead(302, { location: 'https://evil.example' }).end();
  assert.deepEqual(await client.read('acme'), { unavailable: 'redirect refused' });
  assert.deepEqual(await channelsSettingsClient({ base: ch.base, secret: `${SECRET}x` }).read('acme'), { unavailable: 'signature refused' });
  assert.deepEqual(await channelsSettingsClient({ base: 'http://127.0.0.1:9', secret: SECRET }).read('acme'), { unavailable: 'DI Channels could not be reached' });
});

test('CS-SL1: the Slack state of DI Channels 0.1.20 and later (contract 0.43.0) is read: from the environment or from the console', () => {
  // DI Channels 0.1.20 sends `source`; a console that refused unknown fields showed "invalid answer (slack)".
  assert.ok('state' in parseChannelsState(state('acme', { slack: { state: 'connected', team: 'Acme', missing_scopes: [], source: 'env' } }), 'acme'));
  const fromConsole = { state: 'connected', team: 'Globex', missing_scopes: [], source: 'console', connected_at: '2026-12-23T12:00:00Z', connected_by: { name: 'Ola', id: 'p-ola' } };
  const read = parseChannelsState(state('globex', { slack: fromConsole }), 'globex');
  assert.ok('state' in read);
  assert.deepEqual(read.state.slack, fromConsole);
});

test('CS-SL2: connecting is a signed POST with the person; the install address must be Slack\'s, for the organization asked', async () => {
  const good = { organization: 'globex', install_url: 'https://slack.com/oauth/v2/authorize?client_id=1.2&scope=commands&state=v1.x.y', expires_at: '2026-12-23T12:10:00Z' };
  let next: (res: ServerResponse) => void = (res) => json(res, 200, good);
  const ch = await fakeChannels((_req, _body, res) => next(res));
  const client = channelsSettingsClient({ base: ch.base, secret: SECRET, timeoutMs: 200 });
  const by = { name: 'Ola Nowak', id: 'p-ola' };
  assert.deepEqual(await client.connectSlack('globex', by), { ok: good });
  assert.deepEqual(ch.seen[0], { method: 'POST', url: '/api/suite/slack-install?organization=globex', body: JSON.stringify({ by }) });
  for (const bad of [
    { ...good, install_url: 'https://evil.example/oauth/v2/authorize?x' },
    { ...good, install_url: `https://slack.com/oauth/v2/authorize?${'x'.repeat(2000)}` },
    { ...good, organization: 'acme' },
    { ...good, expires_at: 'soon' },
    { ...good, token: 'xoxb-1' },
  ]) {
    next = (res) => json(res, 200, bad);
    assert.deepEqual(await client.connectSlack('globex', by), { unavailable: 'invalid answer (install)' });
  }
  next = (res) => json(res, 409, { error: 'connecting Slack from the console is not set up in DI Channels (SLACK_CLIENT_ID)' });
  assert.deepEqual(await client.connectSlack('globex', by), { refused: 409, reason: 'connecting Slack from the console is not set up in DI Channels (SLACK_CLIENT_ID)' });
  next = (res) => json(res, 409, { error: '<b>x</b>' });
  assert.deepEqual(await client.connectSlack('globex', by), { refused: 409, reason: '' }, 'a reason that is not plain text is dropped');
  next = (res) => res.writeHead(404).end();
  assert.deepEqual(await client.connectSlack('globex', by), { refused: 404, reason: '' });
  assert.deepEqual(await channelsSettingsClient({ base: ch.base, secret: `${SECRET}x` }).connectSlack('globex', by), { unavailable: 'signature refused' });
  assert.deepEqual(await client.connectSlack('Globex', by), { unavailable: 'the organization alias does not fit the contract' });
});

test('CS-SL3: disconnecting is a signed DELETE; 204 is done, DI Channels\' refusals keep its short reason', async () => {
  let next: (res: ServerResponse) => void = (res) => res.writeHead(204).end();
  const ch = await fakeChannels((_req, _body, res) => next(res));
  const client = channelsSettingsClient({ base: ch.base, secret: SECRET, timeoutMs: 200 });
  assert.deepEqual(await client.disconnectSlack('globex'), { ok: true });
  assert.deepEqual(ch.seen[0], { method: 'DELETE', url: '/api/suite/slack-install?organization=globex', body: '' });
  next = (res) => json(res, 409, { error: "this organization's Slack workspace is set in DI Channels' environment (SLACK_BOT_TOKEN)" });
  assert.deepEqual(await client.disconnectSlack('acme'), { refused: 409, reason: "this organization's Slack workspace is set in DI Channels' environment (SLACK_BOT_TOKEN)" });
  next = (res) => json(res, 404, { error: 'the organization has no Slack workspace connected' });
  assert.deepEqual(await client.disconnectSlack('globex'), { refused: 404, reason: 'the organization has no Slack workspace connected' });
  next = (res) => json(res, 200, {});
  assert.deepEqual(await client.disconnectSlack('globex'), { unavailable: 'invalid answer (install)' });
});
