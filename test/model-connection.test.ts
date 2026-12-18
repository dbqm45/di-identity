import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { buildApp } from '../src/app.ts';
import { createVerifier } from '../src/auth/oidc.ts';
import { loadVocabulary } from '../src/events/envelope.ts';
import { memoryEventStore } from '../src/events/store.ts';
import { memoryAdminStore } from '../src/admin/store.ts';
import { signatureProblem } from '../src/events/signature.ts';
import {
  BASE_URL, MODEL, REASONS, REASON_TEXT, checkBaseUrl, checkProblem, connectionProblems, listingProblem, modelAppClient, modelAppLinks, modelSecretVariable, statusProblem,
  type ModelConnection,
} from '../src/admin/model-connection.ts';
import { modelConnectionRoutes } from '../src/model-connection-api.ts';
import { AUDIENCE, ISSUER, JWKS, SECRET, agentToken, serviceToken, token } from './helpers.ts';
import { PUBLIC, setup, signIn, fakeModelApp, type App } from './admin-fixtures.ts';
import { modelStoreScenario } from './model-store-scenario.ts';

// AN14 step 2 (decision DS5, contract 0.40.0): the organization's model connection in DI Identity, the API the suite's
// applications read it from, and the Admin Console's AI model page. No request ever goes to a real model or gateway.

const schema = JSON.parse(readFileSync('contract/model-connection.schema.json', 'utf8'));
const EXAMPLE = JSON.parse(readFileSync('contract/examples/model-connection.json', 'utf8')) as ModelConnection;

test('the checks in code follow the pinned contract, and its example passes', () => {
  assert.equal(schema.$defs.model.pattern, MODEL.source);
  assert.equal(schema.$defs.base_url.pattern, BASE_URL.source.replaceAll('\\/', '/'));
  assert.deepEqual(schema.$defs.reason.enum, [...REASONS]);
  assert.deepEqual(Object.keys(REASON_TEXT).sort(), [...REASONS].sort());
  assert.deepEqual(connectionProblems(EXAMPLE), []);
  assert.equal(listingProblem(EXAMPLE.listing), null);
  for (const c of EXAMPLE.checks ?? []) assert.equal(checkProblem(c), null);
  // Fields the contract does not know, a key above all, are refused.
  assert.deepEqual(connectionProblems({ ...EXAMPLE, api_key: 'sk-x' }), ['unexpected field in the connection']);
  assert.equal(listingProblem({ at: '2026-12-18T10:00:00Z', outcome: 'failed', protocol: null, models: [] }), 'listing.reason');
  assert.equal(listingProblem({ at: '2026-12-18T10:00:00Z', outcome: 'listed', protocol: 'openai', models: ['a', 'a'] }), 'listing.models');
  assert.equal(checkProblem({ model: 'm', at: '2026-12-18T10:00:00Z', outcome: 'passed', reason: 'timeout' }), 'check.reason');
  assert.equal(statusProblem({ app: 'di-definition', source: 'suite', ai: 'on', key: 'secret-value' }), 'status.key');
});

test('checkBaseUrl: https only (http on localhost in local mode), no credentials, query or /v1; the trailing slash goes', () => {
  assert.deepEqual(checkBaseUrl('https://llm.acme.example.com/', false), { url: 'https://llm.acme.example.com' });
  assert.deepEqual(checkBaseUrl(' https://gw.example.com:8443/ai/proxy ', false), { url: 'https://gw.example.com:8443/ai/proxy' });
  assert.ok('problem' in checkBaseUrl('http://llm.example.com', false));
  assert.ok('problem' in checkBaseUrl('http://localhost:4000', false));
  assert.deepEqual(checkBaseUrl('http://localhost:4000', true), { url: 'http://localhost:4000' });
  assert.ok('problem' in checkBaseUrl('http://10.0.0.5:4000', true), 'local mode is only localhost');
  assert.match(String((checkBaseUrl('https://key:secret@llm.example.com', false) as { problem: string }).problem), /keeps no key/);
  assert.ok('problem' in checkBaseUrl('https://llm.example.com/?key=1', false));
  assert.match(String((checkBaseUrl('https://api.anthropic.com/v1', false) as { problem: string }).problem), /Leave \/v1 out/);
  assert.ok('problem' in checkBaseUrl('not an address', false));
  assert.ok('problem' in checkBaseUrl('javascript:alert(1)', true));
});

test('modelAppLinks: only applications with an https address and their own long secret for the model routes', () => {
  const long = (c: string) => c.repeat(40);
  const env = {
    APP_URL_DI_DEFINITION: 'https://definition.example.com', MODEL_SECRET_DI_DEFINITION: long('a'),
    APP_URL_DI_CHANNELS: 'https://channels.example.com', MODEL_SECRET_DI_CHANNELS: 'short',
    APP_URL_DI_DECISION: 'https://pdi.example.com', MODEL_SECRET_DI_DECISION: long('b'), OPERATING_MODEL_SECRET_DI_DECISION: long('b'),
    MODEL_SECRET_DI_QUALITY: long('c'),
    APP_URL_DI_RELEASE: 'https://release.example.com',
  };
  const { links, skipped } = modelAppLinks(env, ['di-definition', 'di-channels', 'di-decision', 'di-quality', 'di-release']);
  assert.deepEqual(links.map((l) => [l.app, l.base]), [['di-definition', 'https://definition.example.com']]);
  assert.equal(skipped.length, 3);
  assert.ok(skipped.every((s) => !s.includes(long('a')) && !s.includes(long('b')) && !s.includes(long('c'))), 'never a secret in a warning');
  assert.equal(modelSecretVariable('di-release-control'), 'MODEL_SECRET_DI_RELEASE_CONTROL');
});

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;
const servers: { close: () => void }[] = [];
after(() => servers.forEach((s) => s.close()));
const APP_SECRET = 'model-secret-of-di-definition-0123456789';

/** An application as it checks the console: HMAC over "<ts>.<METHOD>.<path with query>.<body>", 5-minute window. */
async function fakeApplication(handle: Handler) {
  const seen: { method: string; url: string; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', body });
      const problem = signatureProblem({
        secret: APP_SECRET, timestamp: req.headers['x-di-timestamp'] as string, signature: req.headers['x-di-signature'] as string, body: `${req.method}.${req.url}.${body}`,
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

test('modelAppClient: signed requests to the application, every answer checked against the contract', async () => {
  const listing = { at: '2026-12-18T10:00:00Z', outcome: 'listed', protocol: 'openai', models: ['gpt-x', 'gpt-x-mini'] };
  const check = { model: 'gpt-x', at: '2026-12-18T10:00:05Z', outcome: 'passed', latency_ms: 910 };
  const status = { app: 'di-definition', source: 'suite', ai: 'on', key: 'not_needed', model: 'gpt-x' };
  const app = await fakeApplication((req, _body, res) => {
    const path = new URL(req.url!, 'http://x').pathname;
    if (path.endsWith('/models')) return json(res, 200, listing);
    if (path.endsWith('/check')) return json(res, 200, check);
    if (path.endsWith('/status')) return json(res, 200, status);
    json(res, 404, {});
  });
  const client = modelAppClient({ app: 'di-definition', base: app.base, secret: APP_SECRET });
  assert.deepEqual(await client.list('acme'), { value: listing });
  assert.deepEqual(await client.check('acme', { model: 'gpt-x', by: { name: 'Ola', id: 'p-1' } }), { value: check });
  assert.deepEqual(await client.status('acme'), { value: status });
  assert.deepEqual(app.seen.map((s) => `${s.method} ${s.url}`), [
    'GET /api/suite/model-connection/models?organization=acme',
    'POST /api/suite/model-connection/check?organization=acme',
    'GET /api/suite/model-connection/status?organization=acme',
  ]);
  // The check request names the model and the person, never an address: the application takes it from DI Identity.
  assert.deepEqual(JSON.parse(app.seen[1]!.body), { model: 'gpt-x', by: { name: 'Ola', id: 'p-1' } });

  const wrongSecret = modelAppClient({ app: 'di-definition', base: app.base, secret: 'another-secret-0123456789abcdefghij' });
  assert.deepEqual(await wrongSecret.list('acme'), { unavailable: 'signature refused' });
  assert.deepEqual(await client.list('Not An Alias'), { unavailable: 'the organization alias does not fit the contract' });
});

test('modelAppClient: a redirect, a 404, an answer off the contract or for another application are not used', async () => {
  let answer: (res: ServerResponse) => void = (res) => json(res, 200, {});
  const app = await fakeApplication((_req, _body, res) => answer(res));
  const client = modelAppClient({ app: 'di-definition', base: app.base, secret: APP_SECRET });
  answer = (res) => res.writeHead(302, { location: 'https://elsewhere.example.com/' }).end();
  assert.deepEqual(await client.list('acme'), { unavailable: 'redirect refused' });
  answer = (res) => json(res, 404, { error: 'no model routes' });
  assert.deepEqual(await client.list('acme'), { unavailable: 'the application does not offer its model routes to the console' });
  answer = (res) => json(res, 200, { at: '2026-12-18T10:00:00Z', outcome: 'listed', protocol: 'openai', models: [], api_key: 'sk-leak' });
  assert.deepEqual(await client.list('acme'), { unavailable: 'invalid answer (unexpected field in the listing)' });
  answer = (res) => json(res, 200, { app: 'di-channels', source: 'env', ai: 'on', key: 'present' });
  assert.deepEqual(await client.status('acme'), { unavailable: 'invalid answer (the answer is for another application)' });
  answer = (res) => res.writeHead(200, { 'content-type': 'application/json' }).end('not json');
  assert.deepEqual(await client.status('acme'), { unavailable: 'invalid answer (not JSON)' });
});

test('the memory store keeps the connection like Postgres does (test/db.test.ts runs the same)', async () => {
  await modelStoreScenario(memoryAdminStore());
});

// --- the API for the suite's applications ---

function api() {
  const verifier = createVerifier({ issuer: ISSUER, audience: AUDIENCE, serviceClients: ['di-definition'], fetchJwks: async () => JWKS });
  const app = buildApp({ version: 't', verifier, eventsSecret: SECRET, vocabulary: loadVocabulary(), events: memoryEventStore(), checkDatabase: async () => {} });
  const store = memoryAdminStore();
  modelConnectionRoutes(app, { verifier, read: (o) => store.modelConnection(o) });
  return { app, store };
}
const reader = serviceToken('di-definition', { resource_access: { [AUDIENCE]: { roles: ['model-connection-reader'] } } });
const read = (app: ReturnType<typeof api>['app'], query: string, auth: string | null = reader) =>
  app.inject({ url: `/api/suite/model-connection?${query}`, headers: auth ? { authorization: `Bearer ${auth}` } : {} });

test('GET /api/suite/model-connection: the connection as the contract has it, 404 without one', async () => {
  const { app, store } = api();
  assert.equal((await read(app, 'organization=ck-global')).statusCode, 404);
  await store.saveModelConnection(EXAMPLE, null);
  const res = await read(app, 'organization=ck-global');
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(res.json(), EXAMPLE);
  assert.deepEqual(connectionProblems(res.json()), []);
  assert.equal((await read(app, 'organization=Not%20An%20Alias')).statusCode, 400);
});

test('only a suite application with model-connection-reader reads it: not a person, an agent or another role', async () => {
  const { app, store } = api();
  await store.saveModelConnection(EXAMPLE, null);
  const q = 'organization=ck-global';
  assert.equal((await read(app, q, null)).statusCode, 401);
  assert.equal((await read(app, q, serviceToken('di-definition', { resource_access: { [AUDIENCE]: { roles: ['applications-reader'] } } }))).statusCode, 403);
  assert.equal((await read(app, q, token({ resource_access: { [AUDIENCE]: { roles: ['model-connection-reader'] } } }))).statusCode, 403);
  assert.equal((await read(app, q, agentToken({ resource_access: { [AUDIENCE]: { roles: ['model-connection-reader'] } } }))).statusCode, 403);
});

// --- the Admin Console's AI model page ---

const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '';
const baseOf = (html: string) => /name="base" value="([^"]*)"/.exec(html)?.[1] ?? '';
const post = (app: App, url: string, session: string, form: Record<string, string>) =>
  app.inject({ method: 'POST', url, headers: { cookie: session, 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC }, payload: new URLSearchParams(form).toString() });

async function console(options: Parameters<typeof setup>[0] = {}) {
  let clock = Date.parse('2026-12-18T10:00:00Z');
  const t = setup({ now: () => clock, ...options });
  const { session } = await signIn(t.app, t.issuer);
  const open = async () => {
    const res = await t.app.inject({ url: '/admin/o/acme/model', headers: { cookie: session! } });
    return { res, csrf: csrfOf(res.body), base: baseOf(res.body) };
  };
  return { ...t, session: session!, open, tick: (ms: number) => (clock += ms) };
}

test('AI-01: an organization without a connection connects one; another person who saw the old page is refused', async () => {
  const definition = fakeModelApp();
  const t = await console({ modelApps: [definition.client] });
  const { res, csrf, base } = await t.open();
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /<h1>AI model<\/h1>/);
  assert.match(res.body, /is-active" aria-current="page" href="\/admin\/o\/acme\/model">/);
  assert.match(res.body, /Connect a model/);
  assert.match(res.body, /data-app="di-definition"/, 'the connected application shows its state');
  assert.equal(base, '');
  const bad = await post(t.app, '/admin/o/acme/model/address', t.session, { csrf, base, base_url: 'http://llm.acme.example.com', auth: 'suite_token' });
  assert.equal(bad.statusCode, 400);
  const saved = await post(t.app, '/admin/o/acme/model/address', t.session, { csrf, base, base_url: 'https://llm.acme.example.com/', auth: 'suite_token' });
  assert.equal(saved.statusCode, 303);
  const c = await t.store.modelConnection('acme');
  assert.deepEqual([c?.base_url, c?.auth, c?.protocol, c?.default_model, c?.updated_at], ['https://llm.acme.example.com', 'suite_token', null, null, '2026-12-18T10:00:00Z']);
  assert.equal(c?.updated_by.name, 'Adm Test');
  assert.deepEqual(t.store.events.at(-1)?.kind, 'model_connection_changed');
  // The same empty base again: someone connected meanwhile.
  const late = await post(t.app, '/admin/o/acme/model/address', t.session, { csrf, base: '', base_url: 'https://other.example.com', auth: 'app_key' });
  assert.equal(late.statusCode, 409);
  assert.match(late.body, /changed the AI model connection meanwhile/);
});

test('AI-02: an application reads the list, the admin chooses the models from it and checks them', async () => {
  const definition = fakeModelApp();
  const t = await console({ modelApps: [definition.client] });
  let page = await t.open();
  await post(t.app, '/admin/o/acme/model/address', t.session, { csrf: page.csrf, base: page.base, base_url: 'https://llm.acme.example.com', auth: 'suite_token' });
  page = await t.open();
  assert.match(page.res.body, /The list has not been read yet/);
  assert.equal((await post(t.app, '/admin/o/acme/model/models', t.session, { csrf: page.csrf, base: page.base, default_model: 'delivery-default' })).statusCode, 409, 'nothing to choose from yet');

  assert.equal((await post(t.app, '/admin/o/acme/model/list', t.session, { csrf: page.csrf, base: page.base })).statusCode, 303);
  page = await t.open();
  assert.match(page.res.body, /3 models/);
  assert.match(page.res.body, /Anthropic/);
  assert.equal((await t.store.modelConnection('acme'))?.listing?.via, 'di-definition');

  const notListed = await post(t.app, '/admin/o/acme/model/models', t.session, { csrf: page.csrf, base: page.base, default_model: 'gpt-made-up' });
  assert.equal(notListed.statusCode, 400);
  const same = await post(t.app, '/admin/o/acme/model/models', t.session, { csrf: page.csrf, base: page.base, default_model: 'delivery-default', fast_model: 'delivery-default' });
  assert.equal(same.statusCode, 400);
  t.tick(60_000);
  const chosen = await post(t.app, '/admin/o/acme/model/models', t.session, { csrf: page.csrf, base: page.base, default_model: 'delivery-default', fast_model: 'delivery-fast' });
  assert.equal(chosen.statusCode, 303);
  const c = await t.store.modelConnection('acme');
  assert.deepEqual([c?.protocol, c?.default_model, c?.fast_model, c?.updated_at], ['anthropic', 'delivery-default', 'delivery-fast', '2026-12-18T10:01:00Z']);

  page = await t.open();
  assert.match(page.res.body, /Your organization pays for it at the gateway/);
  assert.equal((await post(t.app, '/admin/o/acme/model/check', t.session, { csrf: page.csrf, base: page.base, which: 'fast' })).statusCode, 303);
  assert.ok(definition.asked.includes('check acme delivery-fast Adm Test'));
  const checks = (await t.store.modelConnection('acme'))?.checks;
  assert.deepEqual(checks?.map((k) => [k.model, k.outcome, k.via, k.by?.name]), [['delivery-fast', 'passed', 'di-definition', 'Adm Test']]);
  page = await t.open();
  assert.match(page.res.body, /data-check="fast"><td>Fast <code>delivery-fast<\/code><\/td><td><span class="dis-pill dis-pill--ok"/);
  assert.equal((await post(t.app, '/admin/o/acme/model/check', t.session, { csrf: page.csrf, base: page.base, which: 'other' })).statusCode, 400);
  assert.deepEqual(t.store.events.map((e) => e.kind), ['model_connection_changed', 'model_listed', 'model_models_chosen', 'model_checked']);
  assert.deepEqual(t.store.events.map((e) => e.subject), [
    'connected: https://llm.acme.example.com, suite_token', '3 models, anthropic, via di-definition', 'default delivery-default, fast delivery-fast', 'fast delivery-fast: passed, via di-definition',
  ]);
});

test('AI-03: an application without a key lets the next one try; none connected or none answering is said plainly', async () => {
  const noKey = fakeModelApp('di-channels', { noKey: true });
  const down = fakeModelApp('di-decision', { down: true });
  const definition = fakeModelApp('di-definition', { protocol: 'openai', models: ['gpt-x'] });
  const t = await console({ modelApps: [noKey.client, down.client, definition.client] });
  let page = await t.open();
  await post(t.app, '/admin/o/acme/model/address', t.session, { csrf: page.csrf, base: page.base, base_url: 'https://llm.acme.example.com', auth: 'app_key' });
  page = await t.open();
  assert.match(page.res.body, /data-app="di-decision"><td>di-decision<\/td><td colspan="3"><span class="dis-pill dis-pill--neutral"/);
  assert.match(page.res.body, /data-app="di-channels">.*Missing/);
  await post(t.app, '/admin/o/acme/model/list', t.session, { csrf: page.csrf, base: page.base });
  const c = await t.store.modelConnection('acme');
  assert.deepEqual([c?.listing?.via, c?.listing?.protocol, c?.listing?.models], ['di-definition', 'openai', ['gpt-x']]);

  const none = await console();
  page = await none.open();
  assert.match(page.res.body, /No application is connected to this page yet/);
  await post(none.app, '/admin/o/acme/model/address', none.session, { csrf: page.csrf, base: page.base, base_url: 'https://llm.acme.example.com', auth: 'suite_token' });
  page = await none.open();
  const refused = await post(none.app, '/admin/o/acme/model/list', none.session, { csrf: page.csrf, base: page.base });
  assert.equal(refused.statusCode, 409);
  assert.match(refused.body, /MODEL_SECRET_&lt;CLIENT_ID&gt;|MODEL_SECRET_<CLIENT_ID>/);

  const allDown = await console({ modelApps: [down.client] });
  page = await allDown.open();
  await post(allDown.app, '/admin/o/acme/model/address', allDown.session, { csrf: page.csrf, base: page.base, base_url: 'https://llm.acme.example.com', auth: 'suite_token' });
  page = await allDown.open();
  const failed = await post(allDown.app, '/admin/o/acme/model/list', allDown.session, { csrf: page.csrf, base: page.base });
  assert.equal(failed.statusCode, 502);
  assert.match(failed.body, /di-decision: the application could not be reached/);
  assert.equal((await allDown.store.modelConnection('acme'))?.listing, undefined);
});

test('AI-04: another address clears the list and the models; a model no longer listed is flagged; removing asks first', async () => {
  const definition = fakeModelApp();
  const t = await console({ modelApps: [definition.client] });
  let page = await t.open();
  await post(t.app, '/admin/o/acme/model/address', t.session, { csrf: page.csrf, base: page.base, base_url: 'https://llm.acme.example.com', auth: 'suite_token' });
  page = await t.open();
  await post(t.app, '/admin/o/acme/model/list', t.session, { csrf: page.csrf, base: page.base });
  page = await t.open();
  t.tick(1000);
  await post(t.app, '/admin/o/acme/model/models', t.session, { csrf: page.csrf, base: page.base, default_model: 'delivery-large' });

  // The same address with another authentication keeps the list and the models.
  page = await t.open();
  t.tick(1000);
  await post(t.app, '/admin/o/acme/model/address', t.session, { csrf: page.csrf, base: page.base, base_url: 'https://llm.acme.example.com', auth: 'app_key' });
  let c = await t.store.modelConnection('acme');
  assert.deepEqual([c?.auth, c?.default_model, c?.listing?.outcome], ['app_key', 'delivery-large', 'listed']);

  // The gateway drops the model: the page says so.
  await t.store.setModelListing('acme', { at: '2026-12-18T11:00:00Z', outcome: 'listed', protocol: 'anthropic', models: ['delivery-default'] });
  page = await t.open();
  assert.match(page.res.body, /data-warning="not-listed"/);
  assert.match(page.res.body, /no longer lists <code>delivery-large<\/code>/);

  // Another address: protocol, list and models start again.
  t.tick(1000);
  await post(t.app, '/admin/o/acme/model/address', t.session, { csrf: page.csrf, base: page.base, base_url: 'https://gw.acme.example.com/llm', auth: 'app_key' });
  c = await t.store.modelConnection('acme');
  assert.deepEqual([c?.base_url, c?.protocol, c?.default_model, c?.fast_model, c?.listing, c?.checks], ['https://gw.acme.example.com/llm', null, null, null, undefined, undefined]);

  page = await t.open();
  const ask = await t.app.inject({ url: '/admin/o/acme/model/remove', headers: { cookie: t.session } });
  assert.equal(ask.statusCode, 200);
  assert.match(ask.body, /Remove the AI model connection of acme\?/);
  assert.match(ask.body, /takes its own environment variables again/);
  assert.equal((await post(t.app, '/admin/o/acme/model/remove', t.session, { csrf: page.csrf, base: 'stale' })).statusCode, 409);
  assert.equal((await post(t.app, '/admin/o/acme/model/remove', t.session, { csrf: page.csrf, base: page.base })).statusCode, 303);
  assert.equal(await t.store.modelConnection('acme'), null);
  assert.equal(t.store.events.at(-1)?.kind, 'model_connection_removed');
});

test('AI-05: only the organization\'s console admin, from this origin, with the form token', async () => {
  const t = await console({ modelApps: [fakeModelApp().client] });
  const page = await t.open();
  const form = { csrf: page.csrf, base: '', base_url: 'https://llm.acme.example.com', auth: 'suite_token' };
  assert.equal((await t.app.inject({ url: '/admin/o/globex/model', headers: { cookie: t.session } })).statusCode, 404);
  assert.equal((await post(t.app, '/admin/o/globex/model/address', t.session, form)).statusCode, 404);
  assert.equal((await post(t.app, '/admin/o/acme/model/address', t.session, { ...form, csrf: 'wrong' })).statusCode, 403);
  const foreign = await t.app.inject({
    method: 'POST', url: '/admin/o/acme/model/address', payload: new URLSearchParams(form).toString(),
    headers: { cookie: t.session, 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example.com' },
  });
  assert.equal(foreign.statusCode, 403);
  assert.equal((await t.app.inject({ url: '/admin/o/acme/model' })).statusCode, 302);
  assert.equal(await t.store.modelConnection('acme'), null);
});
